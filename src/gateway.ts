import { appendFileSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pipeline } from "./pipeline.ts";
import { computeCalibration } from "./calibration.ts";
import { judgeAnswer } from "./cascade.ts";
import { costOf, estimateTokens } from "./cost.ts";
import type { Policy } from "./policy.ts";
import { RateLimiter } from "./ratelimit.ts";
import { checkToolCall } from "./toolgate.ts";
import type { Sarvam } from "./sarvam.ts";
import type { TraceStore } from "./trace.ts";
import type { ChatMessage, ChatRequest, RequestDial } from "./types.ts";

export interface GatewayOptions {
  pipeline: Pipeline;
  store: TraceStore;
  client: Sarvam;
  policy: Policy;
  dataDir: string;
  mockUpstream: boolean;
  maxBodyBytes: number;
  webDir?: string;
  /** When set, /v1/* requires `Authorization: Bearer <apiKey>`. */
  apiKey?: string;
  /** Requests per minute per caller; 0 (default) disables limiting. */
  rateLimitRpm?: number;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "access-control-allow-origin": "*",
    ...headers,
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new HttpError(413, "Request body too large");
    chunks.push(buf);
  }
  if (size === 0) throw new HttpError(400, "Empty request body");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
}

function parseDial(headers: IncomingMessage["headers"]): RequestDial {
  const dial: RequestDial = {};
  const q = headers["x-quality-floor"];
  const c = headers["x-cost-ceiling"];
  if (typeof q === "string" && q.trim() !== "") {
    const n = Number(q);
    if (Number.isFinite(n) && n >= 0 && n <= 1) dial.qualityFloor = n;
  }
  if (typeof c === "string" && c.trim() !== "") {
    const n = Number(c);
    if (Number.isFinite(n) && n >= 0) dial.costCeiling = n;
  }
  return dial;
}

function isValidChatRequest(body: unknown): body is ChatRequest {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.messages) || b.messages.length === 0) return false;
  return b.messages.every(
    (m) =>
      m &&
      typeof m === "object" &&
      typeof (m as ChatMessage).role === "string" &&
      typeof (m as ChatMessage).content === "string" &&
      ["system", "user", "assistant", "tool"].includes((m as ChatMessage).role),
  );
}

function sseChunks(res: ServerResponse, completion: { id: string; content: string; model: string }): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "access-control-allow-origin": "*",
    "x-gateway-trace": completion.id,
    "x-gateway-model": completion.model,
  });
  const created = Math.floor(Date.now() / 1000);
  const send = (delta: Record<string, string>, finish: string | null = null): void => {
    const chunk = {
      id: completion.id,
      object: "chat.completion.chunk",
      created,
      model: completion.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };
  send({ role: "assistant", content: "" });
  const text = completion.content;
  const step = 180;
  for (let i = 0; i < text.length; i += step) {
    send({ content: text.slice(i, i + step) });
  }
  send({}, "stop");
  res.write("data: [DONE]\n\n");
  res.end();
}

function sseStream(
  res: ServerResponse,
  opts: { id: string; model: string; chunks: AsyncIterable<string>; traceId: string },
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "access-control-allow-origin": "*",
    "x-gateway-trace": opts.traceId,
    "x-gateway-model": opts.model,
  });
  const created = Math.floor(Date.now() / 1000);
  const send = (delta: Record<string, string>, finish: string | null = null): void => {
    res.write(
      `data: ${JSON.stringify({
        id: opts.id,
        object: "chat.completion.chunk",
        created,
        model: opts.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    );
  };
  send({ role: "assistant", content: "" });
  void (async () => {
    try {
      for await (const piece of opts.chunks) {
        if (piece) send({ content: piece });
      }
      send({}, "stop");
      res.write("data: [DONE]\n\n");
      res.end();
    } catch (e) {
      res.write(`data: ${JSON.stringify({ error: { message: e instanceof Error ? e.message : String(e) } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }
  })();
}

export function createGatewayServer(opts: GatewayOptions): Server {
  const { pipeline, store, client } = opts;
  const webDir = opts.webDir ?? fileURLToPath(new URL("../web", import.meta.url));
  const feedbackFile = join(opts.dataDir, "feedback.jsonl");
  const limiter = new RateLimiter(opts.rateLimitRpm ?? 0);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://gateway.local");
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path.startsWith("/v1/")) {
      const caller = typeof req.headers.authorization === "string" ? req.headers.authorization : (req.socket.remoteAddress ?? "anonymous");
      const verdict = limiter.check(caller);
      if (!verdict.allowed) {
        sendJson(
          res,
          429,
          { error: { message: "Rate limit exceeded", type: "rate_limit_error" } },
          { "retry-after": String(verdict.retryAfterSeconds ?? 1) },
        );
        return;
      }
    }

    if (opts.apiKey && path.startsWith("/v1/")) {
      const auth = req.headers.authorization ?? "";
      if (auth !== `Bearer ${opts.apiKey}`) {
        sendJson(res, 401, { error: { message: "Missing or invalid bearer token", type: "authentication_error" } });
        return;
      }
    }

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "content-type,authorization,x-quality-floor,x-cost-ceiling",
      });
      res.end();
      return;
    }

    if (method === "GET" && path === "/") {
      res.writeHead(302, { location: "/dashboard" });
      res.end();
      return;
    }

    if (method === "GET" && path === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "prism-gateway",
        upstream: opts.mockUpstream ? "mock" : "sarvam",
        uptimeSeconds: Math.round(process.uptime()),
      });
      return;
    }

    if (method === "GET" && path === "/dashboard") {
      try {
        const html = readFileSync(join(webDir, "dashboard.html"), "utf8");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
        res.end(html);
      } catch {
        sendJson(res, 404, { error: { message: "dashboard.html not found" } });
      }
      return;
    }

    if (method === "GET" && path === "/v1/models") {
      try {
        const catalog = await client.catalog();
        sendJson(res, 200, { object: "list", data: catalog });
      } catch (e) {
        sendJson(res, 502, { error: { message: `catalog unavailable: ${e instanceof Error ? e.message : e}` } });
      }
      return;
    }

    if (method === "GET" && path === "/metrics") {
      const st = store.stats();
      const lines: string[] = [];
      const metric = (name: string, help: string, type: string, samples: string[]): void => {
        lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples);
      };
      metric("prism_gateway_requests_total", "Requests handled, by status.", "counter", [
        `prism_gateway_requests_total{status="ok"} ${st.ok}`,
        `prism_gateway_requests_total{status="cached"} ${st.cached}`,
        `prism_gateway_requests_total{status="blocked"} ${st.blocked}`,
        `prism_gateway_requests_total{status="error"} ${st.errors}`,
      ]);
      metric("prism_gateway_cost_inr", "Total estimated cost in INR.", "counter", [
        `prism_gateway_cost_inr ${st.costTotalInr.toFixed(6)}`,
      ]);
      metric("prism_gateway_latency_ms", "End-to-end latency in milliseconds.", "gauge", [
        `prism_gateway_latency_ms{quantile="0.5"} ${st.p50LatencyMs}`,
        `prism_gateway_latency_ms{quantile="0.95"} ${st.p95LatencyMs}`,
      ]);
      metric("prism_gateway_cache_hit_rate", "Fraction of requests served from cache.", "gauge", [
        `prism_gateway_cache_hit_rate ${st.cacheHitRate.toFixed(4)}`,
      ]);
      metric("prism_gateway_escalation_rate", "Fraction of requests that escalated a rung.", "gauge", [
        `prism_gateway_escalation_rate ${st.escalationRate.toFixed(4)}`,
      ]);
      metric("prism_gateway_route_runs", "Requests answered by each model.", "counter", [
        ...Object.entries(st.routes).map(([m, n]) => `prism_gateway_route_runs{model="${m}"} ${n}`),
      ]);
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(lines.join("\n") + "\n");
      return;
    }

    if (method === "GET" && path === "/v1/stats") {
      sendJson(res, 200, { ...store.stats(), ledger: store.verifyLedger(), upstream: opts.mockUpstream ? "mock" : "sarvam" });
      return;
    }

    if (method === "GET" && path === "/v1/usage") {
      const byDay: Record<string, { requests: number; costInr: number; input: number; output: number }> = {};
      const byModel: Record<string, { requests: number; costInr: number }> = {};
      for (const t of store.all()) {
        const day = t.createdAt.slice(0, 10);
        const d = (byDay[day] ??= { requests: 0, costInr: 0, input: 0, output: 0 });
        d.requests += 1;
        d.costInr += t.costInr ?? 0;
        d.input += t.usage?.input ?? 0;
        d.output += t.usage?.output ?? 0;
        const m = (byModel[t.model ?? "none"] ??= { requests: 0, costInr: 0 });
        m.requests += 1;
        m.costInr += t.costInr ?? 0;
      }
      sendJson(res, 200, { byDay, byModel });
      return;
    }

    if (method === "GET" && path === "/v1/calibration") {
      sendJson(res, 200, computeCalibration(store, feedbackFile));
      return;
    }

    if (method === "GET" && path === "/v1/ledger/verify") {
      sendJson(res, 200, store.verifyLedger());
      return;
    }

    if (method === "GET" && path === "/v1/traces") {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
      sendJson(res, 200, { traces: store.recent(limit) });
      return;
    }

    if (method === "GET" && path.startsWith("/v1/traces/")) {
      const id = decodeURIComponent(path.slice("/v1/traces/".length));
      const trace = store.get(id);
      if (!trace) {
        sendJson(res, 404, { error: { message: `trace ${id} not found` } });
        return;
      }
      sendJson(res, 200, trace);
      return;
    }

    if (method === "POST" && path === "/v1/feedback") {
      const body = (await readJson(req, opts.maxBodyBytes)) as { traceId?: string; verdict?: string; note?: string };
      if (!body.traceId || !["good", "bad"].includes(body.verdict ?? "")) {
        throw new HttpError(400, 'feedback needs {"traceId": "...", "verdict": "good" | "bad"}');
      }
      const row = { at: new Date().toISOString(), traceId: body.traceId, verdict: body.verdict, note: body.note ?? "" };
      appendFileSync(feedbackFile, JSON.stringify(row) + "\n");
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && path === "/v1/tools/check") {
      const body = (await readJson(req, opts.maxBodyBytes)) as { tool?: string; arguments?: unknown; context?: string };
      if (!body.tool || typeof body.tool !== "string") {
        throw new HttpError(400, 'tools/check needs {"tool": "name", "arguments": {...}, "context": "..."}');
      }
      const result = await checkToolCall(client, opts.policy, {
        tool: body.tool,
        arguments: body.arguments,
        context: body.context,
      });
      sendJson(res, 200, result, { "x-gateway-tool-action": result.action });
      return;
    }

    if (method === "POST" && path === "/v1/audio/transcribe") {
      const body = (await readJson(req, opts.maxBodyBytes)) as { audio?: string; language_code?: string; languageCode?: string };
      if (typeof body.audio !== "string" || body.audio.length === 0) {
        throw new HttpError(400, 'audio/transcribe needs {"audio": "<base64 wav>"}');
      }
      const tr = await client.transcribe(Buffer.from(body.audio, "base64"), {
        languageCode: body.language_code ?? body.languageCode,
      });
      sendJson(res, 200, {
        transcript: tr.transcript,
        language_code: tr.languageCode ?? null,
        language_probability: tr.languageProbability ?? null,
      });
      return;
    }

    if (method === "POST" && path === "/v1/audio/speak") {
      const body = (await readJson(req, opts.maxBodyBytes)) as { text?: string; language_code?: string; speaker?: string };
      if (typeof body.text !== "string" || body.text.length === 0 || typeof body.language_code !== "string") {
        throw new HttpError(400, 'audio/speak needs {"text": "...", "language_code": "hi-IN"}');
      }
      const spoken = await client.speak(body.text, { languageCode: body.language_code, speaker: body.speaker });
      sendJson(res, 200, { audio: spoken.audioBase64, audio_codec: spoken.codec });
      return;
    }

    if (method === "POST" && path === "/v1/audio/chat") {
      const body = (await readJson(req, opts.maxBodyBytes)) as {
        audio?: string;
        language?: string;
        speaker?: string;
      };
      if (typeof body.audio !== "string" || body.audio.length === 0) {
        throw new HttpError(400, 'audio/chat needs {"audio": "<base64 wav>"} and optionally "language": "hi-IN"');
      }
      const tr = await client.transcribe(Buffer.from(body.audio, "base64"));
      if (!tr.transcript.trim()) throw new HttpError(422, "Could not transcribe the audio");
      const completion = await pipeline.complete({
        messages: [{ role: "user", content: tr.transcript }],
        ...(body.language ? { language: body.language } : {}),
      });
      const trace = completion.trace;
      if (trace.status === "blocked") {
        sendJson(res, 200, {
          transcript: tr.transcript,
          language_code: tr.languageCode ?? null,
          answer: completion.content,
          audio: null,
          blocked: true,
          gateway: { trace_id: trace.id, blocked: true },
        });
        return;
      }
      const languageCode = body.language ?? tr.languageCode ?? "en-IN";
      let audioBase64: string | null = null;
      let audioCodec: string | null = null;
      try {
        const spoken = await client.speak(completion.content, { languageCode, speaker: body.speaker });
        audioBase64 = spoken.audioBase64;
        audioCodec = spoken.codec;
      } catch {
        // TTS failure still returns the text answer
      }
      sendJson(
        res,
        200,
        {
          transcript: tr.transcript,
          language_code: tr.languageCode ?? null,
          answer: completion.content,
          audio: audioBase64,
          audio_codec: audioCodec,
          gateway: {
            trace_id: trace.id,
            model: completion.model,
            ladder: trace.plan?.ladder ?? null,
            cost_inr: Number(trace.costInr.toFixed(6)),
            quality: trace.quality ?? null,
            blocked: false,
          },
        },
        { "x-gateway-trace": trace.id },
      );
      return;
    }

    if (method === "POST" && path === "/v1/embeddings") {
      const body = (await readJson(req, opts.maxBodyBytes)) as { input?: string | string[]; model?: string };
      const inputs = typeof body.input === "string" ? [body.input] : Array.isArray(body.input) ? body.input.map(String) : null;
      if (!inputs || inputs.length === 0) {
        throw new HttpError(400, 'embeddings needs {"input": "text" | ["text", ...]}');
      }
      const vectors = await client.embed(inputs.slice(0, 64));
      const tokens = inputs.reduce((n, t) => n + Math.ceil(t.length / 3.5), 0);
      sendJson(res, 200, {
        object: "list",
        model: "embeddinggemma-2",
        data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
        usage: { prompt_tokens: tokens, total_tokens: tokens },
        cost_inr: Number(((tokens * 2) / 1_000_000).toFixed(6)),
      });
      return;
    }

    if (method === "POST" && path === "/v1/compare") {
      const body = (await readJson(req, opts.maxBodyBytes)) as { prompt?: string; models?: string[]; judge?: boolean };
      if (typeof body.prompt !== "string" || body.prompt.trim() === "") {
        throw new HttpError(400, 'compare needs {"prompt": "...", "models": ["sarvam-105b", ...]}');
      }
      const catalog = await client.catalog().catch(() => []);
      const models =
        Array.isArray(body.models) && body.models.length > 0
          ? body.models.filter((m) => typeof m === "string").slice(0, 6)
          : (opts.policy.ladders.base ?? []).slice(0, 3);
      const prompt = body.prompt;
      const judged = body.judge !== false;

      const results = await Promise.all(
        models.map(async (model) => {
          const started = Date.now();
          const res = await client.chat([{ role: "user", content: prompt }], model, {
            temperature: opts.policy.defaults.temperature,
            maxTokens: opts.policy.defaults.maxTokens,
          });
          const modelCost = costOf(catalog, model, {
            input: res.usage.input,
            cachedInput: res.usage.cachedInput,
            output: res.usage.output,
          });
          let judge: { pass: number; score: number; costInr: number } | null = null;
          if (judged) {
            try {
              judge = await judgeAnswer(client, prompt, res.content, model, opts.policy);
            } catch {
              judge = null;
            }
          }
          return {
            model,
            content: res.content,
            quality: judge?.pass ?? null,
            quality_score: judge?.score ?? null,
            cost_inr: Number((modelCost + (judge?.costInr ?? 0)).toFixed(6)),
            latency_ms: Date.now() - started,
            usage: res.usage,
          };
        }),
      );

      let best: string | null = null;
      let bestQuality = -1;
      for (const r of results) {
        if (r.quality !== null && r.quality > bestQuality) {
          bestQuality = r.quality;
          best = r.model;
        }
      }
      sendJson(res, 200, {
        prompt,
        results,
        best,
        total_cost_inr: Number(results.reduce((s, r) => s + r.cost_inr, 0).toFixed(6)),
      });
      return;
    }

    if (method === "POST" && path === "/v1/decide") {
      const body = (await readJson(req, opts.maxBodyBytes)) as {
        state?: string;
        questions?: Record<string, { type?: string; instructions?: string; criteria?: unknown }>;
      };
      if (typeof body.state !== "string" || !body.questions || typeof body.questions !== "object") {
        throw new HttpError(400, 'decide needs {"state": "...", "questions": {"id": {"type": "noul|choice|score"}}}');
      }
      for (const [id, q] of Object.entries(body.questions)) {
        if (!q || !["noul", "choice", "score"].includes(q.type ?? "")) {
          throw new HttpError(400, `question "${id}" needs type noul, choice or score`);
        }
      }
      const res2 = await client.decide(body.state, body.questions as Parameters<Sarvam["decide"]>[1], opts.policy.cascade.judgeModel);
      const tokens = res2.usage?.input_tokens ?? Math.ceil(body.state.length / 3.5);
      sendJson(res, 200, {
        ...res2,
        cost_inr: Number(((tokens * 4) / 1_000_000).toFixed(6)),
      });
      return;
    }

    if (method === "POST" && path === "/v1/chat/completions") {
      const body = await readJson(req, opts.maxBodyBytes);
      if (!isValidChatRequest(body)) {
        throw new HttpError(400, "chat/completions needs a non-empty messages array of {role, content}");
      }
      const langHeader = req.headers["x-output-language"];
      const lang = (body.language ?? (typeof langHeader === "string" ? langHeader : undefined))?.trim();
      if (lang && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(lang)) body.language = lang;
      const dial = parseDial(req.headers);
      if (body.stream) {
        const outcome = await pipeline.streamChat(body, dial);
        if (outcome.kind === "blocked") {
          sseChunks(res, { id: outcome.trace.id, content: outcome.content, model: "gateway-guard" });
          return;
        }
        sseStream(res, {
          id: outcome.trace.id,
          model: outcome.model,
          chunks: outcome.chunks,
          traceId: outcome.trace.id,
        });
        return;
      }
      const completion = await pipeline.complete(body, dial);
      const trace = completion.trace;
      const gateway = {
        trace_id: trace.id,
        ladder: trace.plan?.ladder ?? null,
        model: completion.model,
        cost_inr: Number(trace.costInr.toFixed(6)),
        escalations: trace.escalations ?? 0,
        quality: trace.quality ?? null,
        grounding: trace.grounding ?? null,
        translated_to: trace.translatedTo ?? null,
        cached: trace.cache?.hit ?? false,
        blocked: trace.status === "blocked",
        latency_ms: trace.latencyMs,
      };
      const headers: Record<string, string> = {
        "x-gateway-trace": trace.id,
        "x-gateway-model": completion.model,
        "x-gateway-cost-inr": String(gateway.cost_inr),
        "x-gateway-cache": String(gateway.cached),
      };
      if (trace.grounding !== undefined) headers["x-gateway-grounding"] = trace.grounding.toFixed(3);
      const usage = trace.usage ?? { input: 0, output: 0, cachedInput: 0 };
      sendJson(
        res,
        200,
        {
          id: trace.id,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: completion.model,
          choices: [{ index: 0, message: { role: "assistant", content: completion.content }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: usage.input,
            completion_tokens: usage.output,
            total_tokens: usage.input + usage.output,
          },
          gateway,
        },
        headers,
      );
      return;
    }

    sendJson(res, 404, { error: { message: `no route for ${method} ${path}` } });
  };

  return createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (e instanceof HttpError) {
        sendJson(res, e.status, { error: { message: e.message, type: "invalid_request_error" } });
        return;
      }
      sendJson(res, 500, {
        error: { message: e instanceof Error ? e.message : String(e), type: "gateway_error" },
      });
    });
  });
}
