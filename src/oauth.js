// Minimal single-owner OAuth 2.1 authorization server for the remote (HTTP) mode.
// Claude and ChatGPT register themselves (dynamic client registration), send the owner to
// /authorize, the owner types the passphrase once, and the app gets a bearer token.
// PKCE is verified by the SDK's token handler; we store codes, tokens and clients.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { InvalidClientMetadataError, InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { HOME } from "./api.js";

const STORE_FILE = path.join(HOME, "oauth.json");
const OWNER_FILE = path.join(HOME, "owner.json");
const ACCESS_TTL_S = 24 * 3600;
const REFRESH_TTL_S = 90 * 24 * 3600;
const CODE_TTL_MS = 5 * 60 * 1000;

const DEFAULT_REDIRECT_HOSTS = ["claude.ai", "claude.com", "chatgpt.com", "chat.openai.com", "localhost", "127.0.0.1"];

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const randomToken = () => crypto.randomBytes(32).toString("base64url");

// ---------- owner passphrase ----------

export function setOwnerPassphrase(passphrase) {
  if (!passphrase || passphrase.length < 12) throw new Error("Passphrase must be at least 12 characters.");
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(passphrase, salt, 64).toString("hex");
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.writeFileSync(OWNER_FILE, JSON.stringify({ salt, hash }), { mode: 0o600 });
}

export function hasOwnerPassphrase() {
  return fs.existsSync(OWNER_FILE);
}

function checkPassphrase(passphrase) {
  const { salt, hash } = JSON.parse(fs.readFileSync(OWNER_FILE, "utf8"));
  const got = crypto.scryptSync(String(passphrase || ""), salt, 64);
  return crypto.timingSafeEqual(got, Buffer.from(hash, "hex"));
}

// crude global lockout: the only legitimate user is the owner
const failures = [];
function lockedOut() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  while (failures.length && failures[0] < cutoff) failures.shift();
  return failures.length >= 5;
}

// ---------- persistent store ----------

function load() {
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
  } catch {
    return { clients: {}, access: {}, refresh: {} };
  }
}
let store = load();
function save() {
  const now = Date.now() / 1000;
  for (const k of ["access", "refresh"]) for (const [h, t] of Object.entries(store[k])) if (t.exp < now) delete store[k][h];
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.writeFileSync(STORE_FILE, JSON.stringify(store), { mode: 0o600 });
}

const codes = new Map(); // code -> {clientId, challenge, redirectUri, scopes, resource, exp}

function issueTokens(clientId, scopes, resource) {
  const access = randomToken();
  const refresh = randomToken();
  const now = Math.floor(Date.now() / 1000);
  store.access[sha256(access)] = { clientId, scopes, resource, exp: now + ACCESS_TTL_S };
  store.refresh[sha256(refresh)] = { clientId, scopes, resource, exp: now + REFRESH_TTL_S };
  save();
  return { access_token: access, token_type: "bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(" ") };
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function loginPage({ client, params, error }) {
  const hidden = {
    client_id: client.client_id,
    redirect_uri: params.redirectUri,
    state: params.state || "",
    code_challenge: params.codeChallenge,
    scope: (params.scopes || []).join(" "),
    resource: params.resource ? params.resource.href : "",
  };
  const appName = client.client_name || new URL(params.redirectUri).host;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mercadona MCP · Sign in</title>
<style>
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--fg:#1d1d1b;--muted:#6b6b66;--accent:#00845a;--err:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1f1f1d;--fg:#f0f0ec;--muted:#a3a39c;--accent:#3fbf8a;--err:#ff8a7a}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.45 -apple-system,system-ui,sans-serif;padding:16px;box-sizing:border-box}
form{background:var(--card);padding:28px;border-radius:14px;max-width:380px;width:100%;box-shadow:0 1px 3px #0002}
h1{font-size:1.2rem;margin:0 0 6px}p{color:var(--muted);margin:0 0 18px}
input[type=password]{width:100%;box-sizing:border-box;padding:12px;border-radius:8px;border:1px solid var(--muted);background:transparent;color:inherit;font-size:16px}
button{margin-top:14px;width:100%;padding:12px;border:0;border-radius:8px;background:var(--accent);color:#fff;font-size:16px;font-weight:600}
.err{color:var(--err);margin:10px 0 0}
</style></head><body>
<form method="post" action="/oauth/approve">
<h1>Connect ${escapeHtml(appName)}</h1>
<p>Allow it to use your Mercadona account (search, cart, orders, lists). Enter your owner passphrase to approve.</p>
${Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`).join("\n")}
<input type="password" name="passphrase" autocomplete="current-password" autofocus required placeholder="Passphrase">
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<button type="submit">Approve</button>
</form></body></html>`;
}

export function createOAuthProvider() {
  const allowedHosts = (process.env.MCP_ALLOWED_REDIRECT_HOSTS || DEFAULT_REDIRECT_HOSTS.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const redirectAllowed = (uri) => {
    try {
      const u = new URL(uri);
      const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
      return (u.protocol === "https:" || local) && allowedHosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
    } catch {
      return false;
    }
  };

  const clientsStore = {
    getClient: (id) => store.clients[id],
    registerClient: (client) => {
      const bad = (client.redirect_uris || []).filter((u) => !redirectAllowed(String(u)));
      if (bad.length) throw new InvalidClientMetadataError(`redirect_uri not allowed: ${bad.join(", ")}`);
      const full = { ...client, client_id: crypto.randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) };
      store.clients[full.client_id] = full;
      save();
      return full;
    },
  };

  const provider = {
    get clientsStore() {
      return clientsStore;
    },

    async authorize(client, params, res) {
      res.status(200).type("html").send(loginPage({ client, params }));
    },

    async challengeForAuthorizationCode(client, code) {
      const c = codes.get(code);
      if (!c || c.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
      return c.challenge;
    },

    async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
      const c = codes.get(code);
      codes.delete(code);
      if (!c || c.clientId !== client.client_id || c.exp < Date.now()) throw new InvalidGrantError("Invalid or expired authorization code");
      if (redirectUri && redirectUri !== c.redirectUri) throw new InvalidGrantError("redirect_uri mismatch");
      return issueTokens(client.client_id, c.scopes, c.resource);
    },

    async exchangeRefreshToken(client, refreshToken) {
      const h = sha256(refreshToken);
      const t = store.refresh[h];
      if (!t || t.clientId !== client.client_id || t.exp < Date.now() / 1000) throw new InvalidGrantError("Invalid refresh token");
      delete store.refresh[h]; // rotate
      return issueTokens(client.client_id, t.scopes, t.resource);
    },

    async verifyAccessToken(token) {
      const t = store.access[sha256(token)];
      if (!t || t.exp < Date.now() / 1000) throw new InvalidTokenError("Invalid or expired token");
      return { token, clientId: t.clientId, scopes: t.scopes || [], expiresAt: t.exp, ...(t.resource ? { resource: new URL(t.resource) } : {}) };
    },

    async revokeToken(client, { token }) {
      const h = sha256(token);
      for (const k of ["access", "refresh"]) if (store[k][h]?.clientId === client.client_id) delete store[k][h];
      save();
    },
  };

  /** Express handler for the passphrase form POST. */
  function approveHandler(req, res) {
    const b = req.body || {};
    const client = store.clients[b.client_id];
    if (!client || !(client.redirect_uris || []).includes(b.redirect_uri)) return res.status(400).send("Unknown client or redirect_uri");
    const params = {
      redirectUri: b.redirect_uri,
      state: b.state || undefined,
      codeChallenge: b.code_challenge,
      scopes: b.scope ? String(b.scope).split(" ").filter(Boolean) : [],
      resource: b.resource ? new URL(b.resource) : undefined,
    };
    if (lockedOut()) return res.status(429).type("html").send(loginPage({ client, params, error: "Too many attempts. Try again in 15 minutes." }));
    if (!checkPassphrase(b.passphrase)) {
      failures.push(Date.now());
      return res.status(401).type("html").send(loginPage({ client, params, error: "Wrong passphrase." }));
    }
    const code = randomToken();
    codes.set(code, {
      clientId: client.client_id,
      challenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      scopes: params.scopes,
      resource: params.resource?.href,
      exp: Date.now() + CODE_TTL_MS,
    });
    const target = new URL(params.redirectUri);
    target.searchParams.set("code", code);
    if (params.state) target.searchParams.set("state", params.state);
    res.redirect(302, target.href);
  }

  return { provider, approveHandler };
}

export function revokeAllTokens() {
  store = { clients: store.clients, access: {}, refresh: {} };
  save();
}
