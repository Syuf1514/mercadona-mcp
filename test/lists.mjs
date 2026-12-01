import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
const c = new Client({ name: "t", version: "0" });
await c.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/cli.js", import.meta.url))] }));
const call = async (name, args = {}) => { const r = await c.callTool({ name, arguments: args }); const t = r.content[0].text; if (r.isError) throw new Error(`${name}: ${t}`); return JSON.parse(t); };
const brief = (cart) => `${cart.products_count} products, ${cart.total_eur} €`;
try {
  const created = await call("create_shopping_list", { name: "MCP test (temporary)", product_ids: ["10382", "3824"] });
  console.log("created", created);
  await call("update_shopping_list", { list_id: created.list_id, add_product_ids: ["30167"], remove_product_ids: ["3824"] });
  const l = await call("get_shopping_list", { list_id: created.list_id });
  console.log("list now:", l.products.map((p) => `${p.id} ${p.name}`));
  const r1 = await call("add_shopping_list_to_cart", { list_id: created.list_id });
  console.log("list→cart:", brief(r1.cart), r1.not_accepted_by_shop || "");
  console.log("deleted", await call("delete_shopping_list", { list_id: created.list_id, confirm: true }));
  const lists = await call("list_shopping_lists");
  console.log("lists left:", lists.map((x) => x.name));
  const r2 = await call("add_order_to_cart", { order_id: "34717234" });
  console.log("reorder→cart:", brief(r2.cart), "rejected:", r2.not_accepted_by_shop?.length || 0);
  const r3 = await call("add_regulars_to_cart", { product_ids: ["28198", "69690"] });
  console.log("regulars→cart:", brief(r3.cart));
} finally {
  const r = await call("clear_cart", { confirm: true });
  console.log("cleared:", brief(r.cart));
  await c.close();
}
