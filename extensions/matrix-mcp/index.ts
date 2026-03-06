/**
 * Matrix MCP Plugin - 从 agent-server MCP 端点动态获取并注册工具
 */
// @ts-ignore - node types resolved at build time
import { execSync } from "node:child_process";
import type { AnyAgentTool, OpenClawPluginApi } from "../../src/plugins/types.js";

const MCP_URL = "http://127.0.0.1:8080/mcp/message?source=openclaw";

type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

function listToolsSync(retries = 10, intervalMs = 1000): McpTool[] {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });

  for (let i = 0; i < retries; i++) {
    try {
      const result = execSync(
        `curl -s -X POST "${MCP_URL}" -H "Content-Type: application/json" -d '${body}'`,
        { encoding: "utf-8", timeout: 5000 },
      );
      const data = JSON.parse(result);
      const tools = data.result?.tools ?? [];
      if (tools.length > 0) return tools;
    } catch {
      // ignore
    }
    if (i < retries - 1) {
      execSync(`sleep ${intervalMs / 1000}`);
    }
  }
  return [];
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (!res.ok) throw new Error(`MCP error: ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return data.result;
}

function createTool(tool: McpTool): AnyAgentTool {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    async execute(_id: string, params: Record<string, unknown>) {
      const result = await callTool(tool.name, params);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  } as AnyAgentTool;
}

export default function register(api: OpenClawPluginApi) {
  const tools = listToolsSync();
  if (tools.length === 0) {
    api.logger.warn("[matrix-mcp] no tools from MCP server (is it running?)");
    return;
  }
  for (const tool of tools) {
    api.registerTool(createTool(tool));
  }
  api.logger.info(`[matrix-mcp] registered ${tools.length} tools`);
}
