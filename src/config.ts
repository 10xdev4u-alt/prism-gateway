import { resolve } from "node:path";

export interface Config {
  port: number;
  host: string;
  apiKey: string;
  mockUpstream: boolean;
  dataDir: string;
  policyFile: string;
  catalogTtlMs: number;
  /** Maximum request body size in bytes. */
  maxBodyBytes: number;
  gatewayApiKey: string;
  rateLimitRpm: number;
}

function intFrom(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mock = env.MOCK_UPSTREAM === "1" || env.MOCK_UPSTREAM === "true";
  return {
    port: intFrom(env.PORT, 8787),
    host: env.HOST ?? "127.0.0.1",
    apiKey: env.SARVAM_API_KEY ?? "",
    mockUpstream: mock,
    dataDir: resolve(process.cwd(), env.DATA_DIR ?? "./data"),
    policyFile: resolve(process.cwd(), env.POLICY_FILE ?? "./policies/routing.yaml"),
    catalogTtlMs: intFrom(env.CATALOG_TTL_MS, 10 * 60 * 1000),
    maxBodyBytes: intFrom(env.MAX_BODY_BYTES, 2 * 1024 * 1024),
    gatewayApiKey: env.GATEWAY_API_KEY ?? "",
    rateLimitRpm: intFrom(env.RATE_LIMIT_RPM, 0),
  };
}
