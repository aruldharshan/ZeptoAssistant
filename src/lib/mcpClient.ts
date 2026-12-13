import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createRequire } from "node:module";
import path from "node:path";

const ZEPTO_MCP_URL = process.env.ZEPTO_MCP_URL ?? "https://mcp.zepto.co.in/mcp";

// mcp-remote bridges stdio <-> the remote HTTP+OAuth MCP server, handling
// discovery, PKCE, the browser sign-in popup and token refresh/caching
// (in ~/.mcp-auth) for us, exactly like the Claude/Cursor config in the
// zeptonow/mcp README.
const projectRequire = createRequire(path.join(process.cwd(), "package.json"));

const MCP_REMOTE_PROXY_PATH = path.join(
  path.dirname(projectRequire.resolve("mcp-remote/package.json")),
  "dist",
  "proxy.js",
);

// Cache the connection on `globalThis` so Next.js dev-server hot reloads
// (and concurrent requests) reuse a single MCP connection instead of
// spawning a new mcp-remote process - and a new OAuth prompt - every time.
declare global {
  var __zeptoMcpClient: Promise<Client> | undefined;
}

function connect(): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_REMOTE_PROXY_PATH, ZEPTO_MCP_URL],
    stderr: "pipe",
  });

  // mcp-remote logs auth/connection status (including "open this URL to
  // sign in") to stderr - surface it in the server console.
  transport.stderr?.on("data", (chunk: Buffer) => {
    process.stderr.write(`[zepto-mcp] ${chunk.toString()}`);
  });

  const client = new Client({ name: "zepto-mcp-chat", version: "0.1.0" });

  return client.connect(transport).then(() => client);
}

export function getMcpClient(): Promise<Client> {
  if (!globalThis.__zeptoMcpClient) {
    globalThis.__zeptoMcpClient = connect().catch((err) => {
      // Allow retrying on the next request instead of caching a rejection forever.
      globalThis.__zeptoMcpClient = undefined;
      throw err;
    });
  }
  return globalThis.__zeptoMcpClient;
}
