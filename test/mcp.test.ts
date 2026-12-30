import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { test } from "node:test";

test("mcp server answers initialize and tools/list over stdio", async () => {
  const child = spawn(process.execPath, ["src/mcp.ts"], { cwd: process.cwd(), stdio: ["pipe", "pipe", "inherit"] });
  const lines: string[] = [];
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => lines.push(line));

  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");

  await new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (lines.length >= 2) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 5000) {
        clearInterval(timer);
        reject(new Error("mcp server did not answer in time"));
      }
    }, 20);
  });
  child.kill();

  const init = JSON.parse(lines[0] ?? "{}") as { result?: { serverInfo?: { name?: string }; capabilities?: { tools?: unknown } } };
  assert.equal(init.result?.serverInfo?.name, "prism-gateway");
  assert.ok(init.result?.capabilities?.tools);

  const list = JSON.parse(lines[1] ?? "{}") as { result?: { tools?: Array<{ name: string }> } };
  const names = (list.result?.tools ?? []).map((t) => t.name);
  assert.ok(names.includes("gateway_chat"));
  assert.ok(names.includes("gateway_check_tool"));
  assert.ok(names.includes("gateway_decide"));
});
