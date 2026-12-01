import { authRequest, setPostalCode } from "../src/api.js";
const shape = (x, d = 0) => {
  if (Array.isArray(x)) return x.length ? [shape(x[0], d + 1), `…${x.length}`] : [];
  if (x && typeof x === "object") { if (d > 3) return "{…}"; const o = {}; for (const [k, v] of Object.entries(x)) o[k] = shape(v, d + 1); return o; }
  return typeof x === "string" ? (x.length > 40 ? x.slice(0, 40) + "…" : x) : x;
};
const c = await authRequest("GET", "/customers/{uuid}/");
console.log("customer pc:", c.current_postal_code);
if (c.current_postal_code) console.log(await setPostalCode(c.current_postal_code));
for (const p of process.argv.slice(2)) {
  try { const r = await authRequest("GET", p); console.log(`\n### ${p}\n` + JSON.stringify(shape(r), null, 1).slice(0, 2500)); }
  catch (e) { console.log(`\n### ${p} ERROR ${e.message.slice(0, 200)}`); }
}
