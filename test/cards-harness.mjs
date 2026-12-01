// Try the product cards locally: starts the stdio server, plays the "host" (Claude/ChatGPT) for the cards view over the
// MCP Apps postMessage protocol, and lets you run any tool as the model would.
//
//   node test/cards-harness.mjs        # then open http://localhost:8790
//
// Read tools are safe. Cart tools change your real cart.

import http from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PORT = Number(process.env.PORT || 8790);
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const client = new Client({ name: "cards-harness", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: process.env, stderr: "inherit" }));
const { tools } = await client.listTools();
const uiTools = tools.filter((t) => t._meta?.ui?.resourceUri);
const { contents } = await client.readResource({ uri: uiTools[0]._meta.ui.resourceUri });
console.error(`cards view: ${contents[0].text.length} bytes, ${uiTools.length} tools with cards; http://localhost:${PORT}`);

const examples = {
  search_products: { query: "yogur griego", limit: 15 },
  get_product: { product_id: "3824", include_similar: true },
  get_cart: {},
  purchase_history: { max_orders: 8, top: 30 },
  my_regulars: {},
  browse_category: { category_id: 27 },
  list_orders: {},
};

const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cards harness</title>
<style>body{margin:0;font:13px system-ui;background:var(--bg);color:var(--fg)}body.light{--bg:#faf9f5;--fg:#222}body.dark{--bg:#262624;--fg:#eee}
.bar{display:flex;gap:6px;padding:8px;flex-wrap:wrap;align-items:center;border-bottom:1px solid #8884}input,select,button{font:inherit;padding:5px 8px}#args{flex:1;min-width:220px}
.chat{margin:16px auto;padding:0 16px}.msg{opacity:.7;margin:0 0 8px}iframe{width:100%;border:0;display:block;height:120px}#log{font:11px ui-monospace,monospace;padding:8px 16px;opacity:.6;white-space:pre-wrap}</style></head>
<body class="light"><div class="bar"><select id="tool">${tools.map((t) => `<option ${t.name === "get_cart" ? "selected" : ""}>${t.name}</option>`).join("")}</select>
<input id="args" value="{}"><button id="run">Run</button><select id="width"><option value="720">desktop 720</option><option value="390">phone 390</option></select>
<label><input type="checkbox" id="dark"> dark</label></div>
<div class="chat" id="chat"><p class="msg" id="msg">Pick a tool and Run.</p><iframe id="f" sandbox="allow-scripts"></iframe></div><div id="log"></div>
<script>
const VIEW = ${JSON.stringify(contents[0].text).replace(/</g, "\\u003c")};
const EX = ${JSON.stringify(examples)};
const $ = (id) => document.getElementById(id), f = $("f");
const log = (m) => ($("log").textContent = m + "\\n" + $("log").textContent);
const ctx = () => ({ theme: $("dark").checked ? "dark" : "light", displayMode: "inline" });
const send = (m) => f.contentWindow.postMessage(m, "*");
let ready, readyP = new Promise((r) => (ready = r));
window.addEventListener("message", (e) => {
  if (e.source !== f.contentWindow) return; const m = e.data;
  if (m.method === "ui/notifications/size-changed") { f.style.height = m.params.height + "px"; return; }
  log("view → " + m.method + " " + JSON.stringify(m.params || {}).slice(0, 140));
  if (m.method === "ui/initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "harness", version: "1" }, hostCapabilities: { openLinks: {} }, hostContext: ctx() } });
  else if (m.method === "ui/notifications/initialized") ready();
  else if (m.id != null) send({ jsonrpc: "2.0", id: m.id, result: {} });
});
$("tool").onchange = () => ($("args").value = JSON.stringify(EX[$("tool").value] || {}));
$("width").onchange = () => ($("chat").style.maxWidth = $("width").value + "px");
$("dark").onchange = () => { document.body.className = $("dark").checked ? "dark" : "light"; send({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: ctx() }); };
$("run").onclick = async () => {
  $("msg").textContent = "Running " + $("tool").value + "…";
  const r = await (await fetch("/call", { method: "POST", body: JSON.stringify({ name: $("tool").value, arguments: JSON.parse($("args").value || "{}") }) })).json();
  $("msg").textContent = "Model text: " + (r.content?.[0]?.text || "").length + " chars, cards payload: " + JSON.stringify(r.structuredContent || {}).length + " chars";
  await readyP; send({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: r });
};
$("chat").style.maxWidth = "720px"; f.srcdoc = VIEW;
</script></body></html>`;

http
  .createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/call") {
      let body = "";
      for await (const c of req) body += c;
      const { name, arguments: args } = JSON.parse(body);
      const r = await client.callTool({ name, arguments: args }).catch((e) => ({ isError: true, content: [{ type: "text", text: e.message }] }));
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(r));
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
  })
  .listen(PORT, "127.0.0.1");
