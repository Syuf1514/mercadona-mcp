// End-to-end check of remote mode: discovery, DCR, passphrase approval, PKCE token exchange, MCP calls, refresh.
import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const BASE = process.env.BASE || "http://localhost:8787";
const PASS = process.env.PASS;
const ok = (cond, msg) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); if (!cond) process.exitCode = 1; };
const form = (o) => new URLSearchParams(o).toString();

let r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
ok(r.status === 401 && /resource_metadata/.test(r.headers.get("www-authenticate") || ""), `unauthenticated /mcp → ${r.status} with resource_metadata`);
const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
ok(prm.resource?.endsWith("/mcp"), `protected resource metadata: ${prm.resource}`);
const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
ok(!!as.registration_endpoint && as.code_challenge_methods_supported?.includes("S256"), "auth server metadata with DCR + S256");

r = await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"], client_name: "evil" }) });
ok(r.status === 400, `DCR with foreign redirect_uri rejected (${r.status})`);
const redirect = "http://localhost:9999/cb";
const reg = await (await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], client_name: "Test client", token_endpoint_auth_method: "none" }) })).json();
ok(!!reg.client_id, `DCR ok: ${reg.client_id}`);

const verifier = crypto.randomBytes(32).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
const authQ = { response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", resource: prm.resource };
r = await fetch(`${as.authorization_endpoint}?${form(authQ)}`);
const html = await r.text();
ok(r.status === 200 && html.includes('name="passphrase"'), "authorize shows passphrase page");
const hidden = Object.fromEntries([...html.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&amp;/g, "&")]));
r = await fetch(`${BASE}/oauth/approve`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ ...hidden, passphrase: "wrong-passphrase" }) });
ok(r.status === 401, `wrong passphrase → ${r.status}`);
r = await fetch(`${BASE}/oauth/approve`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ ...hidden, passphrase: PASS }) });
const loc = new URL(r.headers.get("location") || "http://x/");
ok(r.status === 302 && loc.searchParams.get("state") === "xyz" && loc.searchParams.get("code"), "right passphrase → redirect with code + state");
const code = loc.searchParams.get("code");

r = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "authorization_code", code, code_verifier: "bad" + verifier.slice(3), client_id: reg.client_id, redirect_uri: redirect }) });
ok(r.status === 400, `bad PKCE verifier rejected (${r.status})`);
r = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect, resource: prm.resource }) });
const tok = await r.json();
ok(r.status === 200 && tok.access_token && tok.refresh_token, `token exchange (${r.status})`);
r = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect }) });
ok(r.status === 400, `code cannot be reused (${r.status})`);

const client = new Client({ name: "http-test", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(prm.resource), { requestInit: { headers: { authorization: `Bearer ${tok.access_token}` } } }));
const tools = (await client.listTools()).tools.map((t) => t.name);
ok(tools.length === 28 && !tools.includes("mercadona_login"), `${tools.length} tools over HTTP, no browser-login tool`);
const st = JSON.parse((await client.callTool({ name: "mercadona_status", arguments: {} })).content[0].text);
ok(st.logged_in === true, `mercadona_status logged_in=${st.logged_in} warehouse=${st.warehouse}`);
const cart = JSON.parse((await client.callTool({ name: "get_cart", arguments: {} })).content[0].text);
ok(typeof cart.products_count === "number", `get_cart: ${cart.products_count} products, ${cart.total_eur} €`);
await client.close();

r = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }) });
const tok2 = await r.json();
ok(r.status === 200 && tok2.access_token && tok2.access_token !== tok.access_token, "refresh token grant issues new tokens");
r = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }) });
ok(r.status === 400, `old refresh token is rotated out (${r.status})`);
r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer not-a-token" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
ok(r.status === 401, `random bearer token rejected (${r.status})`);
