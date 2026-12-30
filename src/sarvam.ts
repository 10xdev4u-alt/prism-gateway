import { estimateTokens } from "./cost.ts";
import type {
  ChatMessage,
  ChatResult,
  ChatUsage,
  ModelInfo,
  PrismQuestion,
  PrismResponse,
} from "./types.ts";

export interface Sarvam {
  decide(state: string, questions: Record<string, PrismQuestion>, model?: string): Promise<PrismResponse>;
  chat(
    messages: ChatMessage[],
    model: string,
    opts?: { temperature?: number; maxTokens?: number; extra?: Record<string, unknown> },
  ): Promise<ChatResult>;
  chatStream(
    messages: ChatMessage[],
    model: string,
    opts?: { temperature?: number; maxTokens?: number; extra?: Record<string, unknown> },
  ): AsyncIterable<{ delta: string; usage?: ChatUsage }>;
  embed(texts: string[]): Promise<number[][]>;
  translate(input: string, targetLanguageCode: string, sourceLanguageCode?: string): Promise<{ text: string; sourceLanguage?: string }>;
  transcribe(
    audio: Uint8Array,
    opts?: { languageCode?: string; mode?: string; mimeType?: string; filename?: string },
  ): Promise<{ transcript: string; languageCode?: string; languageProbability?: number }>;
  speak(text: string, opts: { languageCode: string; speaker?: string }): Promise<{ audioBase64: string; codec: string }>;
  catalog(): Promise<ModelInfo[]>;
}

export interface SarvamClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  timeoutMs?: number;
  catalogTtlMs?: number;
}

export class SarvamError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string, message?: string) {
    super(message ?? `Sarvam API ${status}: ${body.slice(0, 400)}`);
    this.name = "SarvamError";
    this.status = status;
    this.body = body;
  }
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500 || this.status === 408;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class SarvamClient implements Sarvam {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly catalogTtlMs: number;
  private catalogCache: { at: number; models: ModelInfo[] } | null = null;

  constructor(options: SarvamClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.sarvam.ai").replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.catalogTtlMs = options.catalogTtlMs ?? 10 * 60 * 1000;
  }

  private async request<T>(path: string, init: RequestInit, auth = true): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(init.headers as Record<string, string> | undefined),
      };
      if (auth) headers["api-subscription-key"] = this.apiKey;
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          ...init,
          headers,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
          const text = await res.text();
          const err = new SarvamError(res.status, text);
          if (!err.retryable || attempt === this.maxRetries) throw err;
          lastError = err;
        } else {
          return (await res.json()) as T;
        }
      } catch (e) {
        if (e instanceof SarvamError) {
          lastError = e;
        } else {
          lastError = e;
          if (attempt === this.maxRetries) throw e;
        }
      }
      const backoff = 250 * 2 ** attempt + Math.floor(Math.random() * 100);
      await sleep(backoff);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async decide(
    state: string,
    questions: Record<string, PrismQuestion>,
    model = "sarvam-prism",
  ): Promise<PrismResponse> {
    const body = { model, state, questions };
    const json = await this.request<PrismResponse>("/v2/systemone", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return json;
  }

  async chat(
    messages: ChatMessage[],
    model: string,
    opts: { temperature?: number; maxTokens?: number; extra?: Record<string, unknown> } = {},
  ): Promise<ChatResult> {
    const started = Date.now();
    const body: Record<string, unknown> = { ...(opts.extra ?? {}), model, messages };
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;

    const json = await this.request<{
      choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        prompt_tokens?: number;
        completion_tokens?: number;
        cached_input_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    }>("/v2/chat/completions", { method: "POST", body: JSON.stringify(body) });

    const content = json.choices?.[0]?.message?.content ?? "";
    const u = json.usage ?? {};
    const usage: ChatUsage = {
      input: u.input_tokens ?? u.prompt_tokens ?? estimateTokens(messages.map((m) => m.content).join("\n")),
      output: u.output_tokens ?? u.completion_tokens ?? estimateTokens(content),
      cachedInput: u.cached_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0,
    };
    return {
      content,
      model,
      usage,
      finishReason: json.choices?.[0]?.finish_reason,
      latencyMs: Date.now() - started,
    };
  }

  async *chatStream(
    messages: ChatMessage[],
    model: string,
    opts: { temperature?: number; maxTokens?: number; extra?: Record<string, unknown> } = {},
  ): AsyncIterable<{ delta: string; usage?: ChatUsage }> {
    const body: Record<string, unknown> = { ...(opts.extra ?? {}), model, messages, stream: true };
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
    const res = await this.fetchImpl(`${this.baseUrl}/v2/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "api-subscription-key": this.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok || !res.body) throw new SarvamError(res.status, await res.text());
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") return;
        try {
          const json = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string } }>;
            usage?: { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
          };
          const delta = json.choices?.[0]?.delta?.content ?? "";
          const u = json.usage;
          const usage = u
            ? { input: u.input_tokens ?? u.prompt_tokens ?? 0, output: u.output_tokens ?? u.completion_tokens ?? 0, cachedInput: 0 }
            : undefined;
          if (delta || usage) yield usage ? { delta, usage } : { delta };
        } catch {
          // ignore keepalives and non-JSON frames
        }
      }
    }
  }

  async embed(texts: string[]): Promise<number[][]> {
    const json = await this.request<{
      data?: Array<{ embedding: number[]; index?: number }>;
    }>("/v2/embeddings", {
      method: "POST",
      body: JSON.stringify({
        model: "embeddinggemma-2",
        input: texts.map((t) => `title: none | text: ${t}`),
      }),
    });
    const data = json.data ?? [];
    return data.map((d) => d.embedding);
  }

  async translate(
    input: string,
    targetLanguageCode: string,
    sourceLanguageCode = "auto",
  ): Promise<{ text: string; sourceLanguage?: string }> {
    // Mayura has a 1,000-character cap per request: split long answers on sentence boundaries.
    const chunks = splitForTranslation(input, 900);
    const parts: string[] = [];
    let detected: string | undefined;
    for (const chunk of chunks) {
      const json = await this.request<{ translated_text?: string; source_language_code?: string }>("/translate", {
        method: "POST",
        body: JSON.stringify({
          input: chunk,
          source_language_code: sourceLanguageCode,
          target_language_code: targetLanguageCode,
        }),
      });
      parts.push(json.translated_text ?? chunk);
      detected ??= json.source_language_code;
    }
    return { text: parts.join(" "), sourceLanguage: detected };
  }

  async transcribe(
    audio: Uint8Array,
    opts: { languageCode?: string; mode?: string; mimeType?: string; filename?: string } = {},
  ): Promise<{ transcript: string; languageCode?: string; languageProbability?: number }> {
    const form = new FormData();
    form.append("model", "saaras:v4");
    form.append("mode", opts.mode ?? "transcribe");
    if (opts.languageCode) form.append("language_code", opts.languageCode);
    form.append("file", new Blob([audio as unknown as BlobPart], { type: opts.mimeType ?? "audio/wav" }), opts.filename ?? "audio.wav");
    const res = await this.fetchImpl(`${this.baseUrl}/speech-to-text`, {
      method: "POST",
      headers: { "api-subscription-key": this.apiKey },
      body: form,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new SarvamError(res.status, await res.text());
    const json = (await res.json()) as {
      transcript?: string;
      language_code?: string | null;
      language_probability?: number;
    };
    return {
      transcript: json.transcript ?? "",
      languageCode: json.language_code ?? undefined,
      languageProbability: json.language_probability,
    };
  }

  async speak(text: string, opts: { languageCode: string; speaker?: string }): Promise<{ audioBase64: string; codec: string }> {
    const json = await this.request<{ audios?: string[] }>("/text-to-speech", {
      method: "POST",
      body: JSON.stringify({
        text,
        language_code: opts.languageCode,
        model: "bulbul:v4-flash",
        speaker: opts.speaker ?? "simran_en_customer",
        output_audio_codec: "wav",
      }),
    });
    return { audioBase64: json.audios?.[0] ?? "", codec: "wav" };
  }

  async catalog(): Promise<ModelInfo[]> {
    const now = Date.now();
    if (this.catalogCache && now - this.catalogCache.at < this.catalogTtlMs) {
      return this.catalogCache.models;
    }
    const json = await this.request<{ data?: ModelInfo[] }>("/v2/models", { method: "GET" }, false);
    const models = json.data ?? [];
    this.catalogCache = { at: now, models };
    return models;
  }
}

/**
 * A minimal helper used only by the evaluation harness: ask Prism the quality
 * question directly and return P(score >= 3).
 */
export function passProbability(probabilities: Record<string, number> | undefined): number {
  if (!probabilities) return 0;
  let sum = 0;
  for (const [k, v] of Object.entries(probabilities)) {
    if (Number(k) >= 3) sum += v;
  }
  return Math.min(1, Math.max(0, sum));
}


/** Split text into <= max characters chunks, preferring sentence boundaries. */
export function splitForTranslation(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const sentences = text.match(/[^.!?\n]+[.!?]?\s*/g) ?? [text];
  const out: string[] = [];
  let current = "";
  for (const s of sentences) {
    if (current.length + s.length > max && current.length > 0) {
      out.push(current.trim());
      current = "";
    }
    if (s.length > max) {
      for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max));
    } else {
      current += s;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}
