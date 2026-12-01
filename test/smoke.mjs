import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const t = new StdioClientTransport({ command: process.execPath, args: [(await import("node:url")).fileURLToPath(new URL("../src/cli.js", import.meta.url))], env: { ...process.env } });
const c = new Client({ name: "smoke", version: "0" });
await c.connect(t);
const tools = await c.listTools();
console.log("tools:", tools.tools.map((x) => x.name).join(", "));
const calls = JSON.parse(process.argv[2] || "[]");
for (const [name, args] of calls) {
  const t0 = Date.now();
  const r = await c.callTool({ name, arguments: args });
  console.log(`\n### ${name} ${JSON.stringify(args)} (${Date.now() - t0}ms)${r.isError ? " ERROR" : ""}\n` + r.content[0].text.slice(0, +(process.env.MAXC || 1500)));
}
await c.close();
