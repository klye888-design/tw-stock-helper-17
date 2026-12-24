import fs from "node:fs";
import path from "node:path";

const OUT_FILE = path.resolve("market-data.json");

async function fetchJsonWithTimeout(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; tw-stock-helper-17/1.0)" },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function toPosNum(v) {
  if (v === null || v === undefined || v === "" || v === "--" || v === "-") return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toNum(v) {
  if (v === null || v === undefined || v === "" || v === "--" || v === "-") return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

async function main() {
  let prev = { updatedAt: "", stocks: [] };
  if (fs.existsSync(OUT_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(OUT_FILE, "utf8"));
      if (parsed && Array.isArray(parsed.stocks)) prev = parsed;
    } catch (err) {
      console.warn("Could not parse existing market-data.json:", err.message);
    }
  }

  const priceMap = new Map();
  const valMap = new Map();

  // 1. TWSE STOCK_DAY_ALL
  try {
    const rows = await fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL");
    if (Array.isArray(rows)) {
      for (const r of rows) {
        const code = String(r.Code || "").trim();
        const close = toPosNum(r.ClosingPrice);
        if (code && close) priceMap.set(code, { close, change: toNum(r.Change) });
      }
      console.log(`TWSE STOCK_DAY_ALL loaded: ${priceMap.size} rows`);
    }
  } catch (err) {
    console.warn("TWSE STOCK_DAY_ALL skipped:", err.message);
  }

  // 2. TWSE BWIBBU_ALL (PE / Yield / PB)
  try {
    const rows = await fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL");
    if (Array.isArray(rows)) {
      for (const r of rows) {
        const code = String(r.Code || "").trim();
        if (code) {
          valMap.set(code, {
            pe: toPosNum(r.PEratio),
            pb: toPosNum(r.PBratio),
            yieldPct: toNum(r.DividendYield)
          });
        }
      }
      console.log(`TWSE BWIBBU_ALL loaded: ${valMap.size} rows`);
    }
  } catch (err) {
    console.warn("TWSE BWIBBU_ALL skipped:", err.message);
  }

  // 3. TPEx daily close (fallback safe)
  try {
    const rows = await fetchJsonWithTimeout("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes");
    if (Array.isArray(rows)) {
      let added = 0;
      for (const r of rows) {
        const code = String(r.SecuritiesCompanyCode || "").trim();
        const close = toPosNum(r.Close);
        if (code && close && !priceMap.has(code)) {
          priceMap.set(code, { close, change: toNum(r.Change) });
          added++;
        }
      }
      console.log(`TPEx loaded: ${added} rows`);
    }
  } catch (err) {
    console.warn("TPEx skipped:", err.message);
  }

  if (prev.stocks.length === 0) {
    console.warn("No existing stocks in market-data.json; keeping file unchanged.");
    return;
  }

  let updatedCount = 0;
  const nextStocks = prev.stocks.map((s) => {
    const p = priceMap.get(s.code);
    const v = valMap.get(s.code);
    if (!p && !v) return s;

    const next = { ...s };
    if (p && p.close > 0) {
      next.close = p.close;
      if (p.change !== null && p.close - p.change > 0) {
        next.changePct = Number(((p.change / (p.close - p.change)) * 100).toFixed(2));
      }
      // 保留合理 20MA 參考：若缺歷史序列則維持既有 ma20 不歸零
      updatedCount++;
    }
    if (v) {
      if (v.pe !== null) next.pe = v.pe;
      if (v.pb !== null) next.pb = v.pb;
      if (v.yieldPct !== null && v.yieldPct >= 0) next.yieldPct = v.yieldPct;
    }
    next.source = "GitHub Actions (TWSE/TPEx)";
    return next;
  });

  if (updatedCount === 0 && priceMap.size === 0) {
    console.warn("No live updates fetched; preserving previous market-data.json.");
    return;
  }

  const nowDateIso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());

  const prevDateMatch = String(prev.updatedAt || "").match(/\d{4}-\d{2}-\d{2}/);
  const prevDateIso = prevDateMatch ? prevDateMatch[0] : "";
  if (prevDateIso && nowDateIso < prevDateIso) {
    console.warn(`RT-03 guard: refusing to regress date from ${prevDateIso} to ${nowDateIso}.`);
    return;
  }

  const nowTst = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date()) + " (TST)";

  const output = {
    updatedAt: nowTst,
    source: "GitHub Actions (TWSE/TPEx OpenAPI)",
    count: nextStocks.length,
    stocks: nextStocks
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(output, null, 2) + "\n", "utf8");
  console.log(`Wrote ${OUT_FILE}: updated ${updatedCount} / ${nextStocks.length} stocks.`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
