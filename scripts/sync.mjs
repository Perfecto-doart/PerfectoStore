// Pulls products from Jinxxy + Gumroad and WIP images from a Discord channel,
// then writes data/products.json, data/wip.json and wip/*.jpg|png.
// Runs in GitHub Actions. Keys come from repository secrets, never from this file.
import fs from "node:fs/promises";

const { JINXXY_API_KEY, GUMROAD_TOKEN, DISCORD_BOT_TOKEN, DISCORD_CHANNEL_ID, DISCORD_AUTHOR_ID } = process.env;
const JINXXY_STORE = "perfecto";            // jinxxy.com/<this>/...
const GUMROAD_STORE = "perfectodoart";      // <this>.gumroad.com
const WIP_COUNT = 12;                       // how many WIP images to show

const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJSON = async (f, d) => { try { return JSON.parse(await fs.readFile(f, "utf8")); } catch { return d; } };
const writeIfChanged = async (f, data) => {
  const next = JSON.stringify(data, null, 1) + "\n";
  if ((await fs.readFile(f, "utf8").catch(() => "")) !== next) { await fs.writeFile(f, next); console.log("updated", f); }
};

/* ---------- helpers ---------- */
const cleanName = n => String(n || "").trim()
  .replace(/\s*\|\s*VRChat\s+(Clothing|Outfit)\s*$/i, "")
  .replace(/\bfor for\b/gi, "For").replace(/\s+/g, " ");
const norm = n => cleanName(n).toLowerCase()
  .replace(/\|.*$/, "").replace(/\(audiolink\)|\bfree\b|\bavatar\b|\bvrchat\b|perfecto's|\bultra\b/g, "")
  .replace(/[^a-z0-9]+/g, " ").trim();
const slugOf = u => (String(u || "").split("?")[0].replace(/\/+$/, "").split("/").pop() || "").toLowerCase();
const parseBases = name => {
  const m = cleanName(name).split(/\s+for\s+/i);
  if (m.length < 2) return [];
  return m.pop().replace(/\(.*?\)/g, "").replace(/\|.*$/, "").replace(/\bavatars?\b/gi, "")
    .split(/,|&|\band\b/i).map(s => s.trim()).filter(Boolean);
};
const RULES = [
  ["valentine", /valentine/i], ["christmas", /christmas|santa|new year|xmas/i],
  ["halloween", /halloween|pumpkin|ghost|mummy|\bfall\b|spooky/i], ["yoga", /yoga/i],
  ["summer", /beach|summer|swim/i], ["winter", /winter|puffer|snow/i], ["school", /school|blazer/i],
  ["sports", /sports/i], ["wrestler", /wrestl/i], ["robin", /robin ?hood/i], ["nurse", /nurse/i],
  ["pride", /pride/i], ["goth", /goth|laced/i], ["anime", /anime|furality|jjk|maki|cafe/i],
  ["fx", /lineart|reference|ref sheet|refrence|particle|follower/i]
];
const guessCollection = n => (RULES.find(([, r]) => r.test(n)) || ["special"])[0];
const pick = (o, ...paths) => {
  for (const p of paths) {
    const v = p.split(".").reduce((a, k) => a == null ? a : a[k], o);
    if (v != null && v !== "") return v;
  }
  return null;
};
const money = (cents, cur = "USD") => {
  const v = cents / 100, sym = cur === "USD" ? "$" : cur + " ";
  return sym + (Number.isInteger(v) ? v : v.toFixed(2));
};
const range = (nums, cur, inCents) => {
  const xs = nums.filter(n => typeof n === "number" && isFinite(n)).map(n => inCents ? n : n * 100);
  if (!xs.length) return null;
  const lo = Math.min(...xs), hi = Math.max(...xs);
  if (hi === 0) return "Free";
  const a = lo === 0 ? "Free" : money(lo, cur);
  return lo === hi ? a : `${a}–${money(hi, cur).replace(/^\$/, "$")}`;
};

/* grab the og:image (cover picture) from a public product page */
/* Read a public product page once: cover picture (og:image) + any reviews the page carries.
   Jinxxy's Creator API has no reviews endpoint, so reviews can only come from the page itself:
   1) schema.org JSON-LD (what search engines read), 2) the page's embedded app data (__NEXT_DATA__ / similar). */
const JX_REVIEWS = new Map(); let JX_PAGE_DIAG = { pages: 0, ldReviews: 0, appReviews: 0, sampleKeys: null };
const toRating = r => {
  const v = r.reviewRating?.ratingValue ?? r.rating ?? r.stars ?? r.score;
  if (v != null && !isNaN(Number(v))) return Math.max(1, Math.min(5, Math.round(Number(v))));
  const rec = r.recommended ?? r.is_recommended ?? r.isRecommended ?? r.recommend ?? r.positive ?? r.liked;
  return rec === true ? 5 : rec === false ? 1 : null;
};
const reviewText = r => String(r.reviewBody ?? r.body ?? r.content ?? r.text ?? r.comment ?? r.message ?? r.review ?? "").trim();
const reviewName = r => String(r.author?.name ?? r.author?.username ?? r.author?.display_name ?? r.user?.username ?? r.user?.display_name ?? r.user?.name ?? r.customer?.username ?? r.reviewer?.name ?? (typeof r.author === "string" ? r.author : "") ?? "").trim();
const reviewDate = r => String(r.datePublished ?? r.created_at ?? r.createdAt ?? r.date ?? "").slice(0, 10);
const looksLikeReview = o => o && typeof o === "object" && !Array.isArray(o) && (reviewText(o) || toRating(o) != null) &&
  ["recommended", "is_recommended", "isRecommended", "recommend", "reviewBody", "reviewRating", "rating", "content", "comment"].some(k => k in o);
function findReviewArrays(node, out = [], depth = 0) {
  if (!node || depth > 14 || out.length > 4) return out;
  if (Array.isArray(node)) {
    if (node.length && node.slice(0, 3).every(looksLikeReview)) { out.push(node); return out; }
    for (const x of node) findReviewArrays(x, out, depth + 1);
  } else if (typeof node === "object") {
    for (const [k, v] of Object.entries(node)) if (/review/i.test(k) && Array.isArray(v) && v.length && v.every(looksLikeReview)) out.push(v); else findReviewArrays(v, out, depth + 1);
  }
  return out;
}
async function pageInfo(url) {
  try {
    const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (store-sync)", accept: "text/html" } });
    if (!r.ok) return { image: "", reviews: [] };
    const html = await r.text(); JX_PAGE_DIAG.pages++;
    const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    const image = m ? m[1].replace(/&amp;/g, "&") : "";
    const reviews = [];
    // 1) JSON-LD
    for (const s of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      try { const j = JSON.parse(s[1]); for (const node of [j].flat()) for (const g of [node, ...(node["@graph"] || [])]) for (const rv of [g?.review].flat().filter(Boolean)) { reviews.push(rv); JX_PAGE_DIAG.ldReviews++; } } catch {}
    }
    // 2) embedded app data
    if (!reviews.length) {
      for (const s of html.matchAll(/<script[^>]*(?:id=["']__NEXT_DATA__["']|type=["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/gi)) {
        try { const arrs = findReviewArrays(JSON.parse(s[1])); for (const a of arrs) { reviews.push(...a); JX_PAGE_DIAG.appReviews += a.length; if (!JX_PAGE_DIAG.sampleKeys) JX_PAGE_DIAG.sampleKeys = Object.keys(a[0]); } } catch {}
      }
    }
    return { image, reviews };
  } catch { return { image: "", reviews: [] }; }
}
async function pageImage(url) { return (await pageInfo(url)).image; }

/* ---------- Jinxxy ---------- */
async function fetchJinxxy() {
  if (!JINXXY_API_KEY) { console.log("No JINXXY_API_KEY, skipping Jinxxy"); return null; }
  const base = "https://api.creators.jinxxy.com/v1";
  const headers = { "x-api-key": JINXXY_API_KEY, accept: "application/json" };
  const get = async path => {
    for (let t = 0; t < 3; t++) {
      const r = await fetch(base + path, { headers });
      if (r.status === 429) { await sleep(Number(r.headers.get("retry-after") || 30) * 1000); continue; }
      if (!r.ok) throw new Error(`Jinxxy ${path} -> ${r.status} ${(await r.text()).slice(0, 300)}`);
      return r.json();
    }
    throw new Error("Jinxxy rate limited");
  };
  const all = [];
  for (let page = 1; page <= 50; page++) {
    const j = await get(`/products?limit=100&page=${page}`);
    const list = Array.isArray(j) ? j : (j.results || j.data || j.products || j.items || []);
    if (page === 1) console.log("Jinxxy list fields:", Object.keys(j), "| item fields:", list[0] && Object.keys(list[0]));
    all.push(...list);
    const more = j.next || j.next_page || j.has_more || (j.page_count && page < j.page_count) || (j.total_pages && page < j.total_pages);
    if (!list.length || !more) break;
  }
  const out = [];
  for (const s of all) {
    let d = s;
    if (s.id) {
      try { const dj = await get(`/products/${encodeURIComponent(s.id)}`); d = { ...s, ...(dj.product || dj.data || dj) }; }
      catch (e) { console.log("detail failed for", s.id, e.message); }
      await sleep(550);
    }
    if (out.length === 0) console.log("Jinxxy sample product:", JSON.stringify(d).slice(0, 1500));
    const vis = String(pick(d, "visibility", "status") || "").toLowerCase();
    if (/private|hidden|draft|archiv|unlisted/.test(vis) || d.published === false) continue;
    const name = pick(d, "name", "title");
    if (!name) continue;
    let url = pick(d, "url", "url.href", "store_url", "product_url", "public_url");
    if (url && typeof url === "object") url = url.href || url.url || "";
    url = String(url || "").trim();
    // Jinxxy sends just the product slug (e.g. "WinterPufferDruffle")
    if (url && !/^https?:\/\//.test(url)) {
      if (/^[\w-]+$/.test(url)) url = `https://jinxxy.com/${JINXXY_STORE}/${url}`;
      else if (url.startsWith("/")) url = "https://jinxxy.com" + url;
      else if (/^(www\.)?jinxxy\.com\//.test(url)) url = "https://" + url;
      else url = "";
    }
    const slug = pick(d, "slug", "url_slug", "permalink");
    if (!url && slug) url = `https://jinxxy.com/${JINXXY_STORE}/${slug}`;
    const cur = pick(d, "currency_code", "currency") || "USD";
    const num = v => (v == null || v === "" || typeof v === "object" || typeof v === "boolean") ? NaN : Number(v);
    const versions = Array.isArray(d.versions) ? d.versions : [];
    // Show only the standard price: the version named "Standard", else the cheapest paid version, else base price
    const vp = versions.map(v => ({ n: String(v.name || ""), p: num(pick(v, "price", "base_price", "price.amount")) })).filter(v => !isNaN(v.p));
    const freeItem = /^\s*free\b/i.test(name) && vp.some(v => v.p === 0);
    const std = freeItem ? { p: 0 } : vp.find(v => /standard/i.test(v.n)) || vp.filter(v => v.p > 0).sort((x, y) => x.p - y.p)[0] || vp[0];
    const base = num(d.base_price ?? d.price);
    const cents = std ? std.p : base;
    const inCents = [cents, ...vp.map(v => v.p)].some(n => n >= 100 && Number.isInteger(n));
    const price = isNaN(cents) ? null : cents === 0 ? "Free" : money(inCents ? cents : cents * 100, cur);
    let img = pick(d, "cover_image.url", "cover.url", "thumbnail_url", "image_url", "images.0.url");
    if (typeof img !== "string") img = "";
    if (url) {
      const info = await pageInfo(url); await sleep(300);
      if (!img) img = info.image;
      if (info.reviews.length) JX_REVIEWS.set(url, info.reviews);
    }
    out.push({ id: d.id || s.id, name, url, price, image: img });
  }
  console.log(`Jinxxy products: ${out.length} | with link from API: ${out.filter(p => p.url).length} | with picture: ${out.filter(p => p.image).length}`);
  console.log(`Jinxxy product pages read: ${JX_PAGE_DIAG.pages} | reviews found on pages: ${JX_PAGE_DIAG.ldReviews + JX_PAGE_DIAG.appReviews}` +
    (JX_PAGE_DIAG.ldReviews + JX_PAGE_DIAG.appReviews ? ` (search-engine data: ${JX_PAGE_DIAG.ldReviews}, page data: ${JX_PAGE_DIAG.appReviews}${JX_PAGE_DIAG.sampleKeys ? ", fields: " + JX_PAGE_DIAG.sampleKeys.join(",") : ""})` :
      " (Jinxxy pages don't include reviews in their HTML, so they can't be read without Jinxxy adding them to their API)"));
  return out;
}

/* ---------- Gumroad ---------- */
// Standard price only. A $0 base with priced versions/tiers is NOT free: use the "Standard" option
// (or the cheapest paid one). Only products named "Free ..." show as Free.
function gumroadPrice(p) {
  const cur = String(p.currency || "usd").toUpperCase();
  const base = typeof p.price === "number" ? p.price : NaN;
  const opts = (p.variants || []).flatMap(v => v.options || []).map(o => ({ n: String(o.name || ""), d: Number(o.price_difference ?? o.price_difference_cents ?? 0) }));
  const named = /^\s*free\b/i.test(p.name || "");
  if (base > 0) {
    const std = opts.find(o => /standard/i.test(o.n));
    return money(base + (std ? std.d : 0), cur);
  }
  if (named) return "Free";
  const paid = opts.filter(o => o.d > 0);
  const std = paid.find(o => /standard/i.test(o.n)) || paid.sort((a, b) => a.d - b.d)[0];
  if (std) return money(std.d, cur);
  const sug = Number(p.suggested_price_cents ?? p.suggested_price ?? 0);
  if (sug > 0) return money(sug, cur);
  if (p.formatted_price && !/^\D*0(\.00)?\+?$/.test(p.formatted_price)) return p.formatted_price.replace(/\+$/, "");
  return "Name your price";
}

async function fetchGumroad() {
  if (!GUMROAD_TOKEN) { console.log("No GUMROAD_TOKEN, skipping Gumroad"); return null; }
  let next = "https://api.gumroad.com/v2/products", all = [];
  for (let n = 0; next && n < 20; n++) {
    const r = await fetch(next, { headers: { Authorization: `Bearer ${GUMROAD_TOKEN}` } });
    if (!r.ok) throw new Error(`Gumroad -> ${r.status} ${(await r.text()).slice(0, 300)}`);
    const j = await r.json();
    if (!j.success) throw new Error("Gumroad: " + (j.message || "request failed"));
    all.push(...(j.products || []));
    next = j.next_page_url ? new URL(j.next_page_url, "https://api.gumroad.com").href : null;
  }
  console.log("Gumroad products from API (incl. unpublished):", all.length);
  const z = all.find(p => p.price === 0 && !/^\s*free/i.test(p.name || ""));
  if (z) console.log("Gumroad $0 sample:", JSON.stringify({ name: z.name, price: z.price, formatted_price: z.formatted_price, customizable_price: z.customizable_price, suggested_price_cents: z.suggested_price_cents, variants: z.variants }).slice(0, 900));
  const j = { products: all };
  const out = (j.products || []).filter(p => p.published !== false && !p.deleted).map(p => {
    const perma = p.custom_permalink || slugOf(p.short_url);
    return {
      id: p.id,
      name: p.name,
      url: perma ? `https://${GUMROAD_STORE}.gumroad.com/l/${perma}` : p.short_url,
      price: gumroadPrice(p),
      image: p.thumbnail_url || p.preview_url || ""
    };
  });
  console.log("Gumroad products:", out.length);
  return out;
}

/* ---------- Discord WIP ---------- */
async function fetchDiscord() {
  if (!DISCORD_BOT_TOKEN || !DISCORD_CHANNEL_ID) { console.log("No Discord secrets, skipping WIP"); return null; }
  const H = { Authorization: `Bot ${DISCORD_BOT_TOKEN}` };
  const api = async path => {
    for (let t = 0; t < 3; t++) {
      const r = await fetch("https://discord.com/api/v10" + path, { headers: H });
      if (r.status === 429) { await sleep((Number(r.headers.get("retry-after")) || 2) * 1000); continue; }
      if (!r.ok) throw new Error(`Discord ${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
      return r.json();
    }
    throw new Error("Discord rate limited");
  };
  const ch = await api(`/channels/${DISCORD_CHANNEL_ID}`);
  const TYPES = { 0: "text", 5: "announcement", 11: "thread", 15: "forum", 16: "media" };
  console.log(`Discord channel: #${ch.name} (${TYPES[ch.type] || "type " + ch.type})`);

  // gather messages: normal channels directly; forum/media channels from their posts (threads)
  let msgs = [];
  if (ch.type === 15 || ch.type === 16) {
    const active = await api(`/guilds/${ch.guild_id}/threads/active`).catch(e => { console.log(e.message); return { threads: [] }; });
    const archived = await api(`/channels/${ch.id}/threads/archived/public?limit=50`).catch(e => { console.log(e.message); return { threads: [] }; });
    const threads = [...(active.threads || []).filter(t => t.parent_id === ch.id), ...(archived.threads || [])]
      .sort((a, b) => (b.id.length - a.id.length) || (b.id > a.id ? 1 : -1)).slice(0, 25);
    console.log(`Forum posts found: ${threads.length}`);
    for (const t of threads) {
      try { msgs.push(...await api(`/channels/${t.id}/messages?limit=20`)); } catch (e) { console.log("thread", t.id, e.message); }
      await sleep(300);
    }
  } else {
    msgs = await api(`/channels/${DISCORD_CHANNEL_ID}/messages?limit=100`);
  }
  msgs.sort((a, b) => (b.id.length - a.id.length) || (b.id > a.id ? 1 : -1)); // newest first

  const hasLink = t => /https?:\/\/|discord\.gg\/|www\./i.test(t || "");
  const isImg = a => /\.(png|jpe?g|webp|gif)$/i.test(a.filename || "") || (a.content_type || "").startsWith("image/");
  const stat = { messages: msgs.length, forwarded: msgs.filter(m => (m.message_snapshots || []).length).length, withAttachments: 0, byYou: 0, bots: 0, otherPeople: 0, hadLinks: 0, nonImage: 0, spoilers: 0 };
  const authors = {};
  if (!DISCORD_AUTHOR_ID) console.log("No DISCORD_AUTHOR_ID set: taking images from everyone in the channel");
  const imgs = [];
  // forwarded messages keep their images and text inside message_snapshots
  const attsOf = m => [...(m.attachments || []), ...(m.message_snapshots || []).flatMap(s => s.message?.attachments || [])];
  const textOf = m => [m.content, ...(m.message_snapshots || []).map(s => s.message?.content)].join(" ");
  const embedsOf = m => [...(m.embeds || []), ...(m.message_snapshots || []).flatMap(s => s.message?.embeds || [])];
  for (const m of msgs) {
    const atts = attsOf(m);
    if (atts.length) { stat.withAttachments++; authors[m.author?.id] = m.author?.username; }
    if (m.author?.bot) { stat.bots++; continue; }
    if (DISCORD_AUTHOR_ID && m.author?.id !== DISCORD_AUTHOR_ID) { stat.otherPeople++; continue; }
    stat.byYou++;
    if (hasLink(textOf(m)) || embedsOf(m).some(e => e.url && e.type !== "image")) { stat.hadLinks++; continue; }
    for (const a of atts) {
      if (!isImg(a)) { stat.nonImage++; continue; }
      if (a.spoiler || /^SPOILER_/i.test(a.filename || "")) { stat.spoilers++; continue; }
      const ext = (((a.filename || "").match(/\.(png|jpe?g|webp|gif)$/i) || [])[1] || "png").toLowerCase().replace("jpeg", "jpg");
      imgs.push({ id: a.id, url: a.url, ext, mid: m.id });
    }
  }
  console.log("Discord check:", JSON.stringify(stat));
  const ist = id => new Date(Number(BigInt(id) >> 22n) + 1420070400000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  console.log("Newest 8 messages the bot can see:");
  for (const m of msgs.slice(0, 8)) {
    const a = attsOf(m);
    console.log(`  ${ist(m.id)} | ${m.author?.username}${m.author?.bot ? " (bot)" : ""} | ${(m.message_snapshots || []).length ? "forwarded | " : ""}text: ${JSON.stringify((textOf(m) || "").trim().slice(0, 40))} | attachments: ${a.length ? a.map(x => `${x.filename} [${x.content_type || "no type"}]`).join(", ") : "none"}${(m.embeds || []).length ? ` | embeds: ${m.embeds.map(e => e.type).join(",")}` : ""}`);
  }
  console.log("People who posted attachments (id: name):", JSON.stringify(authors));
  if (msgs.length && !msgs.some(m => attsOf(m).length || m.content)) {
    console.log("HINT: messages arrive empty. Turn ON 'Message Content Intent' on the Bot page of the Discord Developer Portal.");
  }
  if (DISCORD_AUTHOR_ID && stat.withAttachments && !stat.byYou) {
    console.log(`HINT: none of the image posts are by DISCORD_AUTHOR_ID (${DISCORD_AUTHOR_ID}). Check it matches your id in the list above.`);
  }

  const keep = imgs.slice(0, WIP_COUNT);
  await fs.mkdir("wip", { recursive: true });
  const wanted = new Set(keep.map(i => `${i.id}.${i.ext}`));
  for (const i of keep) {
    const f = `wip/${i.id}.${i.ext}`;
    if (await fs.access(f).then(() => true, () => false)) continue;
    const r = await fetch(i.url);
    if (r.ok) { await fs.writeFile(f, Buffer.from(await r.arrayBuffer())); console.log("saved", f); }
  }
  if (keep.length) for (const f of await fs.readdir("wip")) if (f !== ".gitkeep" && !wanted.has(f)) await fs.unlink(`wip/${f}`);
  console.log("WIP images:", keep.length, keep.length ? `(newest from ${ist(keep[0].mid)})` : "");
  return keep.length ? keep.map(i => ({ src: `wip/${i.id}.${i.ext}`, date: new Date(Number(BigInt(i.mid) >> 22n) + 1420070400000).toISOString() })) : null;
}

/* ---------- reviews (Gumroad + Jinxxy) ---------- */
// Neither store documents a public reviews API clearly, so each source is tried once and skipped if unavailable.
async function fetchReviews(products, withGumroad = true) {
  const out = [];
  const pickR = r => ({
    rating: Number(r.rating ?? r.stars ?? r.score ?? 0) || null,
    text: String(r.message ?? r.review ?? r.text ?? r.content ?? r.body ?? "").trim(),
    name: String(r.rater?.name ?? r.user?.name ?? r.user?.username ?? r.author?.name ?? r.author?.username ?? r.name ?? "").trim(),
    date: String(r.created_at ?? r.createdAt ?? r.date ?? "").slice(0, 10),
    id: String(r.id ?? r.review_id ?? "")
  });
  const listOf = j => Array.isArray(j) ? j : (j.reviews || j.product_reviews || j.results || j.data || []);
  // Gumroad
  if (GUMROAD_TOKEN && withGumroad) {
    let ok = 0, tried = 0;
    for (const p of products.filter(p => p.ids?.gumroad)) {
      tried++;
      const r = await fetch(`https://api.gumroad.com/v2/products/${encodeURIComponent(p.ids.gumroad)}/reviews`, { headers: { Authorization: `Bearer ${GUMROAD_TOKEN}` } });
      if (!r.ok) { if (tried === 1) { console.log(`Gumroad reviews not available (${r.status}), skipping`); break; } continue; }
      const j = await r.json().catch(() => ({}));
      if (tried === 1) console.log("Gumroad reviews sample:", JSON.stringify(j).slice(0, 400));
      for (const x of listOf(j)) { const v = pickR(x); if (v.rating || v.text) out.push({ ...v, id: "g-" + (v.id || p.key + "-" + out.length), source: "gumroad", product: p.name, productKey: p.key, url: p.gumroad }); ok++; }
      await sleep(250);
    }
    console.log(`Gumroad reviews: ${ok}`);
  }
  // Jinxxy: from the product pages read earlier in this run
  let jn = 0;
  for (const p of products.filter(p => p.jinxxy && JX_REVIEWS.has(p.jinxxy))) {
    for (const x of JX_REVIEWS.get(p.jinxxy)) {
      const v = { rating: toRating(x), text: reviewText(x), name: reviewName(x), date: reviewDate(x), id: String(x.id ?? x.review_id ?? "") };
      if (!v.rating && !v.text) continue;
      out.push({ ...v, id: "j-" + (v.id || p.key + "-" + (v.name || "") + "-" + (v.date || jn)), source: "jinxxy", product: p.name, productKey: p.key, url: p.jinxxy }); jn++;
    }
  }
  console.log(`Jinxxy reviews: ${jn}`);
  return out.sort((a, b) => (b.date || "").localeCompare(a.date || "")).slice(0, 80);
}

/* ---------- merge ---------- */
function merge(jx, gr, old, overrides, seed) {
  const seedBy = new Map(seed.map(s => [norm(s.name), s]));
  const oldBy = new Map();
  for (const o of old) {
    if (o.jinxxy) oldBy.set("j:" + slugOf(o.jinxxy), o);
    if (o.gumroad) oldBy.set("g:" + slugOf(o.gumroad), o);
    oldBy.set("n:" + norm(o.name), o);
  }
  const grLeft = new Map(gr.map(g => [g, true]));
  const findGr = j => {
    const s = slugOf(j.url), n = norm(j.name);
    return gr.find(g => grLeft.get(g) && s && slugOf(g.url) === s) || gr.find(g => grLeft.get(g) && norm(g.name) === n);
  };
  const rows = [];
  for (const j of jx) {
    const g = findGr(j); if (g) grLeft.set(g, false);
    rows.push({ j, g });
  }
  for (const g of gr) if (grLeft.get(g)) rows.push({ j: null, g });

  return rows.map(({ j, g }) => {
    const src = j || g;
    const o = (j && oldBy.get("j:" + slugOf(j.url))) || (g && oldBy.get("g:" + slugOf(g.url))) || oldBy.get("n:" + norm(src.name)) || {};
    const name = cleanName(src.name);
    const today = new Date().toISOString().slice(0, 10);
    const ov = overrides[name] || overrides[slugOf(j?.url)] || overrides[slugOf(g?.url)] || {};
    const sd = seedBy.get(norm(src.name)) || {};
    const bases = o.bases?.length ? o.bases : sd.bases?.length ? sd.bases : parseBases(src.name);
    return {
      name,
      collection: ov.collection || o.collection || guessCollection(src.name),
      price: j?.price || g?.price || o.price || "",
      jinxxy: j ? (j.url || o.jinxxy || sd.jinxxy || "") : "",
      gumroad: g ? (g.url || o.gumroad || sd.gumroad || "") : "",
      image: g?.image || j?.image || o.image || "",
      bases: ov.bases || bases,
      key: slugOf(j?.url) || slugOf(g?.url) || norm(src.name).replace(/ /g, "-"),
      firstSeen: o.firstSeen || (o.name ? "earlier" : today),
      ids: { jinxxy: j?.id || null, gumroad: g?.id || null },
      ...(ov.hide ? { hide: true } : {})
    };
  });
}

/* ---------- run ---------- */
let failed = false;
const old = await readJSON("data/products.json", []);
const overrides = await readJSON("data/overrides.json", {});
const seed = await readJSON("data/seed.json", []);
try {
  const [jx, gr] = await Promise.all([fetchJinxxy(), fetchGumroad()]);
  if (jx || gr) {
    const merged = merge(jx || [], gr || [], old, overrides, seed);
    console.log(`Cards: ${merged.length} | with Jinxxy link: ${merged.filter(p => p.jinxxy).length} | with Gumroad link: ${merged.filter(p => p.gumroad).length} | with picture: ${merged.filter(p => p.image).length}`);
    if (!merged.length) console.log("Got 0 products, keeping the old list");
    else await writeIfChanged("data/products.json", merged);
    const hour = new Date().getUTCHours();
    const haveReviews = await fs.access("data/reviews.json").then(() => true, () => false);
    try {
      const gumroadNow = !haveReviews || hour % 6 === 0 || !!process.env.FORCE_REVIEWS;
      let rv = await fetchReviews(merged, gumroadNow);
      if (!gumroadNow) rv = [...rv, ...(await readJSON("data/reviews.json", [])).filter(r => r.source === "gumroad")];
      rv = [...new Map(rv.map(r => [r.id, r])).values()].sort((a, b) => (b.date || "").localeCompare(a.date || "")).slice(0, 80);
      if (rv.length || !haveReviews) await writeIfChanged("data/reviews.json", rv);
    } catch (e) { console.log("Reviews skipped:", e.message); }
  }
} catch (e) { failed = true; console.error("Store sync failed, keeping the old product list:\n", e.message); }
try {
  const wip = await fetchDiscord();
  if (wip) await writeIfChanged("data/wip.json", wip);
} catch (e) { failed = true; console.error("Discord sync failed, keeping old WIP images:\n", e.message); }
if (failed) process.exitCode = 1;
