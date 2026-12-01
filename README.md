# mercadona-mcp

An MCP server that lets Claude (or any MCP-capable agent) use **tienda.mercadona.es**: search the catalog, read your orders and purchase history, and fill your cart. **It never checks out or pays.** You place the order yourself on the website.

## How it works (and why not "browser automation")

People often build these marketplace servers by driving a headless browser: click, read the DOM, click again. That approach is slow, breaks whenever the UI changes, and burns tokens. It's mostly unnecessary, because nearly every modern shop is a single-page app talking to its own JSON API. This server takes that route:

| Layer | What it does |
|---|---|
| **Site's internal JSON API** (`tienda.mercadona.es/api/...`) | All data and cart operations. Endpoints were found by reading the site's public JS bundle. Fast, structured, and stable for longer than the HTML. |
| **Real browser, for login only** | Mercadona's login needs reCAPTCHA, so `login` opens a normal Chrome window and **you** sign in. The server then copies the session token from the page's `localStorage["MO-user"]`. Your password never passes through this code. Tokens refresh automatically. |
| **Local catalog index** | The site's search backend blocks non-browser clients, so the server crawls the ~150 public category pages (≈4,400 products) and searches them locally with accent-insensitive matching. The first search takes about 20 s; results are cached for 12 h in `~/.mercadona-mcp/`. |

This is unofficial and uses undocumented endpoints, so Mercadona can change them at any time. Request volume is small and paced (≥120 ms between calls).

## Tools

**Setup:** `mercadona_status`, `mercadona_login`, `mercadona_import_session`, `mercadona_logout`, `set_postal_code`

**Catalog (no login):** `search_products`, `list_categories`, `browse_category`, `get_product` (ingredients, allergens, origin, similar products), `refresh_catalog`

**Cart:** `get_cart`, `update_cart` (add or set quantities, many items in one call), `remove_from_cart`, `clear_cart` (needs `confirm: true`), `add_order_to_cart` (re-order), `add_shopping_list_to_cart`, `add_regulars_to_cart`

**History:** `list_orders`, `get_order` (every line: ordered vs. prepared quantity, price paid), `purchase_history` (what you buy, how often, typical quantities), `my_regulars` (Mercadona's "Mis habituales"), `list_store_tickets` (in-store digital receipts, if enabled)

**Lists and delivery:** `list_shopping_lists`, `get_shopping_list`, `create_shopping_list`, `update_shopping_list`, `delete_shopping_list` (needs `confirm: true`), `list_addresses`, `delivery_slots`

**Prompt:** `weekly_basket` rebuilds your usual shop from history, asks for your OK, then fills the cart.

## Tested

All 29 tools were run against a live account (December 2026): reading orders, history, regulars, lists, addresses and slots; adding, setting, removing and clearing cart items; re-ordering a 38-item order; creating, editing and deleting a list. `test/smoke.mjs` and `test/lists.mjs` are the scripts used. `lists.mjs` changes your real cart and lists, then cleans up.

## Setup

```bash
npm install
node src/cli.js postal-code 28001     # your delivery postal code (sets the warehouse and prices)
node src/cli.js login                 # opens Chrome; sign in, and the window closes by itself
node src/cli.js status
```

Register with Claude Code:

```bash
claude mcp add --scope user mercadona -- node /ABSOLUTE/PATH/mercadona-mcp/src/cli.js
```

Claude Desktop or other clients (`claude_desktop_config.json` and similar):

```json
{ "mcpServers": { "mercadona": { "command": "node", "args": ["/ABSOLUTE/PATH/mercadona-mcp/src/cli.js"] } } }
```

You can also log in from chat: ask the agent to call `mercadona_login`.

**Fallback login:** if the automated Chrome window gives you trouble (Google sign-in sometimes refuses automated browsers), log in to tienda.mercadona.es in your normal browser. Then run `localStorage.getItem('MO-user')` in the DevTools console and pass the result to `node src/cli.js import-session '<json>'` (or the `mercadona_import_session` tool).

## Files

`~/.mercadona-mcp/` holds `config.json` (postal code and warehouse), `session.json` (token, mode 600), `catalog-*.json` (search index), and `chrome-profile/` (the login browser profile). Override the location with `MERCADONA_MCP_HOME`.

## Ideas for more

- Price tracking: diff the catalog index daily and alert when a usual product drops in price.
- Meal planning: recipe → ingredients → `search_products` → `update_cart`.
- Nutrition and allergen filters over `get_product`.
- "Running low" predictions from `purchase_history` intervals.
- The same pattern (read the SPA bundle, call its JSON API, log in through a real browser) works for most shops, e.g. Carrefour, DIA, Alcampo or Amazon. Only the endpoint map changes.
