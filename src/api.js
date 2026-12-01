// Thin client for the JSON API that the tienda.mercadona.es web app itself uses.
// Endpoints were taken from the site's public JS bundle; nothing here is an official API.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BASE = "https://tienda.mercadona.es";
const API = `${BASE}/api`;
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export const HOME = process.env.MERCADONA_MCP_HOME || path.join(os.homedir(), ".mercadona-mcp");
const CONFIG_FILE = path.join(HOME, "config.json");
const SESSION_FILE = path.join(HOME, "session.json");

function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, data, mode = 0o600) {
  ensureHome();
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode });
}

// ---------- config (postal code / warehouse / language) ----------

export function getConfig() {
  return {
    lang: "es",
    postal_code: null,
    warehouse: process.env.MERCADONA_WAREHOUSE || "mad1",
    ...readJson(CONFIG_FILE, {}),
  };
}

export function saveConfig(patch) {
  const cfg = { ...getConfig(), ...patch };
  writeJson(CONFIG_FILE, cfg, 0o644);
  return cfg;
}

// ---------- session (token pair taken from the site's localStorage "MO-user") ----------

export function getSession() {
  const s = readJson(SESSION_FILE, null);
  if (s && s.uuid && s.token) return s;
  return null;
}

export function saveSession({ uuid, token, refreshToken }) {
  if (!uuid || !token) throw new Error("Session must contain uuid and token");
  writeJson(SESSION_FILE, { uuid, token, refreshToken: refreshToken || null, saved_at: new Date().toISOString() });
}

export function clearSession() {
  try {
    fs.unlinkSync(SESSION_FILE);
  } catch {}
}

/** Accepts the raw value of localStorage["MO-user"] (or any JSON with uuid/token/refreshToken). */
export function parseSessionBlob(text) {
  const j = typeof text === "string" ? JSON.parse(text) : text;
  const uuid = j.uuid || j.userUuid || j.customer_id;
  const token = j.token || j.access_token;
  const refreshToken = j.refreshToken || j.refresh_token;
  if (!uuid || !token) throw new Error('Expected JSON like {"uuid": "...", "token": "...", "refreshToken": "..."}');
  return { uuid, token, refreshToken };
}

export class ApiError extends Error {
  constructor(status, body, url) {
    super(`Mercadona API ${status} for ${url}: ${typeof body === "string" ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

export class NotLoggedIn extends Error {
  constructor() {
    super(
      "Not logged in to Mercadona. Call the `mercadona_login` tool (opens a browser window where the user signs in themselves), " +
        "or run `mercadona-mcp login` in a terminal, or use `mercadona_import_session` with the value of localStorage['MO-user'] from tienda.mercadona.es."
    );
  }
}

// ---------- HTTP ----------

function buildUrl(p, params = {}) {
  const cfg = getConfig();
  const q = { lang: cfg.lang, wh: cfg.warehouse, ...params };
  const qs = Object.entries(q)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  return `${API}${p}${qs ? `?${qs}` : ""}`;
}

let lastRequest = 0;
async function politeDelay() {
  // keep a small gap between requests so we never hammer the shop
  const gap = 120;
  const wait = lastRequest + gap - Date.now();
  lastRequest = Math.max(Date.now(), lastRequest + gap);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function rawRequest(method, p, { params, body, token, raw } = {}) {
  await politeDelay();
  const url = buildUrl(p, params);
  const headers = { "content-type": "application/json", accept: "application/json", "user-agent": UA };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw) return res;
  const text = await res.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) throw new ApiError(res.status, data, `${method} ${p}`);
  return data;
}

/** Unauthenticated call. */
export function publicRequest(method, p, opts = {}) {
  return rawRequest(method, p, opts);
}

let refreshing = null;
async function refreshTokens(session) {
  if (!session.refreshToken) throw new NotLoggedIn();
  if (!refreshing) {
    refreshing = rawRequest("POST", "/auth/tokens/", { body: { refresh_token: session.refreshToken } })
      .then((r) => {
        const next = { uuid: r.customer_id || session.uuid, token: r.access_token, refreshToken: r.refresh_token || session.refreshToken };
        saveSession(next);
        return next;
      })
      .catch((e) => {
        if (e instanceof ApiError && (e.status === 400 || e.status === 401 || e.status === 403)) {
          clearSession();
          throw new NotLoggedIn();
        }
        throw e;
      })
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

/** Authenticated call; `p` may contain `{uuid}` which is replaced by the customer id. Retries once after refreshing the token. */
export async function authRequest(method, p, opts = {}) {
  let session = getSession();
  if (!session) throw new NotLoggedIn();
  const resolve = (s) => p.replaceAll("{uuid}", s.uuid);
  try {
    return await rawRequest(method, resolve(session), { ...opts, token: session.token });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      session = await refreshTokens(session);
      return rawRequest(method, resolve(session), { ...opts, token: session.token });
    }
    throw e;
  }
}

// ---------- postal code -> warehouse ----------

export async function setPostalCode(postalCode) {
  const res = await rawRequest("PUT", "/postal-codes/actions/change-pc/", {
    body: { new_postal_code: String(postalCode) },
    raw: true,
  });
  if (res.status === 404) throw new Error(`Mercadona does not deliver online to postal code ${postalCode}.`);
  if (!res.ok) throw new ApiError(res.status, await res.text(), "PUT /postal-codes/actions/change-pc/");
  const warehouse = res.headers.get("x-customer-wh");
  if (!warehouse) throw new Error("Mercadona did not return a warehouse for this postal code.");
  return saveConfig({ postal_code: String(postalCode), warehouse });
}
