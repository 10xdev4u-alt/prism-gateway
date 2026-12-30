import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { SemanticCache } from "./cache.ts";
import { createGatewayServer } from "./gateway.ts";
import { MockSarvam } from "./mock.ts";
import { Pipeline } from "./pipeline.ts";
import { loadPolicy } from "./policy.ts";
import { SarvamClient, type Sarvam } from "./sarvam.ts";
import { TraceStore } from "./trace.ts";
import type { ModelInfo } from "./types.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const policy = loadPolicy(config.policyFile);

  const useMock = config.mockUpstream || !config.apiKey;
  if (useMock && !config.mockUpstream) {
    console.warn("[gateway] SARVAM_API_KEY is empty — falling back to the offline mock upstream.");
    console.warn("[gateway] Set MOCK_UPSTREAM=0 with a real key before trusting any routing numbers.");
  }

  const client: Sarvam = useMock
    ? new MockSarvam()
    : new SarvamClient({ apiKey: config.apiKey, catalogTtlMs: config.catalogTtlMs });

  let catalog: ModelInfo[] = [];
  try {
    catalog = await client.catalog();
  } catch (e) {
    console.warn(`[gateway] could not load the model catalogue: ${e instanceof Error ? e.message : e}`);
  }

  const cache = new SemanticCache(policy.cache, (texts) => client.embed(texts));
  cache.setPersistPath(join(config.dataDir, "cache.json"));
  const store = new TraceStore(config.dataDir);
  const pipeline = new Pipeline({ client, policy, cache, store, catalog });
  const server = createGatewayServer({
    pipeline,
    store,
    client,
    policy,
    dataDir: config.dataDir,
    mockUpstream: useMock,
    maxBodyBytes: config.maxBodyBytes,
    apiKey: config.gatewayApiKey || undefined,
    rateLimitRpm: config.rateLimitRpm,
  });

  server.listen(config.port, config.host, () => {
    console.log(`[gateway] listening on http://${config.host}:${config.port}`);
    console.log(`[gateway] upstream=${useMock ? "mock" : "sarvam"} policy=${config.policyFile}`);
    console.log(`[gateway] dashboard http://${config.host}:${config.port}/dashboard`);
  });

  const shutdown = (): void => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
