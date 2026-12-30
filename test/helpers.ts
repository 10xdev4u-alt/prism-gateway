import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SemanticCache } from "../src/cache.ts";
import { createGatewayServer } from "../src/gateway.ts";
import { MOCK_CATALOG, MockSarvam } from "../src/mock.ts";
import { Pipeline } from "../src/pipeline.ts";
import { loadPolicy, type Policy } from "../src/policy.ts";
import { TraceStore } from "../src/trace.ts";

export const POLICY_PATH = fileURLToPath(new URL("../policies/routing.yaml", import.meta.url));

export interface TestGateway {
  dir: string;
  policy: Policy;
  client: MockSarvam;
  cache: SemanticCache;
  store: TraceStore;
  pipeline: Pipeline;
  server: Server;
}

export function buildTestGateway(opts: { apiKey?: string; rateLimitRpm?: number } = {}): TestGateway {
  const dir = mkdtempSync(join(tmpdir(), "prism-gw-"));
  const policy = loadPolicy(POLICY_PATH);
  const client = new MockSarvam({ latencyMs: 0 });
  const cache = new SemanticCache(policy.cache, (texts) => client.embed(texts));
  const store = new TraceStore(dir);
  const pipeline = new Pipeline({ client, policy, cache, store, catalog: MOCK_CATALOG });
  const server = createGatewayServer({
    pipeline,
    store,
    client,
    policy,
    dataDir: dir,
    mockUpstream: true,
    maxBodyBytes: 1_000_000,
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    ...(opts.rateLimitRpm !== undefined ? { rateLimitRpm: opts.rateLimitRpm } : {}),
  });
  return { dir, policy, client, cache, store, pipeline, server };
}

export async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("server did not bind to a port");
  return `http://127.0.0.1:${addr.port}`;
}

export async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
