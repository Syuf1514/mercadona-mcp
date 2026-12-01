// Product cards: a display-only view (MCP Apps) that Claude and ChatGPT render under tool results, so the user sees
// product photos, prices and the cart laid out like the shop. The agent still does all the talking; the view has no
// controls besides "show all" and links to the product page. The page itself is src/cards.html.
//
// Tools return `withCards(data, cards)`: the model gets `data` as text (without image URLs), the view gets `cards`
// as structuredContent. Image URLs are shortened to "<hash>.<ext>" there to keep the payload small.
//
// Live code (remote mode): apps download the page once and keep it, sometimes for good (the Claude desktop app does).
// So in remote mode the page is a loader: it pulls the current styles and code from <MCP_PUBLIC_URL>/cards/live.js
// on every display, and only falls back to the copy built into the page when that fails. Design changes then reach
// every app on the next display. Locally (stdio) there is no web server, so the built-in copy is used.

import crypto from "node:crypto";
import fs from "node:fs";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SECTION_ORDER } from "./format.js";

const SOURCE = fs.readFileSync(new URL("./cards.html", import.meta.url), "utf8");
const MIME = "text/html;profile=mcp-app";
const IMG_ORIGIN = "https://prod-mercadona.imgix.net";
const PUBLIC = process.env.MCP_PUBLIC_URL ? new URL(process.env.MCP_PUBLIC_URL).origin : null;
export const LIVE_PATH = "/cards/live.js";

const STYLE_RE = /<style>([\s\S]*?)<\/style>/;
const SCRIPT_RE = /<script>\s*"use strict";([\s\S]*?)<\/script>/;
const CSS = SOURCE.match(STYLE_RE)[1];
const CODE = SOURCE.match(SCRIPT_RE)[1];

/** The current styles and code, served at LIVE_PATH. Runs once per page: whichever of it and the built-in copy comes first. */
export const LIVE_JS = `(function () {
"use strict";
if (window.__cardsBooted) return;
window.__cardsBooted = "live";
document.getElementById("cards-css").textContent = ${JSON.stringify(CSS)};
${CODE}
})();
`;

// The page: built-in styles and code, wrapped so they only run when the live copy can't be loaded.
const BOOT = `(function () {
"use strict";
function boot() {
  if (window.__cardsBooted) return;
  window.__cardsBooted = "builtin";
${CODE}
}
${
  PUBLIC
    ? `var s = document.createElement("script");
s.src = ${JSON.stringify(PUBLIC + LIVE_PATH)};
s.onerror = boot;
setTimeout(boot, 2500);
document.head.appendChild(s);`
    : "boot();"
}
})();`;
const HTML = SOURCE.replace(STYLE_RE, () => `<style id="cards-css">${CSS}</style>`).replace(SCRIPT_RE, () => `<script>${BOOT}</script>`);
const SCRIPT_DOMAINS = PUBLIC ? [IMG_ORIGIN, PUBLIC] : [IMG_ORIGIN];

// Hosts cache views by URI, so the URI carries a hash of the page and changes with it.
export const CARDS_URI = `ui://mercadona/cards-${crypto.createHash("sha256").update(HTML).digest("hex").slice(0, 10)}.html`;

/** `_meta` for tools whose results get cards. */
export const CARDS_META = { ui: { resourceUri: CARDS_URI }, "openai/outputTemplate": CARDS_URI, "openai/widgetAccessible": false };

const RESOURCE_META = {
  ui: { csp: { resourceDomains: SCRIPT_DOMAINS, connectDomains: [] }, prefersBorder: true },
  "openai/widgetCSP": { resource_domains: SCRIPT_DOMAINS, connect_domains: [] },
  "openai/widgetPrefersBorder": true,
  "openai/widgetDescription":
    "Shows the products from this result as photo cards with prices (cart and orders grouped by shop section, with totals). " +
    "The user can see them, so don't repeat every item in text: summarize and point out what matters.",
};

export function registerCards(server) {
  server.registerResource(
    "mercadona-cards",
    CARDS_URI,
    { title: "Mercadona product cards", description: "Photos, prices and totals for products, the cart and orders.", mimeType: MIME, _meta: RESOURCE_META },
    async () => ({ contents: [{ uri: CARDS_URI, mimeType: MIME, text: HTML, _meta: RESOURCE_META }] })
  );
  // Clients keep the tool list they fetched when they connected, so after an update they may still ask for an older
  // page's URI. Serve the current page under any version instead of failing (Claude shows "Unable to reach" then).
  server.registerResource(
    "mercadona-cards-any-version",
    new ResourceTemplate("ui://mercadona/cards-{version}.html", { list: undefined }),
    { title: "Mercadona product cards (any version)", mimeType: MIME, _meta: RESOURCE_META },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: MIME, text: HTML, _meta: RESOURCE_META }] })
  );
}

// ---------- payloads ----------

const IMG_RE = /^https:\/\/prod-mercadona\.imgix\.net\/images\/([0-9a-f]{16,64}\.(?:jpe?g|png|webp))(?:\?|$)/;
const img = (u) => (typeof u === "string" ? (u.match(IMG_RE)?.[1] ?? u) : undefined);

function drop(o) {
  for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === null || o[k] === "" || o[k] === false) delete o[k];
  return o;
}

// The shop sends "2.067 €/kg" and "0.75 kg" (decimal points); Spanish readers expect "2,07 €/kg" and "0,75 kg".
const es = (x, digits) => Number(x).toLocaleString("es-ES", digits ? { minimumFractionDigits: digits, maximumFractionDigits: digits } : { maximumFractionDigits: 3 });
const fmtRef = (r) => (typeof r === "string" ? r.replace(/^([\d.]+)(?= €)/, (m) => es(m, 2)) : r);
const fmtSize = (s) => (typeof s === "string" ? s.replace(/^([\d.]+)(?= )/, (m) => es(m)) : s);

/** One card from anything product-like: catalog products, cart lines, order lines, history rows. */
export function card(p, extra = {}) {
  const size = p.size ? `${p.approx_size ? "≈ " : ""}${fmtSize(p.size)}` : undefined;
  return drop({
    id: String(p.id ?? p.product_id),
    name: p.name,
    img: img(p.thumbnail),
    price: p.price ?? p.unit_price,
    per_kg: p.sold_by_weight || undefined,
    was: p.previous_price && Number(p.previous_price) > Number(p.price ?? p.unit_price) ? p.previous_price : undefined,
    size,
    ref: fmtRef(p.reference_price),
    url: p.url,
    off: p.published === false || p.unavailable || undefined,
    ...extra,
  });
}

/** Group cards by shop section in the site's own order. */
function bySection(rows) {
  const groups = new Map();
  for (const r of rows) {
    const name = r.section || "Other";
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(r);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (SECTION_ORDER.get(a) ?? 1e6) - (SECTION_ORDER.get(b) ?? 1e6))
    .map(([name, rows]) => ({ name, items: rows.map((r) => r.card) }));
}

const n = (x) => Number(x || 0);
const plural = (k, one, many) => `${k} ${k === 1 ? one : many}`;

export function gridCards({ title, subtitle, items, groups }) {
  return { layout: "grid", title, subtitle, groups: groups || [{ items }] };
}

export function productCards(p) {
  return {
    layout: "product",
    product: drop({
      ...card(p),
      photos: (p.photos || []).map(img),
      brand: p.brand,
      packaging: p.packaging,
      section: (p.categories || [])[0],
      allergens: /^\s*x\d+\.?\s*$/i.test(p.allergens || "") ? undefined : p.allergens, // "x99." is the shop's "no data" code
      origin: p.origin,
    }),
    groups: p.similar?.length ? [{ name: "Similar products", items: p.similar.map((s) => card(s)) }] : [],
  };
}

/** Cart (from compactCart); `changed` = [{product_id, quantity}] marks what this call touched. */
export function cartCards(cart, { changed = [], rejected = [] } = {}) {
  const touched = new Map(changed.map((c) => [String(c.product_id), c.quantity]));
  const lines = cart.lines || [];
  const removed = changed.filter((c) => !c.quantity).length;
  const notes = [];
  if (touched.size) notes.push(`${plural(touched.size - removed, "product", "products")} added or changed${removed ? `, ${removed} removed` : ""} by this request.`);
  if (rejected.length) notes.push(`${plural(rejected.length, "product was", "products were")} not accepted by Mercadona (out of stock or unavailable for your postcode).`);
  return {
    layout: "rows",
    title: "Your cart",
    subtitle: lines.length ? `${plural(lines.length, "product", "products")} · ${n(cart.units)} units` : "Empty",
    total: cart.total_eur,
    total_note: lines.length ? "Products only, delivery not included. By-weight items are estimates." : undefined,
    notes,
    groups: bySection(
      lines.map((l) => ({
        section: l.section,
        card: card(l, { qty: l.quantity, line_total: l.line_total, hl: touched.has(String(l.product_id)) || undefined }),
      }))
    ),
    empty: "Your cart is empty.",
  };
}

export function orderCards(o) {
  const lines = o.lines || [];
  const short = lines.filter((l) => l.prepared_quantity != null && n(l.prepared_quantity) < n(l.ordered_quantity)).length;
  return {
    layout: "rows",
    title: `Order ${o.order_id}`,
    subtitle: [o.delivery || o.delivery_date, o.status].filter(Boolean).join(" · "),
    total: o.total_eur ?? o.products_eur,
    total_note: [o.products_eur != null && `Products ${o.products_eur} €`, o.delivery_fee_eur != null && `delivery ${o.delivery_fee_eur} €`].filter(Boolean).join(", ") || undefined,
    notes: short ? [`${plural(short, "product was", "products were")} delivered short or substituted.`] : [],
    groups: bySection(
      lines.map((l) => {
        const q = l.prepared_quantity ?? l.ordered_quantity;
        const missing = l.prepared_quantity != null && n(l.prepared_quantity) < n(l.ordered_quantity);
        return { section: l.section, card: card(l, { qty: q, line_total: l.paid, note: missing ? `ordered ${l.ordered_quantity}` : undefined }) };
      })
    ),
    empty: "No products in this order.",
  };
}
