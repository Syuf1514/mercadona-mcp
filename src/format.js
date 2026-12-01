// Turn the site's verbose JSON into compact, model-friendly objects.

export function compactPrice(pi = {}) {
  if (!pi) return {};
  const out = {
    price: pi.unit_price ?? pi.bulk_price ?? null,
    reference_price: pi.reference_price ? `${pi.reference_price} €/${pi.reference_format || ""}`.trim() : undefined,
    size: pi.unit_size != null ? `${pi.unit_size} ${pi.size_format || ""}`.trim() : undefined,
    pack: pi.is_pack ? `${pi.pack_size ?? ""} x ${pi.total_units ?? ""} ${pi.unit_name ?? ""}`.trim() : undefined,
    previous_price: pi.price_decreased && pi.previous_unit_price ? String(pi.previous_unit_price).trim() : undefined,
    sold_by_weight: pi.selling_method && pi.selling_method !== 0 ? true : undefined,
    approx_size: pi.approx_size || undefined,
    min_quantity: pi.min_bunch_amount && pi.min_bunch_amount !== 1 ? pi.min_bunch_amount : undefined,
    step: pi.increment_bunch_amount && pi.increment_bunch_amount !== 1 ? pi.increment_bunch_amount : undefined,

    is_new: pi.is_new || undefined,
  };
  return dropEmpty(out);
}

/** Top-level shop section ("Fruta y verdura"); remembers the site's own section order for grouping. */
export const SECTION_ORDER = new Map();
function sectionOf(p) {
  const c = (p.categories || [])[0];
  if (!c?.name) return undefined;
  if (c.order != null) SECTION_ORDER.set(c.name, c.order);
  return c.name;
}

export function compactProduct(p) {
  if (!p) return p;
  return dropEmpty({
    id: String(p.id),
    name: p.display_name,
    brand: p.brand || undefined,
    packaging: p.packaging || undefined,
    ...compactPrice(p.price_instructions),
    published: p.published === false ? false : undefined,
    unavailable_from: p.unavailable_from || undefined,
    limit: p.limit && p.limit < 999 ? p.limit : undefined,
    age_check: p.badges?.requires_age_check || undefined,
    url: p.share_url || (p.id && p.slug ? `https://tienda.mercadona.es/product/${p.id}/${p.slug}` : undefined),
    section: sectionOf(p),
    thumbnail: p.thumbnail || undefined,

  });
}

export function productDetail(p) {
  const base = compactProduct(p);
  const d = p.details || {};
  const n = p.nutrition_information || {};
  return dropEmpty({
    ...base,
    ean: p.ean,
    origin: p.origin || d.origin,
    categories: (p.categories || []).map(function walk(c) {
      return c.categories?.length ? `${c.name} > ${walk(c.categories[0])}` : c.name;
    }),
    description: d.description || undefined,
    legal_name: d.legal_name || undefined,
    supplier: (d.suppliers || []).map((s) => s.name).join(", ") || undefined,
    storage: d.storage_instructions || undefined,
    usage: d.usage_instructions || undefined,
    mandatory_mentions: d.mandatory_mentions || undefined,
    ingredients: n.ingredients || undefined,
    allergens: n.allergens || undefined,
    photos: (p.photos || []).map((x) => x.regular).slice(0, 3),
  });
}

export function compactCart(cart) {
  if (!cart) return cart;
  const lines = (cart.lines || []).map((l) => {
    const prod = compactProduct(l.product);
    const unit = Number(prod?.price ?? 0);
    return dropEmpty({
      product_id: String(l.product?.id ?? l.product_id),
      name: prod?.name,
      quantity: l.quantity,
      unit_price: prod?.price,
      line_total: unit ? (unit * l.quantity).toFixed(2) : undefined,
      sold_by_weight: prod?.sold_by_weight,
      unavailable: l.product?.published === false || undefined,
      size: prod?.size,
      reference_price: prod?.reference_price,
      section: prod?.section,
      url: prod?.url,
      thumbnail: prod?.thumbnail,
    });
  });
  const estimated = lines.reduce((s, l) => s + Number(l.line_total || 0), 0);
  return dropEmpty({
    cart_id: cart.id,
    version: cart.version,
    open_order_id: cart.open_order_id || undefined,
    products_count: lines.length,
    units: lines.reduce((s, l) => s + Number(l.quantity || 0), 0),
    // the shop's own figure; line totals below are approximate for items with variable weight
    total_eur: cart.summary?.total ?? estimated.toFixed(2),
    note: "Products only, delivery fee not included. Final price is set when the order is prepared (by-weight items vary).",
    lines,
  });
}

export function localTime(iso, opts = { dateStyle: "medium", timeStyle: "short" }) {
  if (!iso) return undefined;
  try {
    return new Date(iso).toLocaleString("es-ES", { timeZone: "Europe/Madrid", ...opts });
  } catch {
    return iso;
  }
}

export function compactOrder(o) {
  if (!o) return o;
  const sum = o.summary || {};
  const upcoming = o.changes_until && new Date(o.changes_until) > new Date();
  return dropEmpty({
    order_id: o.order_id ?? o.id,
    status: o.status_ui ?? o.status,
    delivery: o.slot ? `${localTime(o.slot.start)} – ${localTime(o.slot.end, { timeStyle: "short" })}` : localTime(o.start_date),
    delivery_date: o.start_date ? o.start_date.slice(0, 10) : undefined,
    products_count: o.products_count ?? undefined,
    products_eur: sum.products ?? o.price ?? undefined,
    delivery_fee_eur: sum.slot ?? undefined,
    total_eur: sum.total ?? undefined,
    price_is_final: typeof o.final_price === "boolean" ? o.final_price : undefined,
    editable_until: upcoming ? localTime(o.changes_until) : undefined,
    address: o.address ? [o.address.address, o.address.address_detail, o.address.postal_code, o.address.town].filter(Boolean).join(", ") : undefined,
    card: o.payment_method?.credit_card_number ? `****${o.payment_method.credit_card_number}` : undefined,
    click_and_collect: o.click_and_collect || undefined,
  });
}

export function compactOrderLine(l) {
  const prod = compactProduct(l.product);
  return dropEmpty({
    product_id: prod?.id ?? String(l.product_id ?? ""),
    name: prod?.name,
    ordered_quantity: l.ordered_quantity ?? l.quantity,
    prepared_quantity: l.prepared_quantity ?? undefined,
    result: l.preparation_result ?? undefined,
    paid: l.total_prepared_price ?? undefined,
    unit_price: l.original_price_instructions?.unit_price ?? prod?.price,
    size: prod?.size,
    section: prod?.section,
    url: prod?.url,
    thumbnail: prod?.thumbnail,
  });
}

/** Recursively drop bulky / noisy fields from an unknown payload. */
export function prune(x, depth = 0) {
  if (depth > 8) return x;
  if (Array.isArray(x)) return x.map((v) => prune(v, depth + 1));
  if (x && typeof x === "object") {
    if (x.display_name && x.price_instructions) return compactProduct(x);
    const out = {};
    for (const [k, v] of Object.entries(x)) {
      if (v === null || v === undefined || v === "") continue;
      if (["photos", "badges", "share_url", "thumbnail", "image", "icon_url", "layout"].includes(k)) continue;
      out[k] = prune(v, depth + 1);
    }
    return out;
  }
  return x;
}

export function dropEmpty(o) {
  for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === null || (Array.isArray(o[k]) && !o[k].length)) delete o[k];
  return o;
}


const MODEL_HIDDEN = new Set(["thumbnail", "photos"]);
/** Copy of a payload without image URLs: the cards show the photos, the model doesn't need them. */
export function stripForModel(x) {
  if (Array.isArray(x)) return x.map(stripForModel);
  if (x && typeof x === "object") {
    const out = {};
    for (const [k, v] of Object.entries(x)) if (!MODEL_HIDDEN.has(k)) out[k] = stripForModel(v);
    return out;
  }
  return x;
}
