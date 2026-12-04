// Read-only access to the public siamoods.com catalog API.

import { config } from './config.js';

const LANGS = ['hy', 'en', 'ru'];
const normLang = (l) => (LANGS.includes(l) ? l : 'hy');

async function getJson(path, params = {}) {
  const url = new URL(`${config.siteApiBaseUrl}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(`${k}[]`, String(x)));
    else url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Catalog ${path} -> ${res.status}`);
  return res.json();
}

export function productUrl(slug, lang) {
  const l = normLang(lang);
  const prefix = l === 'hy' ? '' : `/${l}`;
  return `${config.siteBaseUrl}${prefix}/product/${slug}`;
}

// ---- Category / stone / collection names → IDs (refreshed every 6h) ----

let taxonomy = null;
let taxonomyAt = 0;

export async function getTaxonomy() {
  if (taxonomy && Date.now() - taxonomyAt < 6 * 3600 * 1000) return taxonomy;
  const result = {};
  for (const lang of LANGS) {
    const data = await getJson('/store-data', { lang });
    result[lang] = {
      types: (data.types || []).map((t) => ({
        id: t.id,
        name: t.name,
        slug: t.slug,
        subTypes: (t.subTypes || []).map((st) => ({ id: st.id, name: st.name, slug: st.slug })),
      })),
      stones: (data.stones || []).map((t) => ({ id: t.id, name: t.name })),
      collections: (data.collections || []).map((t) => ({ id: t.id, name: t.name })),
    };
  }
  taxonomy = result;
  taxonomyAt = Date.now();
  return taxonomy;
}

// Text block for the system prompt: lets the model pick IDs itself.
export async function taxonomyText() {
  const t = await getTaxonomy();
  const line = (key) =>
    t.hy[key]
      .map((item) => {
        const en = t.en[key].find((x) => x.id === item.id)?.name;
        const ru = t.ru[key].find((x) => x.id === item.id)?.name;
        return `${item.id}: ${item.name} / ${en || '-'} / ${ru || '-'}`;
      })
      .join('\n');
  const subLines = t.hy.types
    .filter((ty) => ty.subTypes?.length)
    .map((ty) => {
      const subs = ty.subTypes.map((st) => {
        const en = t.en.types.find((x) => x.id === ty.id)?.subTypes?.find((x) => x.id === st.id)?.name;
        const ru = t.ru.types.find((x) => x.id === ty.id)?.subTypes?.find((x) => x.id === st.id)?.name;
        return `${st.id}: ${st.name} / ${en || '-'} / ${ru || '-'}`;
      });
      return `${ty.name} (${ty.id}) → ${subs.join('; ')}`;
    })
    .join('\n');
  return [
    'PRODUCT TYPES (id: hy / en / ru):',
    line('types'),
    '',
    'SUB-TYPES (for store_filter_link sub_type_ids):',
    subLines,
    '',
    'STONES / MATERIALS (id: hy / en / ru):',
    line('stones'),
    '',
    'COLLECTIONS / THEMES (id: hy / en / ru):',
    line('collections'),
  ].join('\n');
}

// ---- Filtered catalog link (same URL the website's own filters produce) ----
// e.g. https://siamoods.com/store?type=27453,27454&stone=27473&filter=26810&min_price=4900&max_price=16700&balance=1
// One product type (and optionally one of its sub-types) gets the site's category page:
// /store/krtsqazarder (brooches), /ru/store/broshi, /store/akandjogher/mekhik (stud earrings).
export async function storeLink(input = {}) {
  const l = LANGS.includes(input.lang) ? input.lang : 'hy';
  const prefix = l === 'hy' ? '' : `/${l}`;
  const ids = (a) => (Array.isArray(a) ? a.map(Number).filter(Number.isInteger) : []);
  const typeIds = ids(input.type_ids);
  const subIds = ids(input.sub_type_ids);
  let path = '/store';
  const q = [];
  let tax = null;
  try {
    tax = await getTaxonomy();
  } catch {}
  const type = typeIds.length === 1 && tax?.[l]?.types.find((t) => t.id === typeIds[0]);
  if (type?.slug) {
    path += `/${type.slug}`;
    const sub = subIds.length === 1 && type.subTypes?.find((st) => st.id === subIds[0]);
    if (sub?.slug) path += `/${sub.slug}`;
    else if (subIds.length) q.push(`sub_type=${subIds.join('%2C')}`);
  } else {
    if (typeIds.length) q.push(`type=${typeIds.join('%2C')}`);
    if (subIds.length) q.push(`sub_type=${subIds.join('%2C')}`);
  }
  if (ids(input.stone_ids).length) q.push(`stone=${ids(input.stone_ids).join('%2C')}`);
  if (ids(input.collection_ids).length) q.push(`filter=${ids(input.collection_ids).join('%2C')}`);
  if (input.min_price != null || input.max_price != null) {
    q.push(`min_price=${Math.max(0, Number(input.min_price) || 0)}`);
    q.push(`max_price=${Number(input.max_price) || 10_000_000}`);
  }
  if (input.discounted_only) q.push('discount=1');
  if (input.in_stock_only !== false) q.push('balance=1');
  return { url: `${config.siteBaseUrl}${prefix}${path}${q.length ? `?${q.join('&')}` : ''}` };
}

// ---- Replace a bare catalog link with the category page of the pieces in the same message ----
// Product slugs look like artsathya-<kind>-<code>; <kind> → the Armenian category slug.
const KIND_TO_CATEGORY = {
  matani: 'mataniner',
  akandjogher: 'akandjogher',
  vznots: 'vznotcner',
  vznotc: 'vznotcner',
  vznutc: 'vznotcner',
  aparandjan: 'aparandjanner',
  kakhazard: 'kakhazarder',
  shghtha: 'shghthaner',
  krtsqazard: 'krtsqazarder',
};
const WORD_TO_CATEGORY = [
  [/մատանի|\bmatani|\brings?\b|кольц/i, 'mataniner'],
  [/ականջօղ|օղեր|akanjox|earring|серьг/i, 'akandjogher'],
  [/վզնոց|vznoc|necklace|колье/i, 'vznotcner'],
  [/ապարանջան|թևնոց|bracelet|браслет/i, 'aparandjanner'],
  [/կախազարդ|pendant|подвеск/i, 'kakhazarder'],
  [/շղթա|chain|цепоч/i, 'shghthaner'],
  [/կրծքազարդ|բրոշ|brooch|брош/i, 'krtsqazarder'],
];

export async function fixStoreLinks(text) {
  const bare = /https:\/\/siamoods\.com(\/(?:en|ru))?\/store(?![\w/?])/g;
  if (!bare.test(text)) return text;
  const counts = {};
  for (const m of text.matchAll(/\/product\/artsathya-([a-z]+)-/g)) {
    const cat = KIND_TO_CATEGORY[m[1]];
    if (cat) counts[cat] = (counts[cat] || 0) + 1;
  }
  let hyCat = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!hyCat) hyCat = WORD_TO_CATEGORY.find(([re]) => re.test(text))?.[1];
  if (!hyCat) return text;
  let tax = null;
  try {
    tax = await getTaxonomy();
  } catch {}
  const id = tax?.hy?.types.find((t) => t.slug === hyCat)?.id;
  return text.replace(bare, (all, prefix) => {
    const lang = prefix ? prefix.slice(1) : 'hy';
    const slug = lang === 'hy' ? hyCat : tax?.[lang]?.types.find((t) => t.id === id)?.slug;
    return slug ? `${config.siteBaseUrl}${prefix || ''}/store/${slug}` : all;
  });
}

// ---- Store stock (Haysell, nightly, via SiaMoods Hub) ----
export async function storeStock(input = {}) {
  if (!config.storeStockToken) return { error: 'Store stock is not available right now.' };
  const codes = (input.codes || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean).slice(0, 12);
  if (!codes.length) return { error: 'Pass product codes, e.g. ["SR181"].' };
  const res = await fetch(`${config.storeStockUrl}?codes=${encodeURIComponent(codes.join(','))}`, {
    headers: { Authorization: `Bearer ${config.storeStockToken}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return { error: `Store stock lookup failed (HTTP ${res.status}).` };
  return res.json();
}

// ---- Search ----

const codeToSlug = new Map(); // filled from every search result
const productCache = new Map(); // `${lang}:${slug}` -> { at, data }

const SORTS = { newest: 0, price_high_to_low: 3, price_low_to_high: 4, biggest_discount: 5, popular: 7 };

function shortProduct(p, lang) {
  const sizes = (p.variations || [])
    .filter((v) => Number(v.available) > 0)
    .map((v) => v.title);
  const outOfStockSizes = (p.variations || [])
    .filter((v) => !(Number(v.available) > 0))
    .map((v) => v.title);
  const code = (p.title || '').split(' ').pop();
  if (code && p.slug) codeToSlug.set(`${lang}:${code.toUpperCase()}`, p.slug);
  return {
    title: p.title,
    code,
    slug: p.slug,
    price_amd: p.price,
    discount_price_amd: p.discount ? p.discount_price : null,
    discount_percent: p.discount || null,
    in_stock: Number(p.available) > 0,
    sizes_in_stock: sizes.length ? sizes : undefined,
    sizes_out_of_stock: outOfStockSizes.length ? outOfStockSizes : undefined,
    url: productUrl(p.slug, lang),
    image: p.images?.[0]?.ogg_image || p.images?.[0]?.image || null,
  };
}

export async function searchProducts(input) {
  const lang = normLang(input.lang);
  const params = {
    lang,
    search: input.query,
    type: input.type_ids,
    stone: input.stone_ids,
    filter: input.collection_ids,
    discount: input.discounted_only ? 1 : undefined,
    balance: input.include_out_of_stock ? undefined : 1,
    sort_by: SORTS[input.sort] ?? SORTS.popular,
  };
  // The site applies a price range only when both ends are present.
  if (input.min_price != null || input.max_price != null) {
    params.min_price = input.min_price ?? 0;
    params.max_price = input.max_price ?? 10_000_000;
  }
  const data = await getJson('/products', params);
  const limit = Math.min(Math.max(Number(input.limit) || 5, 1), 8);
  const products = (data.data || []).slice(0, limit).map((p) => shortProduct(p, lang));
  if (input.with_matching_sets) await attachMatchingSets(products, lang);
  return { total_found: data.meta?.total ?? (data.data || []).length, products };
}

// Every in-stock product of a type (newest first), for scanning photos. Cached 30 min.
const listCache = new Map();
export async function listAllProducts(input) {
  const lang = normLang(input.lang);
  const params = { lang, type: input.type_ids, stone: input.stone_ids, filter: input.collection_ids, sort_by: SORTS.newest };
  if (!input.include_out_of_stock) params.balance = 1;
  const key = JSON.stringify(params);
  const hit = listCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.products;
  const first = await getJson('/products', { ...params, page: 1 });
  const last = Math.min(Number(first.meta?.last_page) || 1, 40);
  const rest = await Promise.all(
    Array.from({ length: last - 1 }, (_, i) => getJson('/products', { ...params, page: i + 2 }).catch(() => ({ data: [] }))),
  );
  const seen = new Set();
  const products = [first, ...rest]
    .flatMap((d) => d.data || [])
    .map((p) => shortProduct(p, lang))
    .filter((p) => p.slug && !seen.has(p.slug) && seen.add(p.slug));
  listCache.set(key, { at: Date.now(), products });
  if (listCache.size > 50) listCache.delete(listCache.keys().next().value);
  return products;
}

async function fetchProductDetail(slug, lang) {
  const key = `${lang}:${slug}`;
  const hit = productCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;
  const p = await getJson('/product', { lang, slug });
  const d = p.data || p;
  productCache.set(key, { at: Date.now(), data: d });
  if (productCache.size > 500) productCache.delete(productCache.keys().next().value);
  return d;
}

export async function getProduct(input) {
  const lang = normLang(input.lang);
  let slug = input.slug || (input.code && codeToSlug.get(`${lang}:${String(input.code).toUpperCase()}`));
  if (!slug && input.code) {
    const found = await getJson('/products', { lang, search: input.code });
    const exact =
      (found.data || []).find((p) => (p.title || '').toUpperCase().endsWith(input.code.toUpperCase())) ||
      (found.data || [])[0];
    if (!exact) return { found: false };
    slug = exact.slug;
  }
  if (!slug) return { found: false };
  const d = await fetchProductDetail(slug, lang);
  if (!d || !d.title) return { found: false };
  const matching = (d.related_products || []).map((x) => shortProduct(x, lang));
  const chains = (d.linked_products || []).map((x) => shortProduct(x, lang));
  return {
    found: true,
    ...shortProduct(d, lang),
    url: d.url || productUrl(d.slug, lang),
    description: d.specification || d.meta_description || undefined,
    weight: d.weight || undefined,
    dimensions: d.size || undefined,
    variation_type: d.variation_type || undefined,
    // Pieces of the same design/set shown on the product page ("matching items")
    matching_set_items: matching.length ? matching : undefined,
    // Chains suggested for this pendant on the product page
    suggested_chains: chains.length ? chains.slice(0, 4) : undefined,
  };
}

// For several products at once: their matching set pieces (used to build sets).
export async function getMatchingSets(input) {
  const refs = [
    ...(input.slugs || []).map((slug) => ({ slug })),
    ...(input.codes || []).map((code) => ({ code })),
  ].slice(0, 6);
  const found = await Promise.all(refs.map((r) => getProduct({ ...r, lang: input.lang }).catch(() => ({ found: false }))));
  const results = [];
  for (const p of found) {
    if (!p.found) continue;
    results.push({
      code: p.code,
      title: p.title,
      price_amd: p.price_amd,
      discount_price_amd: p.discount_price_amd,
      in_stock: p.in_stock,
      sizes_in_stock: p.sizes_in_stock,
      url: p.url,
      image: p.image,
      matching_set_items: p.matching_set_items || [],
      suggested_chains: p.suggested_chains,
    });
  }
  return { products: results };
}

// Adds in-stock matching set pieces to search results (one parallel round of detail calls).
async function attachMatchingSets(products, lang) {
  await Promise.all(
    products.map(async (p) => {
      try {
        const d = await fetchProductDetail(p.slug, lang);
        const items = (d.related_products || []).map((x) => shortProduct(x, lang)).filter((x) => x.in_stock);
        if (items.length) p.matching_set_items = items;
        const chains = (d.linked_products || []).map((x) => shortProduct(x, lang)).filter((x) => x.in_stock);
        if (chains.length) p.suggested_chains = chains.slice(0, 3);
      } catch {}
    }),
  );
}
