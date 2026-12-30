/**
 * Minimal MCP server (stdio, newline-delimited JSON-RPC 2.0) that exposes a
 * running prism-gateway to coding agents.
 *
 *   GATEWAY_URL=http://127.0.0.1:8787 node src/mcp.ts
 *
 * Tools: gateway_chat, gateway_decide, gateway_check_tool, gateway_compare,
 *        gateway_stats.
 */
import { createInterface } from "node:readline";

const GATEWAY = (process.env.GATEWAY_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export const TOOLS = [
  {
    name: "gateway_chat",
    description:
      "Ask prism-gateway a question. The gateway triages the request with Sarvam Prism, routes it along the policy ladder and returns the answer with the route and cost.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "The user message to answer." },
        language: { type: "string", description: "Optional BCP-47 output language (e.g. hi-IN) to translate the answer." },
      },
    },
  },
  {
    name: "gateway_decide",
    description: "Send a state and typed questions (noul / choice / score) to Sarvam Prism and get calibrated probabilities.",
    inputSchema: {
      type: "object",
      required: ["state", "questions"],
      properties: {
        state: { type: "string" },
        questions: { type: "object" },
      },
    },
  },
  {
    name: "gateway_check_tool",
    description: "Prism-gated tool-call firewall: check whether an agent tool call is safe to execute before running it.",
    inputSchema: {
      type: "object",
      required: ["tool"],
      properties: {
        tool: { type: "string" },
        arguments: {},
        context: { type: "string" },
      },
    },
  },
  {
    name: "gateway_compare",
    description: "Shoot one prompt at several Sarvam models and get each answer judged for quality, cost and latency.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string" },
        models: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "gateway_stats",
    description: "Read aggregate gateway statistics: request counts, cost, latency quantiles and route mix.",
    inputSchema: { type: "object", properties: {} },
  },
] as const;

async function post(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${GATEWAY}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`gateway ${path} → ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

export async function callTool(name: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
  let result: unknown;
  switch (name) {
    case "gateway_chat": {
      const completion = (await post("/v1/chat/completions", {
        messages: [{ role: "user", content: args.prompt }],
        ...(typeof args.language === "string" ? { language: args.language } : {}),
      })) as { choices?: Array<{ message?: { content?: string } }>; gateway?: unknown; model?: string };
      result = {
        answer: completion.choices?.[0]?.message?.content ?? "",
        model: completion.model,
        gateway: completion.gateway,
      };
      break;
    }
    case "gateway_decide":
      result = await post("/v1/decide", { state: args.state, questions: args.questions });
      break;
    case "gateway_check_tool":
      result = await post("/v1/tools/check", { tool: args.tool, arguments: args.arguments, context: args.context });
      break;
    case "gateway_compare":
      result = await post("/v1/compare", { prompt: args.prompt, models: args.models });
      break;
    case "gateway_stats":
      result = await (await fetch(`${GATEWAY}/v1/stats`)).json();
      break;
    default:
      return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
}

function respond(id: JsonRpcRequest["id"], result: unknown): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function respondError(id: JsonRpcRequest["id"], code: number, message: string): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

async function handle(msg: JsonRpcRequest): Promise<void> {
  if (msg.id === undefined || msg.id === null) return; // notification — no reply
  try {
    switch (msg.method) {
      case "initialize":
        respond(msg.id, {
          protocolVersion: (msg.params?.protocolVersion as string | undefined) ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "prism-gateway", version: "0.1.0" },
        });
        break;
      case "tools/list":
        respond(msg.id, { tools: TOOLS });
        break;
      case "tools/call": {
        const name = String(msg.params?.name ?? "");
        const args = (msg.params?.arguments as Record<string, unknown> | undefined) ?? {};
        respond(msg.id, await callTool(name, args));
        break;
      }
      case "ping":
        respond(msg.id, {});
        break;
      default:
        respondError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (e) {
    respondError(msg.id, -32603, e instanceof Error ? e.message : String(e));
  }
}

const isMain = process.argv[1]?.endsWith("mcp.ts") || process.argv[1]?.endsWith("mcp.js");
if (isMain) {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(line) as JsonRpcRequest;
    } catch {
      return;
    }
    void handle(msg);
  });
}
