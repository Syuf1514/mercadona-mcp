// Local index of the public catalog, used for product search.
// (The site's own search backend rejects non-browser clients, so we crawl the
// ~150 public category pages once and search them locally. Cached for 12h.)

import fs from "node:fs";
import path from "node:path";
import { HOME, getConfig, publicRequest } from "./api.js";
import { compactProduct } from "./format.js";

const TTL_MS = 12 * 60 * 60 * 1000;
const mem = new Map(); // key -> index

function cacheFile(key) {
  return path.join(HOME, `catalog-v2-${key}.json`);
}

export function normalize(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9ñ%.,]+/g, " ")
    .trim();
}

function stem(tok) {
  if (tok.length > 4 && tok.endsWith("es")) return tok.slice(0, -2);
  if (tok.length > 3 && tok.endsWith("s")) return tok.slice(0, -1);
  return tok;
}

async function crawl({ lang, warehouse }) {
  const top = await publicRequest("GET", "/categories/");
  const leafIds = [];
  for (const t of top.results || []) for (const c of t.categories || []) leafIds.push({ id: c.id, top: t.name });
  const products = new Map();
  const queue = [...leafIds];
  async function worker() {
    while (queue.length) {
      const { id, top: topName } = queue.shift();
      let cat;
      try {
        cat = await publicRequest("GET", `/categories/${id}/`);
      } catch {
        continue;
      }
      for (const sub of cat.categories || []) {
        const catPath = `${topName} > ${cat.name} > ${sub.name}`;
        for (const p of sub.products || []) {
          if (products.has(p.id)) continue;
          products.set(p.id, { ...compactProduct(p), category_path: catPath, category_id: cat.id });
        }
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return { built_at: Date.now(), lang, warehouse, products: [...products.values()] };
}

export async function getIndex({ refresh = false } = {}) {
  const { lang, warehouse } = getConfig();
  const key = `${warehouse}-${lang}`;
  let idx = mem.get(key);
  if (!idx && !refresh) {
    try {
      idx = JSON.parse(fs.readFileSync(cacheFile(key), "utf8"));
    } catch {}
  }
  if (!idx || refresh || Date.now() - idx.built_at > TTL_MS) {
    idx = await crawl({ lang, warehouse });
    try {
      fs.mkdirSync(HOME, { recursive: true });
      fs.writeFileSync(cacheFile(key), JSON.stringify(idx));
    } catch {}
  }
  if (!idx._prepared) {
    for (const p of idx.products) {
      p._name = normalize(`${p.name} ${p.packaging || ""}`);
      p._cat = normalize(p.category_path);
    }
    idx._prepared = true;
  }
  mem.set(key, idx);
  return idx;
}

function tokenScore(tok, nameWords, nameStr, catStr) {
  const st = stem(tok);
  if (nameWords.includes(tok)) return 10;
  if (nameWords.some((w) => stem(w) === st)) return 9;
  if (nameWords.some((w) => w.startsWith(st))) return 6;
  if (nameStr.includes(st)) return 4;
  if (catStr.includes(st)) return 3;
  return 0;
}

export async function searchProducts(query, { limit = 20, category, maxPrice } = {}) {
  const idx = await getIndex();
  const toks = normalize(query).split(" ").filter(Boolean);
  const catFilter = category ? normalize(category) : null;
  const scored = [];
  for (const p of idx.products) {
    if (catFilter && !p._cat.includes(catFilter)) continue;
    if (maxPrice != null && Number(p.price) > maxPrice) continue;
    const words = p._name.split(" ");
    let score = 0;
    let ok = true;
    for (const t of toks) {
      const s = tokenScore(t, words, p._name, p._cat);
      if (!s) {
        ok = false;
        break;
      }
      score += s;
    }
    if (!ok) continue;
    // prefer matches early in the name and shorter names
    const firstPos = toks.length ? p._name.indexOf(stem(toks[0])) : 0;
    score += Math.max(0, 3 - firstPos / 10) - p._name.length / 200;
    scored.push({ p, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const strip = ({ _name, _cat, ...rest }) => rest;
  return {
    total_matches: scored.length,
    catalog_size: idx.products.length,
    catalog_built_at: new Date(idx.built_at).toISOString(),
    warehouse: idx.warehouse,
    results: scored.slice(0, limit).map((s) => strip(s.p)),
  };
}
