// Daily price tracker for Card Binder. Runs in GitHub Actions (Node 18+).
// Saves one file per set: history/<lang>/<setId>.json
//   {"v":1,"cards":{"<cardId>":[[dayNumber,eurTrend,usdMarket],...]}}
// A point is added only when the price changed (or on the card's first day).
import fs from "node:fs/promises";
import path from "node:path";

const BASE = process.env.TCGDEX_BASE || "https://api.tcgdex.net/v2";
const LANGS = (process.env.LANGS || "en").split(",").map(s => s.trim()).filter(Boolean);
const OUT = process.env.OUT_DIR || "history";
const CONC = +(process.env.CONC || 8);
const ONLY = (process.env.ONLY_SETS || "").split(",").map(s => s.trim()).filter(Boolean);
const day = Math.floor(Date.now() / 864e5);

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 20000);
      const r = await fetch(url, { signal: ctl.signal, headers: { "user-agent": "card-binder-tracker" } });
      clearTimeout(t);
      if (r.status === 404) return null;
      if (r.ok) return await r.json();
    } catch (e) { /* retry */ }
    await sleep(800 * (i + 1));
  }
  return undefined; // failed
}
const rnd = v => (typeof v === "number" && isFinite(v) && v > 0) ? Math.round(v * 100) / 100 : null;

function prices(d) {
  const cm = d.pricing && d.pricing.cardmarket, tp = d.pricing && d.pricing.tcgplayer;
  const vr = d.variants || {}, holoOnly = !!(vr.holo && !vr.normal);
  let eur = null;
  if (cm) {
    const useHolo = (holoOnly && cm["trend-holo"] != null) || (cm.trend == null && cm["trend-holo"] != null);
    eur = rnd(useHolo ? cm["trend-holo"] : cm.trend);
    if (eur == null) eur = rnd(useHolo ? cm["avg-holo"] : cm.avg);
  }
  let usd = null;
  if (tp) {
    const v = tp.normal || tp.holofoil || tp.holo || tp["reverse-holofoil"] || tp.reverse ||
      Object.values(tp).find(x => x && typeof x === "object" && x.marketPrice != null);
    if (v) usd = rnd(v.marketPrice);
  }
  return [eur, usd];
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  }));
}

async function readJSON(f) { try { return JSON.parse(await fs.readFile(f, "utf8")); } catch (e) { return null; } }

let okCards = 0, failCards = 0, changed = 0, files = 0;

for (const lang of LANGS) {
  const sets = await get(`${BASE}/${lang}/sets`);
  if (!sets) { console.log(`[${lang}] could not load sets`); continue; }
  console.log(`[${lang}] ${sets.length} sets`);
  for (const s of sets) {
    if (ONLY.length && !ONLY.includes(s.id)) continue;
    const sd = await get(`${BASE}/${lang}/sets/${encodeURIComponent(s.id)}`);
    if (!sd || !sd.cards) { console.log(`  ${s.id}: skipped (no data)`); continue; }
    const file = path.join(OUT, lang, s.id + ".json");
    const data = (await readJSON(file)) || { v: 1, cards: {} };
    let setChanged = false;
    await pool(sd.cards, CONC, async b => {
      const d = await get(`${BASE}/${lang}/cards/${encodeURIComponent(b.id)}`);
      if (!d) { failCards++; return; }
      okCards++;
      const [eur, usd] = prices(d);
      if (eur == null && usd == null) return;
      const arr = data.cards[b.id] || (data.cards[b.id] = []);
      const last = arr[arr.length - 1];
      if (last && last[1] === eur && last[2] === usd) return;
      if (last && last[0] === day) arr[arr.length - 1] = [day, eur, usd]; else arr.push([day, eur, usd]);
      setChanged = true; changed++;
    });
    if (setChanged) {
      const sorted = {}; Object.keys(data.cards).sort().forEach(k => sorted[k] = data.cards[k]);
      data.cards = sorted;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(data));
      files++;
    }
    console.log(`  ${s.id}: ${sd.cards.length} cards${setChanged ? " (saved)" : ""}`);
  }
}
console.log(`Done. cards read: ${okCards}, failed: ${failCards}, price points added: ${changed}, files written: ${files}`);
if (okCards === 0) { console.error("Nothing was read; failing the run."); process.exit(1); }
