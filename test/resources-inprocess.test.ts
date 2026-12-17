/**
 * 资源处理器进程内回归：把 McpServer 与 Client 用 InMemoryTransport 接在同一进程里，
 * 直接覆盖 pm://tasks 大账本截断分支，以及 roadmap / changelog / portfolio / acceptance 的处理器体。
 * 走子进程的端到端用例（见 exploit.test.ts 同主题用例）跑得到行为，但子进程不参与覆盖率统计，
 * 所以这些分支在 CI 的覆盖率报告里长期是未覆盖状态。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { initProject } from "../src/init.ts";
import { loadTasks, saveTasks } from "../src/store.ts";
import { TaskSchema, now } from "../src/types.ts";
import { registerResources } from "../src/resources.ts";

function fixture(name: string, files: Record<string, string> = {}): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pm-res-"));
  process.env.PM_MCP_HOME = base + "-home";
  const root = path.join(base, name);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return root;
}

async function withInProcessResources<T>(root: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = new McpServer({ name: "pm-mcp-resources-test", version: "0" });
  registerResources(server, root);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "pm-mcp-resources-test-client", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test("资源处理器进程内可读：tasks 大账本截断 + roadmap/changelog/portfolio/acceptance", async () => {
  const root = fixture("res-inproc", { "src/a.ts": "export const a = 1;\n" });
  initProject(root, { name: "x" });
  const data = loadTasks(root);
  data.seq = 150;
  for (let i = 1; i <= 150; i++) {
    data.tasks.push(TaskSchema.parse({
      id: `T-${String(i).padStart(3, "0")}`,
      title: `t${i}`,
      created: now(),
      updated: now(),
    }));
  }
  saveTasks(root, data);

  await withInProcessResources(root, async (client) => {
    const listed = await client.listResources();
    const uris = listed.resources.map((item) => item.uri);
    for (const uri of ["pm://dashboard", "pm://roadmap", "pm://tasks", "pm://changelog", "pm://architecture", "pm://portfolio", "pm://acceptance"]) {
      assert.ok(uris.includes(uri), `缺少资源 ${uri}`);
    }

    const tasks = await client.readResource({ uri: "pm://tasks" });
    const text = (tasks.contents as Array<{ text?: string }>)[0].text ?? "";
    assert.ok(text.length < 400_000, "不应全量 dump 150 个任务");
    const parsed = JSON.parse(text) as Array<{ id: string; continuation?: { tool: string; arguments: Record<string, unknown> } }>;
    assert.equal(parsed.length, 101, "100 个真实任务 + 1 个截断说明");
    assert.ok(parsed[100].id.startsWith("_TRUNCATED_"), "末项必须是截断说明");
    assert.equal(parsed[100].continuation?.tool, "list_tasks", "截断说明必须给出 continuation");

    for (const uri of ["pm://roadmap", "pm://changelog", "pm://portfolio", "pm://acceptance"]) {
      const resource = await client.readResource({ uri });
      const body = (resource.contents as Array<{ text?: string }>)[0].text ?? "";
      assert.ok(body.length > 0, `${uri} 返回空内容`);
    }
  });
});
