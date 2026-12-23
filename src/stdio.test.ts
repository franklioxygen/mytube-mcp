import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, type ClientOptions } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const command = process.execPath;
const args = ["--import", "tsx", "src/index.ts"];
let myTube: Server;
let env: Record<string, string>;

beforeAll(async () => {
  myTube = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ currentVersion: "1.10.11", latestVersion: "1.10.11", releaseUrl: "", hasUpdate: false }));
  }).listen(0, "127.0.0.1");
  await once(myTube, "listening");
  env = {
    PATH: process.env.PATH ?? "",
    MYTUBE_BASE_URL: `http://127.0.0.1:${(myTube.address() as AddressInfo).port}`,
    MYTUBE_AUTH_MODE: "api-key",
    MYTUBE_API_KEY: "key",
    MCP_TRANSPORT: "stdio",
    MCP_LOG_LEVEL: "debug",
  };
});

afterAll(() => {
  myTube.close();
  myTube.closeAllConnections();
});

describe("stdio process", () => {
  it.concurrent.each<[string, ClientOptions, string]>([
    ["2026-07-28", { versionNegotiation: { mode: { pin: "2026-07-28" } } }, "modern"],
    ["2025-era", {}, "legacy"],
  ])("serves %s clients", async (_name, options, era) => {
    const client = new Client({ name: "test", version: "1.0.0" }, options);
    await client.connect(new StdioClientTransport({ command, args, env, stderr: "ignore" }));
    try {
      expect(client.getProtocolEra()).toBe(era);
      const result = await client.callTool({ name: "get_system_version", arguments: {} });
      expect(result.structuredContent).toMatchObject({ currentVersion: "1.10.11" });
    } finally {
      await client.close();
    }
  }, 20_000);

  it.concurrent("keeps stdout to JSON-RPC at debug level and exits when stdin closes", async () => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes("\n")) {
        child.stdin.end();
      }
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    })}\n`);
    const [code] = await once(child, "exit") as [number | null];
    expect(code).toBe(0);
    const messages = stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages).toEqual([expect.objectContaining({ jsonrpc: "2.0", id: 1, result: expect.objectContaining({ resultType: "complete" }) })]);
  }, 20_000);
});
