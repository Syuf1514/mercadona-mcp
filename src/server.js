import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ApiError,
  NotLoggedIn,
  authRequest,
  clearSession,
  getConfig,
  getSession,
  parseSessionBlob,
  publicRequest,
  saveSession,
  setPostalCode,
} from "./api.js";
import { getIndex, searchProducts } from "./catalog.js";
import { compactCart, compactOrder, compactOrderLine, compactProduct, localTime, productDetail, prune, stripForModel } from "./format.js";
import { CARDS_META, card, cartCards, gridCards, orderCards, productCards, registerCards } from "./cards.js";

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const CARDS = Symbol("cards");
/** A result that also gets product cards (photos) in apps that support MCP Apps. The model gets `data` without image URLs. */
const withCards = (data, cards) => ({ [CARDS]: cards, data });
const cartResult = (r) => withCards(r, cartCards(r.cart || {}, { changed: r.changed, rejected: r.not_accepted_by_shop }));
const UI = CARDS_META;

function ok(data) {
  if (data && data[CARDS]) {
    return { content: [{ type: "text", text: JSON.stringify(stripForModel(data.data), null, 1) }], structuredContent: data[CARDS] };
  }
  return { content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 1) }] };
}
function fail(e) {
  const msg = e instanceof NotLoggedIn || e instanceof ApiError ? e.message : `Error: ${e?.message || e}`;
  return { isError: true, content: [{ type: "text", text: msg }] };
}
const wrap = (fn) => async (args) => {
  try {
    return ok(await fn(args || {}));
  } catch (e) {
    return fail(e);
  }
};

// ---------- cart helpers ----------

async function fetchCart() {
  return authRequest("GET", "/customers/{uuid}/cart/");
}

/**
 * changes: [{product_id, quantity, mode: "add" | "set", sources?}]; quantity 0 with mode "set" removes.
 * `source` is the web app's attribution code for where an item came from:
 * SA search, MR my regulars, SL shopping list, RO repeat order, CT category, PL product link.
 */
async function applyCartChanges(changes, source = "SA") {
  const cart = await fetchCart();
  const lines = new Map();
  for (const l of cart.lines || []) {
    const pid = String(l.product?.id ?? l.product_id);
    lines.set(pid, { id: l.id, quantity: Number(l.quantity), product_id: pid, version: l.version, sources: l.sources || [] });
  }
  const touched = [];
  for (const c of changes) {
    const pid = String(c.product_id);
    const cur = lines.get(pid);
    const q = c.mode === "set" ? Number(c.quantity) : (cur?.quantity || 0) + Number(c.quantity);
    const added = c.sources || [`+${source}`];
    if (q <= 0) lines.delete(pid);
    else if (cur) {
      if (q > cur.quantity) cur.sources = [...cur.sources, ...added];
      cur.quantity = q;
    } else lines.set(pid, { quantity: q, product_id: pid, sources: added });
    touched.push({ product_id: pid, quantity: Math.max(0, q) });
  }
  const body = {
    id: cart.id,
    ...(cart.version ? { version: cart.version } : {}),
    lines: [...lines.values()].map((l) => ({
      ...(l.id ? { id: l.id } : {}),
      quantity: l.quantity,
      ...(l.version ? { version: l.version } : {}),
      product_id: l.product_id,
      sources: l.sources,
    })),
  };
  const updated = await authRequest("PUT", "/customers/{uuid}/cart/", { body });
  const compact = compactCart(updated);
  const present = new Set((compact.lines || []).map((l) => l.product_id));
  const rejected = touched.filter((t) => t.quantity > 0 && !present.has(t.product_id));
  return { changed: touched, ...(rejected.length ? { not_accepted_by_shop: rejected } : {}), cart: compact };
}

async function allPages(pathTpl, { params = {}, max = 50 } = {}) {
  const out = [];
  let page = 1;
  while (page && out.length < max) {
    const r = await authRequest("GET", pathTpl, { params: { ...params, page } });
    const results = r?.results || [];
    out.push(...results);
    if (!r?.next_page || !results.length) break;
    page = r.next_page;
  }
  return out.slice(0, max);
}

async function orderLines(orderId) {
  try {
    return await allPages(`/customers/{uuid}/orders/${orderId}/lines/prepared/`, { max: 500 });
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    const r = await authRequest("GET", `/customers/{uuid}/orders/${orderId}/lines/`);
    return Array.isArray(r) ? r : r?.results || r?.lines || [];
  }
}

// ---------- server ----------

export function buildServer({ remote = false } = {}) {
  const server = new McpServer(
    { name: "mercadona", version: "0.1.0" },
    {
      instructions:
        "Tools for the Mercadona online supermarket (tienda.mercadona.es, Spain). Product names are in Spanish, so search in Spanish " +
        "(e.g. 'leche', 'huevos', 'pechuga pollo'). Prices are EUR. Catalog and prices depend on the delivery postal code (set_postal_code). " +
        (remote
          ? "Account tools (cart, orders, lists) need the server's Mercadona session: if mercadona_status says not logged in, the owner must log in on the server machine (`mercadona-mcp login` or import-session). "
          : "Account tools (cart, orders, lists) need a login: call mercadona_status first; if not logged in, call mercadona_login, which opens a browser " +
            "window for the user to sign in themselves. ") +
        "In apps that support MCP Apps (Claude, ChatGPT), product, cart and order results are shown to the user as photo cards with prices and totals, " +
        "so don't repeat every item or add images yourself: summarize, group, and point out what matters (deals, missing items, what's due). " +
        "These tools never place or pay for orders: when the basket is ready, tell the user to review it " +
        "and check out at https://tienda.mercadona.es. Before changing the cart in bulk, briefly tell the user what you will add.",
    }
  );

  // ----- setup / session -----

  server.registerTool(
    "mercadona_status",
    {
      title: "Status",
      description: "Show login state, the customer's name/email, and the current postal code / warehouse used for prices and availability.",
      inputSchema: {},
      annotations: READ,
    },
    wrap(async () => {
      const cfg = getConfig();
      const s = getSession();
      let customer = null;
      if (s) {
        try {
          const c = await authRequest("GET", "/customers/{uuid}/");
          customer = { name: [c.name, c.last_name].filter(Boolean).join(" "), email: c.email, postal_code: c.current_postal_code };
        } catch (e) {
          if (!(e instanceof NotLoggedIn)) customer = { error: e.message };
        }
      }
      return {
        logged_in: !!(s && customer && !customer.error),
        customer,
        postal_code: cfg.postal_code,
        warehouse: cfg.warehouse,
        language: cfg.lang,
        hint: !s ? "Call mercadona_login to sign in (opens a browser window)." : undefined,
      };
    })
  );

  if (!remote) server.registerTool(
    "mercadona_login",
    {
      title: "Log in (opens browser)",
      description:
        "Open a Chrome window on tienda.mercadona.es so the USER can sign in themselves (email/password + captcha). Waits up to 5 minutes, then stores " +
        "the session token locally (~/.mercadona-mcp/session.json). Tell the user a browser window is opening before calling this.",
      inputSchema: {},
      annotations: WRITE,
    },
    wrap(async () => {
      const { interactiveLogin } = await import("./login.js");
      await interactiveLogin({ log: () => {} });
      const c = await authRequest("GET", "/customers/{uuid}/");
      return { logged_in: true, name: c.name, email: c.email };
    })
  );

  server.registerTool(
    "mercadona_import_session",
    {
      title: "Import session",
      description:
        "Fallback login: store a session copied from the user's own browser. In DevTools console on tienda.mercadona.es run " +
        "`localStorage.getItem('MO-user')` and pass the resulting JSON string here.",
      inputSchema: { session_json: z.string().describe('The JSON from localStorage "MO-user": {"uuid", "token", "refreshToken"}') },
      annotations: WRITE,
    },
    wrap(async ({ session_json }) => {
      saveSession(parseSessionBlob(session_json));
      const c = await authRequest("GET", "/customers/{uuid}/");
      return { logged_in: true, name: c.name, email: c.email };
    })
  );

  server.registerTool(
    "mercadona_logout",
    { title: "Log out", description: "Forget the locally stored Mercadona session token.", inputSchema: {}, annotations: WRITE },
    wrap(async () => {
      clearSession();
      return { logged_out: true };
    })
  );

  server.registerTool(
    "set_postal_code",
    {
      title: "Set delivery postal code",
      description: "Set the Spanish postal code used for catalog, prices and availability. Returns the warehouse that serves it.",
      inputSchema: { postal_code: z.string().regex(/^\d{5}$/).describe("5-digit Spanish postal code, e.g. 28001") },
      annotations: WRITE,
    },
    wrap(async ({ postal_code }) => {
      const cfg = await setPostalCode(postal_code);
      return { postal_code: cfg.postal_code, warehouse: cfg.warehouse };
    })
  );

  // ----- catalog (public) -----

  server.registerTool(
    "list_categories",
    { title: "List categories", description: "List the full category tree (top-level sections and their sub-categories with ids).", inputSchema: {}, annotations: READ },
    wrap(async () => {
      const r = await publicRequest("GET", "/categories/");
      return r.results.map((t) => ({ id: t.id, name: t.name, subcategories: t.categories.map((c) => ({ id: c.id, name: c.name })) }));
    })
  );

  server.registerTool(
    "browse_category",
    {
      title: "Browse category",
      description: "List all products in a sub-category (use ids from list_categories, e.g. 112 = 'Aceite, vinagre y sal'), grouped by shelf.",
      inputSchema: { category_id: z.number().int() },
      annotations: READ,
      _meta: UI,
    },
    wrap(async ({ category_id }) => {
      const c = await publicRequest("GET", `/categories/${category_id}/`);
      const shelves = (c.categories || []).map((s) => ({ name: s.name, products: (s.products || []).map(compactProduct) }));
      const count = shelves.reduce((n, s) => n + s.products.length, 0);
      return withCards(
        { id: c.id, name: c.name, shelves },
        gridCards({ title: c.name, subtitle: `${count} products`, groups: shelves.map((s) => ({ name: s.name, items: s.products.map((p) => card(p)) })) })
      );
    })
  );

  server.registerTool(
    "search_products",
    {
      title: "Search products",
      description:
        "Search the catalog by keywords (Spanish works best: 'leche semidesnatada', 'tomate frito', 'yogur griego'). " +
        "First call may take ~30s while the catalog index is built; it is then cached for 12h.",
      inputSchema: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(100).default(15),
        category: z.string().optional().describe("Optional filter on category path text, e.g. 'Lácteos' or 'Fruta'"),
        max_price: z.number().optional().describe("Only products with unit price ≤ this (EUR)"),
      },
      annotations: READ,
      _meta: UI,
    },
    wrap(async ({ query, limit, category, max_price }) => {
      const r = await searchProducts(query, { limit, category, maxPrice: max_price });
      const shown = r.results.length < r.total_matches ? ` · showing ${r.results.length}` : "";
      return withCards(r, gridCards({ title: `“${query}”`, subtitle: `${r.total_matches} matches${shown}`, items: r.results.map((p) => card(p)) }));
    })
  );

  server.registerTool(
    "refresh_catalog",
    { title: "Refresh catalog index", description: "Rebuild the local product index now (prices/stock change daily).", inputSchema: {}, annotations: READ },
    wrap(async () => {
      const idx = await getIndex({ refresh: true });
      return { products: idx.products.length, warehouse: idx.warehouse, built_at: new Date(idx.built_at).toISOString() };
    })
  );

  server.registerTool(
    "get_product",
    {
      title: "Product details",
      description: "Full details for a product: price, size, ingredients, allergens, origin, storage. Optionally similar products.",
      inputSchema: { product_id: z.union([z.string(), z.number()]).transform(String), include_similar: z.boolean().default(false) },
      annotations: READ,
      _meta: UI,
    },
    wrap(async ({ product_id, include_similar }) => {
      const p = await publicRequest("GET", `/products/${product_id}/`);
      const out = productDetail(p);
      if (include_similar) {
        try {
          const s = await publicRequest("GET", `/products/${product_id}/similars/`);
          out.similar = (s.results || s || []).map(compactProduct);
        } catch {}
      }
      return withCards(out, productCards(out));
    })
  );


  // ----- cart -----

  server.registerTool(
    "get_cart",
    { title: "Get cart", description: "Show the current online cart with quantities and an estimated total.", inputSchema: {}, annotations: READ, _meta: UI },
    wrap(async () => {
      const cart = compactCart(await fetchCart());
      return withCards(cart, cartCards(cart));
    })
  );

  server.registerTool(
    "update_cart",
    {
      title: "Add / change cart items",
      description:
        "Add products to the cart or change quantities, in one call. mode 'add' (default) adds to any existing quantity; 'set' sets the exact quantity " +
        "(0 removes). Quantities are units/pieces (fruit too, e.g. 6 bananas); only products flagged sold_by_weight take kg (e.g. 0.5). Does NOT check out.",
      inputSchema: {
        items: z
          .array(
            z.object({
              product_id: z.string(),
              quantity: z.number().min(0),
              mode: z.enum(["add", "set"]).default("add"),
            })
          )
          .min(1),
      },
      annotations: WRITE,
      _meta: UI,
    },
    wrap(async ({ items }) => cartResult(await applyCartChanges(items)))
  );

  server.registerTool(
    "remove_from_cart",
    {
      title: "Remove from cart",
      description: "Remove the given products from the cart entirely.",
      inputSchema: { product_ids: z.array(z.string()).min(1) },
      annotations: { ...WRITE, destructiveHint: true },
      _meta: UI,
    },
    wrap(async ({ product_ids }) => cartResult(await applyCartChanges(product_ids.map((id) => ({ product_id: id, quantity: 0, mode: "set" })))))
  );

  server.registerTool(
    "clear_cart",
    {
      title: "Empty cart",
      description: "Remove everything from the cart. Requires confirm=true; ask the user first.",
      inputSchema: { confirm: z.literal(true) },
      annotations: { ...WRITE, destructiveHint: true },
      _meta: UI,
    },
    wrap(async () => {
      const cart = await fetchCart();
      const ids = (cart.lines || []).map((l) => String(l.product?.id ?? l.product_id));
      if (!ids.length) return cartResult({ cart: compactCart(cart) });
      return cartResult(await applyCartChanges(ids.map((id) => ({ product_id: id, quantity: 0, mode: "set" }))));
    })
  );

  // ----- orders & history -----

  server.registerTool(
    "list_orders",
    {
      title: "List online orders",
      description: "List past and upcoming online orders (newest first), 1 page ≈ 10–20 orders.",
      inputSchema: { page: z.number().int().min(1).default(1) },
      annotations: READ,
    },
    wrap(async ({ page }) => {
      const r = await authRequest("GET", "/customers/{uuid}/orders/", { params: { page } });
      return { orders: (r.results || []).map(compactOrder), next_page: r.next_page || null };
    })
  );

  server.registerTool(
    "get_order",
    {
      title: "Order details",
      description: "Details of one online order including every product line (ordered vs. prepared quantity, price paid).",
      inputSchema: { order_id: z.union([z.string(), z.number()]).transform(String) },
      annotations: READ,
      _meta: UI,
    },
    wrap(async ({ order_id }) => {
      const o = await authRequest("GET", `/customers/{uuid}/orders/${order_id}/`);
      const lines = await orderLines(order_id);
      const order = { ...compactOrder(o), lines: lines.map(compactOrderLine) };
      return withCards(order, orderCards(order));
    })
  );

  server.registerTool(
    "purchase_history",
    {
      title: "Purchase history analysis",
      description:
        "Aggregate the last N online orders into per-product stats: how many orders included it, total quantity, typical quantity, last bought date, " +
        "and spend per order. Great for 'what do I usually buy?' and for rebuilding a usual basket.",
      inputSchema: { max_orders: z.number().int().min(1).max(60).default(15), top: z.number().int().min(1).max(300).default(60) },
      annotations: READ,
      _meta: UI,
    },
    wrap(async ({ max_orders, top }) => {
      const orders = await allPages("/customers/{uuid}/orders/", { max: max_orders });
      const stats = new Map();
      const perOrder = [];
      for (const o of orders) {
        const co = compactOrder(o);
        if (/cancel/i.test(String(co.status))) continue;
        let lines = [];
        try {
          lines = (await orderLines(co.order_id)).map(compactOrderLine);
        } catch {
          continue;
        }
        perOrder.push({ order_id: co.order_id, date: co.delivery_date, status: co.status, total_eur: co.total_eur, products: lines.length });
        for (const l of lines) {
          const q = Number(l.prepared_quantity ?? l.ordered_quantity ?? 0);
          const s = stats.get(l.product_id) || { product_id: l.product_id, name: l.name, orders: 0, total_quantity: 0, last_bought: null, last_unit_price: null };
          s.orders += 1;
          s.total_quantity += q;
          s.last_bought ??= co.delivery_date;
          s.last_unit_price ??= l.unit_price;
          s.thumbnail ??= l.thumbnail;
          s.size ??= l.size;
          s.url ??= l.url;
          stats.set(l.product_id, s);
        }
      }
      const n = perOrder.length || 1;
      const products = [...stats.values()]
        .map((s) => ({ ...s, total_quantity: +s.total_quantity.toFixed(3), typical_quantity: +(s.total_quantity / s.orders).toFixed(2), frequency: `${s.orders}/${n} orders` }))
        .sort((a, b) => b.orders - a.orders || b.total_quantity - a.total_quantity);
      const result = { orders_analyzed: perOrder.length, orders: perOrder, distinct_products: products.length, products: products.slice(0, top) };
      return withCards(
        result,
        gridCards({
          title: "What you usually buy",
          subtitle: `From your last ${perOrder.length} orders · badge: orders it was in`,
          items: result.products.map((s) =>
            card(
              { ...s, price: s.last_unit_price },
              {
                badge: `${s.orders}/${perOrder.length}`,
                extra: [`usually ${(Math.round(s.typical_quantity * 2) / 2).toLocaleString("es-ES")}`, s.last_bought && `last ${s.last_bought.slice(8, 10)}/${s.last_bought.slice(5, 7)}`].filter(Boolean).join(" · "),
              }
            )
          ),
        })
      );
    })
  );

  server.registerTool(
    "add_order_to_cart",
    {
      title: "Re-order into cart",
      description: "Add every product from a past order to the cart (with the same quantities). Use list_orders to find the id.",
      inputSchema: { order_id: z.union([z.string(), z.number()]).transform(String), exclude_product_ids: z.array(z.string()).default([]) },
      annotations: WRITE,
      _meta: UI,
    },
    wrap(async ({ order_id, exclude_product_ids }) => {
      const r = await authRequest("GET", `/customers/{uuid}/orders/${order_id}/repeat/`);
      const skip = new Set(exclude_product_ids);
      const items = (r.results || [])
        .map((l) => ({ product_id: String(l.product_id ?? l.product?.id), quantity: Number(l.quantity || 1), mode: "add" }))
        .filter((l) => l.product_id && !skip.has(l.product_id));
      return cartResult(await applyCartChanges(items, "RO"));
    })
  );

  server.registerTool(
    "list_store_tickets",
    {
      title: "In-store tickets",
      description: "Digital tickets (receipts) from purchases in physical Mercadona stores, if the user enabled digital tickets.",
      inputSchema: { page: z.number().int().min(1).default(1) },
      annotations: READ,
    },
    wrap(async ({ page }) => prune(await authRequest("GET", "/customers/{uuid}/digital-tickets/", { params: { page } })))
  );

  // ----- recommendations & lists -----

  server.registerTool(
    "my_regulars",
    {
      title: "My regulars",
      description: "Mercadona's own 'Mis habituales' list: products this customer buys regularly, with the shop's recommended quantity.",
      inputSchema: {},
      annotations: READ,
      _meta: UI,
    },
    wrap(async () => {
      const r = await authRequest("GET", "/customers/{uuid}/recommendations/myregulars/");
      const list = (Array.isArray(r) ? r : r.results || []).map((x) => ({ ...compactProduct(x.product), recommended_quantity: x.recommended_quantity }));
      const sections = new Map(); // section name -> cards, in the order Mercadona lists the regulars
      for (const p of list) {
        const name = p.section || "Other";
        if (!sections.has(name)) sections.set(name, []);
        sections.get(name).push(card(p, { badge: p.recommended_quantity ? `×${p.recommended_quantity}` : undefined }));
      }
      return withCards(
        list,
        gridCards({ title: "My regulars", subtitle: `${list.length} products you buy regularly · badge: suggested quantity`, groups: [...sections].map(([name, items]) => ({ name, items })) })
      );
    })
  );

  server.registerTool(
    "add_regulars_to_cart",
    {
      title: "My regulars → cart",
      description: "Add products from 'my regulars' to the cart with Mercadona's recommended quantity (or all of them if product_ids is omitted — ask first, the list can be long).",
      inputSchema: { product_ids: z.array(z.string()).optional() },
      annotations: WRITE,
      _meta: UI,
    },
    wrap(async ({ product_ids }) => {
      const r = await authRequest("GET", "/customers/{uuid}/recommendations/myregulars/");
      const want = product_ids ? new Set(product_ids) : null;
      const items = (Array.isArray(r) ? r : r.results || [])
        .filter((x) => !want || want.has(String(x.product.id)))
        .map((x) => ({ product_id: String(x.product.id), quantity: Number(x.recommended_quantity || 1), mode: "add" }));
      return cartResult(await applyCartChanges(items, "MR"));
    })
  );

  server.registerTool(
    "list_shopping_lists",
    { title: "Shopping lists", description: "The customer's saved shopping lists.", inputSchema: {}, annotations: READ },
    wrap(async () => {
      const r = await authRequest("GET", "/customers/{uuid}/shopping-lists/");
      return (r.shopping_lists || r.results || []).map((l) => ({ id: l.id, name: l.name, products_count: l.products_quantity ?? l.products_count }));
    })
  );

  server.registerTool(
    "get_shopping_list",
    { title: "Shopping list", description: "Products in one shopping list.", inputSchema: { list_id: z.string() }, annotations: READ, _meta: UI },
    wrap(async ({ list_id }) => {
      const l = await authRequest("GET", `/customers/{uuid}/shopping-lists/${list_id}/`);
      const out = { id: l.id, name: l.name, products: (l.products || []).map((p) => (p.display_name ? compactProduct(p) : prune(p))) };
      return withCards(out, gridCards({ title: l.name, subtitle: `Shopping list · ${out.products.length} products`, items: out.products.filter((p) => p.name).map((p) => card(p)) }));
    })
  );

  server.registerTool(
    "create_shopping_list",
    {
      title: "Create shopping list",
      description: "Create a named shopping list, optionally with products.",
      inputSchema: { name: z.string().min(1), product_ids: z.array(z.string()).default([]) },
      annotations: WRITE,
    },
    wrap(async ({ name, product_ids }) => {
      const r = await authRequest("POST", "/customers/{uuid}/shopping-lists/", { body: { name } });
      for (const pid of product_ids) await authRequest("POST", `/customers/{uuid}/shopping-lists/${r.id}/products/`, { body: { merca_code: pid } });
      return { list_id: r.id, name, added: product_ids.length };
    })
  );

  server.registerTool(
    "update_shopping_list",
    {
      title: "Edit shopping list",
      description: "Add products to a shopping list and/or remove products from it.",
      inputSchema: { list_id: z.string(), add_product_ids: z.array(z.string()).default([]), remove_product_ids: z.array(z.string()).default([]) },
      annotations: WRITE,
    },
    wrap(async ({ list_id, add_product_ids, remove_product_ids }) => {
      for (const pid of add_product_ids) await authRequest("POST", `/customers/{uuid}/shopping-lists/${list_id}/products/`, { body: { merca_code: pid } });
      for (const pid of remove_product_ids) await authRequest("DELETE", `/customers/{uuid}/shopping-lists/${list_id}/products/${pid}/`);
      return { list_id, added: add_product_ids.length, removed: remove_product_ids.length };
    })
  );

  server.registerTool(
    "add_shopping_list_to_cart",
    {
      title: "Shopping list → cart",
      description: "Add all products of a shopping list to the cart (quantity from the list, default 1).",
      inputSchema: { list_id: z.string() },
      annotations: WRITE,
      _meta: UI,
    },
    wrap(async ({ list_id }) => {
      const l = await authRequest("GET", `/customers/{uuid}/shopping-lists/${list_id}/`);
      const items = (l.products || l.items || []).map((x) => ({
        product_id: String(x.product?.id ?? x.id ?? x.merca_code),
        quantity: Number(x.quantity || x.recommended_quantity || 1),
        mode: "add",
      }));
      if (!items.length) return { message: "List is empty", list: prune(l) };
      return cartResult(await applyCartChanges(items, "SL"));
    })
  );

  server.registerTool(
    "delete_shopping_list",
    {
      title: "Delete shopping list",
      description: "Permanently delete a shopping list. Requires confirm=true; ask the user first.",
      inputSchema: { list_id: z.string(), confirm: z.literal(true) },
      annotations: { ...WRITE, destructiveHint: true },
    },
    wrap(async ({ list_id }) => {
      await authRequest("DELETE", `/customers/{uuid}/shopping-lists/${list_id}/`);
      return { deleted: list_id };
    })
  );

  // ----- delivery -----

  server.registerTool(
    "list_addresses",
    { title: "Delivery addresses", description: "Saved delivery addresses (ids are needed for delivery_slots).", inputSchema: {}, annotations: READ },
    wrap(async () => {
      const r = await authRequest("GET", "/customers/{uuid}/addresses/");
      return (r.results || []).map((a) => ({
        id: a.id,
        address: [a.address, a.address_detail].filter(Boolean).join(", "),
        postal_code: a.postal_code,
        town: a.town,
        default: !!a.permanent_address,
        comments: a.comments || undefined,
      }));
    })
  );

  server.registerTool(
    "delivery_slots",
    {
      title: "Delivery slots",
      description: "Available delivery time slots and their prices for a saved address (default address if omitted).",
      inputSchema: { address_id: z.union([z.string(), z.number()]).transform(String).optional() },
      annotations: READ,
    },
    wrap(async ({ address_id }) => {
      let id = address_id;
      if (!id) {
        const a = await authRequest("GET", "/customers/{uuid}/addresses/");
        const list = a.results || [];
        id = String((list.find((x) => x.permanent_address) || list[0] || {}).id || "");
        if (!id) throw new Error("No saved addresses.");
      }
      const r = await authRequest("GET", `/customers/{uuid}/addresses/${id}/slots/`);
      const days = {};
      for (const s of r.results || []) {
        if (!s.available || s.open === false) continue;
        const day = localTime(s.start, { weekday: "short", day: "2-digit", month: "2-digit" });
        (days[day] ||= []).push(`${localTime(s.start, { hour: "2-digit", minute: "2-digit" })}–${localTime(s.end, { hour: "2-digit", minute: "2-digit" })} (${s.price} €)`);
      }
      return { address_id: id, timezone: "Europe/Madrid", available_slots_by_day: days };
    })
  );

  registerCards(server);

  // ----- prompt -----

  server.registerPrompt(
    "weekly_basket",
    {
      title: "Build my usual basket",
      description: "Rebuild a usual weekly shop from purchase history and 'my regulars', then fill the cart.",
      argsSchema: { notes: z.string().optional().describe("Anything special this week, e.g. 'guests on Saturday, no fish'") },
    },
    ({ notes }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              "Using the Mercadona tools: check mercadona_status, then look at purchase_history (last ~10 orders) and my_regulars. " +
              "Propose a basket of the products I buy most regularly with typical quantities, grouped by section, with an estimated total. " +
              "Point out anything I'm probably running out of. Wait for my OK, then add it with update_cart and show the final cart. " +
              "Do not check out." +
              (notes ? `\nThis week: ${notes}` : ""),
          },
        },
      ],
    })
  );

  return server;
}

export async function serveStdio() {
  const server = buildServer();
  await server.connect(new StdioServerTransport());
}
