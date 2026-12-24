const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const IS_VERCEL = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

// Bundled seed directory (read-only on Vercel, read/write locally)
const SEED_DATA_DIR = path.join(__dirname, '..', 'data');
const SEED_DB_FILE = path.join(SEED_DATA_DIR, 'xsmb_draws.json');
const SEED_LOG_FILE = path.join(SEED_DATA_DIR, 'sync_logs.json');
const SEED_CONFIG_FILE = path.join(SEED_DATA_DIR, 'config.json');

// Writable runtime directory (/tmp on Vercel Serverless, ./data locally)
const RUNTIME_DATA_DIR = IS_VERCEL ? path.join(os.tmpdir(), 'xsmb-runtime-data') : SEED_DATA_DIR;
const DB_FILE = path.join(RUNTIME_DATA_DIR, 'xsmb_draws.json');
const LOG_FILE = path.join(RUNTIME_DATA_DIR, 'sync_logs.json');
const CONFIG_FILE = path.join(RUNTIME_DATA_DIR, 'config.json');

const GITHUB_JSON_URL = 'https://raw.githubusercontent.com/khiemdoan/vietnam-lottery-xsmb-analysis/refs/heads/main/data/xsmb.json';
const XSKT_RSS_URL = 'https://xskt.com.vn/rss-feed/mien-bac-xsmb.rss';
const KQXS_RSS_URL = 'https://kqxs.vn/rss-feed/mien-bac-xsmb.rss';

const MAX_STORED_DRAWS = 600;

// In-memory cache for fast warm serverless invocations
let memoryDrawsCache = null;
let lastServerlessSyncMs = 0;

async function ensureDataDir() {
  if (!fs.existsSync(RUNTIME_DATA_DIR)) {
    await fsp.mkdir(RUNTIME_DATA_DIR, { recursive: true });
  }
}

function getVNDateParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  const parts = {};
  for (const p of formatter.formatToParts(date)) {
    parts[p.type] = p.value;
  }
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    timeStr: `${hour}:${parts.minute}:${parts.second}`
  };
}

function padNum(val, len) {
  if (val === undefined || val === null) return ''.padStart(len, '0');
  const digits = String(val).replace(/\D/g, '');
  return digits.padStart(len, '0').slice(-len);
}

function extractLotoList(draw) {
  const allPrizes = [
    draw.special,
    draw.prize1,
    ...(draw.prize2 || []),
    ...(draw.prize3 || []),
    ...(draw.prize4 || []),
    ...(draw.prize5 || []),
    ...(draw.prize6 || []),
    ...(draw.prize7 || [])
  ];
  return allPrizes
    .filter((p) => typeof p === 'string' && p.length >= 2)
    .map((p) => p.slice(-2));
}

function normalizeDrawRecord(raw) {
  if (!raw || !raw.date || !raw.special) return null;
  const normalized = {
    date: raw.date,
    special: padNum(raw.special, 5),
    prize1: padNum(raw.prize1, 5),
    prize2: (raw.prize2 || []).map((x) => padNum(x, 5)),
    prize3: (raw.prize3 || []).map((x) => padNum(x, 5)),
    prize4: (raw.prize4 || []).map((x) => padNum(x, 4)),
    prize5: (raw.prize5 || []).map((x) => padNum(x, 4)),
    prize6: (raw.prize6 || []).map((x) => padNum(x, 3)),
    prize7: (raw.prize7 || []).map((x) => padNum(x, 2)),
    source: raw.source || 'auto'
  };

  const loto = extractLotoList(normalized);
  if (loto.length < 20) return null;
  normalized.loto = loto;
  normalized.de = normalized.special.slice(-2);
  return normalized;
}

async function fetchGithubHistorical(limit = 500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(GITHUB_JSON_URL, {
      signal: controller.signal,
      headers: { 'User-Agent': 'XSMB-Statistical-Predictor/1.0' }
    });
    if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
    const list = await res.json();
    if (!Array.isArray(list)) throw new Error('Invalid GitHub JSON array');

    const sliced = list.slice(-limit);
    const parsed = [];
    for (const item of sliced) {
      if (!item || !item.date) continue;
      const dateMatch = String(item.date).match(/^(\d{4}-\d{2}-\d{2})/);
      if (!dateMatch) continue;

      const rec = normalizeDrawRecord({
        date: dateMatch[1],
        special: item.special,
        prize1: item.prize1,
        prize2: [item.prize2_1, item.prize2_2],
        prize3: [
          item.prize3_1,
          item.prize3_2,
          item.prize3_3,
          item.prize3_4,
          item.prize3_5,
          item.prize3_6
        ],
        prize4: [item.prize4_1, item.prize4_2, item.prize4_3, item.prize4_4],
        prize5: [
          item.prize5_1,
          item.prize5_2,
          item.prize5_3,
          item.prize5_4,
          item.prize5_5,
          item.prize5_6
        ],
        prize6: [item.prize6_1, item.prize6_2, item.prize6_3],
        prize7: [item.prize7_1, item.prize7_2, item.prize7_3, item.prize7_4],
        source: 'github-archive'
      });
      if (rec) parsed.push(rec);
    }
    return parsed;
  } finally {
    clearTimeout(timeout);
  }
}

function parseRssXmlItems(xmlText, sourceName = 'xskt-rss') {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  const nowVN = getVNDateParts();

  while ((match = itemRegex.exec(xmlText)) !== null) {
    const block = match[1];
    const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
    const descMatch = block.match(/<description>([\s\S]*?)<\/description>/i);
    if (!descMatch) continue;

    let dateStr = null;
    if (linkMatch) {
      const lm = linkMatch[1].match(/ngay-(\d{1,2})-(\d{1,2})-(\d{4})/i);
      if (lm) {
        dateStr = `${lm[3]}-${lm[2].padStart(2, '0')}-${lm[1].padStart(2, '0')}`;
      }
    }
    if (!dateStr && titleMatch) {
      const tmFull = titleMatch[1].match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
      if (tmFull) {
        dateStr = `${tmFull[3]}-${tmFull[2].padStart(2, '0')}-${tmFull[1].padStart(2, '0')}`;
      } else {
        const tmShort = titleMatch[1].match(/(\d{1,2})[\/\-](\d{1,2})/);
        if (tmShort) {
          const d = Number(tmShort[1]);
          const m = Number(tmShort[2]);
          let y = nowVN.year;
          if (m > nowVN.month + 1) y -= 1;
          dateStr = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        }
      }
    }
    if (!dateStr) continue;

    const desc = descMatch[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/&nbsp;/gi, ' ');

    const extractTier = (pattern) => {
      const m = desc.match(pattern);
      if (!m) return [];
      return m[1].match(/\d+/g) || [];
    };

    const specialArr = extractTier(/(?:ĐB|DB|Đặc biệt)\s*:\s*([^\n<]+)/i);
    const p1Arr = extractTier(/(?:^|\n)\s*(?:G\.?1|Giải nhất|1)\s*:\s*([^\n<]+)/i);
    const p2Arr = extractTier(/(?:^|\n)\s*(?:G\.?2|Giải nhì|2)\s*:\s*([^\n<]+)/i);
    const p3Arr = extractTier(/(?:^|\n)\s*(?:G\.?3|Giải ba|3)\s*:\s*([^\n<]+)/i);
    const p4Arr = extractTier(/(?:^|\n)\s*(?:G\.?4|Giải tư|4)\s*:\s*([^\n<]+)/i);
    const p5Arr = extractTier(/(?:^|\n)\s*(?:G\.?5|Giải năm|5)\s*:\s*([^\n<]+)/i);
    const p6Arr = extractTier(/(?:^|\n)\s*(?:G\.?6|Giải sáu|6)\s*:\s*([^\n<]+)/i);
    const p7Arr = extractTier(/(?:^|\n)\s*(?:G\.?7|Giải bảy|7)\s*:\s*([^\n<]+)/i);

    if (
      specialArr.length >= 1 &&
      p1Arr.length >= 1 &&
      p2Arr.length >= 2 &&
      p3Arr.length >= 6 &&
      p4Arr.length >= 4 &&
      p5Arr.length >= 6 &&
      p6Arr.length >= 3 &&
      p7Arr.length >= 4
    ) {
      const rec = normalizeDrawRecord({
        date: dateStr,
        special: specialArr[0],
        prize1: p1Arr[0],
        prize2: p2Arr.slice(0, 2),
        prize3: p3Arr.slice(0, 6),
        prize4: p4Arr.slice(0, 4),
        prize5: p5Arr.slice(0, 6),
        prize6: p6Arr.slice(0, 3),
        prize7: p7Arr.slice(0, 4),
        source: sourceName
      });
      if (rec) items.push(rec);
    }
  }
  return items;
}

async function fetchRssFeed(url, sourceName) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) XSMB-Predictor/1.0',
        Accept: 'application/rss+xml, application/xml, text/xml, */*'
      }
    });
    if (!res.ok) throw new Error(`${sourceName} HTTP ${res.status}`);
    const xml = await res.text();
    return parseRssXmlItems(xml, sourceName);
  } finally {
    clearTimeout(timeout);
  }
}

async function loadDraws() {
  if (IS_VERCEL && memoryDrawsCache && memoryDrawsCache.length > 0) {
    return memoryDrawsCache;
  }
  await ensureDataDir();
  // Prefer runtime DB file (/tmp on Vercel or ./data locally), fallback to bundled seed ./data/xsmb_draws.json
  const targetFile = fs.existsSync(DB_FILE)
    ? DB_FILE
    : fs.existsSync(SEED_DB_FILE)
    ? SEED_DB_FILE
    : null;

  if (!targetFile) return [];
  try {
    const raw = await fsp.readFile(targetFile, 'utf8');
    const arr = JSON.parse(raw);
    const valid = Array.isArray(arr) ? arr : [];
    if (IS_VERCEL) memoryDrawsCache = valid;
    return valid;
  } catch {
    return [];
  }
}

async function saveDraws(draws) {
  await ensureDataDir();
  const sorted = [...draws].sort((a, b) => a.date.localeCompare(b.date));
  const trimmed = sorted.slice(-MAX_STORED_DRAWS);
  memoryDrawsCache = trimmed;
  try {
    await fsp.writeFile(DB_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Storage] Could not write DB file:', err.message);
  }
  return trimmed;
}

async function loadLogs() {
  await ensureDataDir();
  const targetFile = fs.existsSync(LOG_FILE)
    ? LOG_FILE
    : fs.existsSync(SEED_LOG_FILE)
    ? SEED_LOG_FILE
    : null;
  if (!targetFile) return [];
  try {
    const raw = await fsp.readFile(targetFile, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function appendSyncLog(entry) {
  const logs = await loadLogs();
  const nowParts = getVNDateParts();
  logs.unshift({
    timestamp: new Date().toISOString(),
    vnTime: `${nowParts.dateStr} ${nowParts.timeStr}`,
    ...entry
  });
  const trimmed = logs.slice(0, 60);
  try {
    await ensureDataDir();
    await fsp.writeFile(LOG_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  } catch {
    // ignore read-only errors
  }
  return trimmed[0];
}

async function loadConfig() {
  await ensureDataDir();
  const defaults = {
    autoSyncEnabled: true,
    syncHour: 20,
    syncMinute: 0,
    timezone: 'Asia/Ho_Chi_Minh',
    defaultWindow: 100
  };
  const targetFile = fs.existsSync(CONFIG_FILE)
    ? CONFIG_FILE
    : fs.existsSync(SEED_CONFIG_FILE)
    ? SEED_CONFIG_FILE
    : null;
  if (!targetFile) {
    try {
      await fsp.writeFile(CONFIG_FILE, JSON.stringify(defaults, null, 2), 'utf8');
    } catch {}
    return defaults;
  }
  try {
    const raw = await fsp.readFile(targetFile, 'utf8');
    return { ...defaults, ...JSON.parse(raw) };
  } catch {
    return defaults;
  }
}

async function saveConfig(partial) {
  const current = await loadConfig();
  const updated = {
    ...current,
    ...(typeof partial.autoSyncEnabled === 'boolean'
      ? { autoSyncEnabled: partial.autoSyncEnabled }
      : {}),
    ...(Number.isInteger(partial.syncHour) && partial.syncHour >= 0 && partial.syncHour <= 23
      ? { syncHour: partial.syncHour }
      : {}),
    ...(Number.isInteger(partial.syncMinute) && partial.syncMinute >= 0 && partial.syncMinute <= 59
      ? { syncMinute: partial.syncMinute }
      : {}),
    ...(Number.isInteger(partial.defaultWindow) && partial.defaultWindow >= 10
      ? { defaultWindow: partial.defaultWindow }
      : {})
  };
  await ensureDataDir();
  await fsp.writeFile(CONFIG_FILE, JSON.stringify(updated, null, 2), 'utf8');
  return updated;
}

async function syncLotteryData({ trigger = 'manual', forceBackfill = false } = {}) {
  const existing = await loadDraws();
  const map = new Map();
  for (const d of existing) {
    map.set(d.date, d);
  }

  const sourcesUsed = [];
  const errors = [];
  let addedCount = 0;
  let updatedCount = 0;

  const nowVN = getVNDateParts();
  const latestExistingDate = existing.length > 0 ? existing[existing.length - 1].date : null;
  // Backfill from GitHub if DB has < 180 draws OR gap since seed > 7 days
  const daysGap = latestExistingDate
    ? Math.floor((Date.parse(nowVN.dateStr) - Date.parse(latestExistingDate)) / 86400000)
    : 999;

  if (existing.length < 180 || daysGap > 7 || forceBackfill) {
    try {
      const ghDraws = await fetchGithubHistorical(500);
      if (ghDraws.length > 0) {
        sourcesUsed.push(`GitHub Archive (${ghDraws.length} kỳ)`);
        for (const rec of ghDraws) {
          if (!map.has(rec.date)) {
            map.set(rec.date, rec);
            addedCount++;
          }
        }
      }
    } catch (err) {
      errors.push(`GitHub Archive: ${err.message}`);
    }
  }

  // Live daily RSS feed (xskt.com.vn)
  let rssFetched = false;
  try {
    const rssDraws = await fetchRssFeed(XSKT_RSS_URL, 'xskt.com.vn');
    if (rssDraws.length > 0) {
      rssFetched = true;
      sourcesUsed.push(`XSKT RSS (${rssDraws.length} kỳ mới nhất)`);
      for (const rec of rssDraws) {
        if (!map.has(rec.date)) {
          map.set(rec.date, rec);
          addedCount++;
        } else {
          const old = map.get(rec.date);
          if (old.special !== rec.special && old.source !== 'manual') {
            map.set(rec.date, rec);
            updatedCount++;
          }
        }
      }
    }
  } catch (err) {
    errors.push(`XSKT RSS: ${err.message}`);
  }

  if (!rssFetched) {
    try {
      const fallbackDraws = await fetchRssFeed(KQXS_RSS_URL, 'kqxs.vn');
      if (fallbackDraws.length > 0) {
        sourcesUsed.push(`KQXS RSS (${fallbackDraws.length} kỳ)`);
        for (const rec of fallbackDraws) {
          if (!map.has(rec.date)) {
            map.set(rec.date, rec);
            addedCount++;
          }
        }
      }
    } catch (err) {
      errors.push(`KQXS RSS: ${err.message}`);
    }
  }

  lastServerlessSyncMs = Date.now();
  const finalDraws = await saveDraws(Array.from(map.values()));
  const latestDate = finalDraws.length > 0 ? finalDraws[finalDraws.length - 1].date : null;
  const status = sourcesUsed.length > 0 ? 'success' : 'error';

  const logEntry = await appendSyncLog({
    trigger,
    status,
    addedCount,
    updatedCount,
    totalDraws: finalDraws.length,
    latestDate,
    sourcesUsed,
    errors
  });

  return {
    ok: status === 'success' || finalDraws.length > 0,
    status,
    addedCount,
    updatedCount,
    totalDraws: finalDraws.length,
    latestDate,
    sourcesUsed,
    errors,
    logEntry
  };
}

/**
 * On Serverless (Vercel), ensure live data is automatically refreshed when stale
 * (e.g. cold start on a new day or after 18:38 / 20:00 draw time) without needing external DB!
 */
async function ensureFreshDraws() {
  const draws = await loadDraws();
  if (!IS_VERCEL && draws.length > 0) {
    return draws;
  }

  const nowVN = getVNDateParts();
  const latestDate = draws.length > 0 ? draws[draws.length - 1].date : null;
  const afterEveningDraw = nowVN.hour > 18 || (nowVN.hour === 18 && nowVN.minute >= 38);
  const missingToday = !latestDate || (latestDate < nowVN.dateStr && afterEveningDraw);
  const missingYesterday =
    !latestDate || Date.parse(nowVN.dateStr) - Date.parse(latestDate) >= 86400000;

  const cooldownMs = missingToday ? 3 * 60 * 1000 : 30 * 60 * 1000;
  const shouldAutoSync =
    draws.length < 180 ||
    ((missingToday || missingYesterday) && Date.now() - lastServerlessSyncMs > cooldownMs);

  if (shouldAutoSync) {
    try {
      await syncLotteryData({ trigger: IS_VERCEL ? 'serverless-auto' : 'auto-init' });
      return await loadDraws();
    } catch {
      return draws;
    }
  }

  return draws;
}

async function upsertManualDraw(payload) {
  const rec = normalizeDrawRecord({
    ...payload,
    source: 'manual'
  });
  if (!rec) {
    throw new Error('Dữ liệu giải thưởng không hợp lệ. Vui lòng kiểm tra đủ 27 giải từ ĐB đến Giải 7.');
  }
  const existing = await loadDraws();
  const map = new Map(existing.map((d) => [d.date, d]));
  const isNew = !map.has(rec.date);
  map.set(rec.date, rec);
  const saved = await saveDraws(Array.from(map.values()));

  await appendSyncLog({
    trigger: 'manual-input',
    status: 'success',
    addedCount: isNew ? 1 : 0,
    updatedCount: isNew ? 0 : 1,
    totalDraws: saved.length,
    latestDate: saved[saved.length - 1]?.date || rec.date,
    sourcesUsed: ['Nhập thủ công'],
    errors: []
  });

  return rec;
}

module.exports = {
  IS_VERCEL,
  getVNDateParts,
  loadDraws,
  ensureFreshDraws,
  saveDraws,
  loadLogs,
  loadConfig,
  saveConfig,
  syncLotteryData,
  upsertManualDraw,
  normalizeDrawRecord
};
