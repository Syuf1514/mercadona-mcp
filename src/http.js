// Remote mode: Streamable HTTP MCP endpoint at /mcp, protected by the built-in OAuth server.
// Meant to run behind a TLS reverse proxy (Caddy) that forwards https://<host>/ to 127.0.0.1:<port>.

import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { buildServer } from "./server.js";
import { LIVE_JS, LIVE_PATH } from "./cards.js";
import { createOAuthProvider, hasOwnerPassphrase } from "./oauth.js";

export async function serveHttp() {
  const publicUrl = process.env.MCP_PUBLIC_URL;
  if (!publicUrl) throw new Error("Set MCP_PUBLIC_URL to the public https URL, e.g. https://mcp.example.com");
  if (!hasOwnerPassphrase()) throw new Error("No owner passphrase yet: run `mercadona-mcp set-passphrase` first.");
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "127.0.0.1";
  const issuer = new URL(publicUrl);
  const mcpUrl = new URL("/mcp", issuer);

  const { provider, approveHandler } = createOAuthProvider();
  const app = express();
  app.set("trust proxy", "loopback"); // real client IPs from Caddy, for rate limiting
  app.disable("x-powered-by");

  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  // The product cards' current styles and code (see cards.js). Public, like the code on GitHub; revalidated on
  // every display (ETag), so design changes show without apps reconnecting.
  app.get(LIVE_PATH, (_req, res) => {
    console.error("cards live.js");
    res.set({ "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "cross-origin-resource-policy": "cross-origin" }).send(LIVE_JS);
  });
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: mcpUrl,
      resourceName: "Mercadona",
      scopesSupported: ["mercadona"],
    })
  );
  app.post("/oauth/approve", express.urlencoded({ extended: false, limit: "16kb" }), approveHandler);

  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

  app.post("/mcp", bearer, express.json({ limit: "1mb" }), async (req, res) => {
    // stateless: a fresh server + transport per request
    const server = buildServer({ remote: true });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    // One line per call (method and tool or resource name, never arguments), for debugging clients.
    for (const m of [].concat(req.body || [])) {
      if (m && m.method) console.error(`mcp ${m.method}${m.params?.name ? ` ${m.params.name}` : ""}${m.params?.uri ? ` ${m.params.uri}` : ""}`);
    }
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("mcp request failed:", e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  const notAllowed = (_req, res) =>
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  app.get("/mcp", bearer, notAllowed);
  app.delete("/mcp", bearer, notAllowed);

  app.listen(port, host, () => console.error(`mercadona-mcp listening on http://${host}:${port}, public ${mcpUrl.href}`));
}
