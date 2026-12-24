const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const {
  IS_VERCEL,
  ensureFreshDraws,
  loadLogs,
  saveConfig,
  upsertManualDraw
} = require('./src/fetcher');
const {
  buildDashboardAnalytics,
  buildDrawHeadTail,
  getNumberDetail,
  formatDateVN,
  analyticsCache
} = require('./src/analytics');
const { AutoSyncScheduler } = require('./src/scheduler');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const sseClients = new Set();

function broadcastSSE(event, payload) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

const scheduler = new AutoSyncScheduler((syncResult) => {
  broadcastSSE('sync-complete', syncResult);
});

function sendJSON(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  // Vercel Node runtime may pre-parse req.body
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string' && req.body.length > 0) {
    try {
      return Promise.resolve(JSON.parse(req.body));
    } catch {
      return Promise.reject(new Error('JSON không hợp lệ'));
    }
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) {
        req.destroy();
        reject(new Error('Payload quá lớn'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('JSON không hợp lệ'));
      }
    });
    req.on('error', reject);
  });
}

async function handleRequest(req, res) {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // Vercel Cron Job endpoint (runs daily at 13:00 UTC = 20:00 Vietnam Time GMT+7)
    if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/cron') {
      if (process.env.CRON_SECRET) {
        const authHeader = req.headers.authorization;
        if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
          return sendJSON(res, 401, { ok: false, error: 'Unauthorized Cron Request' });
        }
      }
      const result = await scheduler.executeSync('vercel-cron-20h', false);
      return sendJSON(res, 200, { ok: true, cron: '20:00-GMT+7', result });
    }

    // Server-Sent Events endpoint (Local persistent SSE; on Serverless returns immediate handshake)
    if (req.method === 'GET' && pathname === '/api/events') {
      if (IS_VERCEL) {
        return sendJSON(res, 200, { ok: true, serverless: true });
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(`event: connected\ndata: {"ok":true}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // Main Dashboard & Prediction API
    if (req.method === 'GET' && pathname === '/api/dashboard') {
      const windowParam = Number(parsedUrl.searchParams.get('window')) || 100;
      const clampedWindow = Math.min(500, Math.max(20, windowParam));
      const draws = await ensureFreshDraws();
      const analytics = buildDashboardAnalytics(draws, clampedWindow);
      const schedulerStatus = await scheduler.getStatus();
      const logs = await loadLogs();

      return sendJSON(res, 200, {
        ok: true,
        serverless: IS_VERCEL,
        scheduler: schedulerStatus,
        logs: logs.slice(0, 15),
        data: analytics
      });
    }

    // Single Draw Lookup by Date (YYYY-MM-DD)
    if (req.method === 'GET' && pathname === '/api/draw') {
      const date = parsedUrl.searchParams.get('date');
      const draws = await ensureFreshDraws();
      const found = date ? draws.find((d) => d.date === date) : draws[draws.length - 1];
      if (!found) {
        return sendJSON(res, 404, { ok: false, error: 'Không tìm thấy kỳ quay cho ngày này.' });
      }
      return sendJSON(res, 200, {
        ok: true,
        draw: {
          ...found,
          dateFormatted: formatDateVN(found.date),
          headTail: buildDrawHeadTail(found)
        }
      });
    }

    // Single Number 00-99 Deep Dive API
    if (req.method === 'GET' && pathname.startsWith('/api/number/')) {
      const numStr = pathname.replace('/api/number/', '').trim();
      const windowParam = Number(parsedUrl.searchParams.get('window')) || 100;
      const draws = await ensureFreshDraws();
      const detail = getNumberDetail(draws, numStr, windowParam);
      if (!detail) {
        return sendJSON(res, 404, { ok: false, error: 'Số không hợp lệ (00-99).' });
      }
      return sendJSON(res, 200, { ok: true, detail });
    }

    // Scheduler Status API
    if (req.method === 'GET' && pathname === '/api/status') {
      const status = await scheduler.getStatus();
      return sendJSON(res, 200, { ok: true, serverless: IS_VERCEL, scheduler: status });
    }

    // Trigger Immediate Sync
    if (req.method === 'POST' && pathname === '/api/sync') {
      const body = await readJsonBody(req);
      const result = await scheduler.executeSync('manual-button', Boolean(body.forceBackfill));
      return sendJSON(res, 200, { ok: true, result });
    }

    // Update Auto-Sync Schedule Config
    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      const updated = await saveConfig(body);
      const status = await scheduler.getStatus();
      return sendJSON(res, 200, { ok: true, config: updated, scheduler: status });
    }

    // Manual Draw Entry / Override
    if (req.method === 'POST' && pathname === '/api/manual-draw') {
      const body = await readJsonBody(req);
      const saved = await upsertManualDraw(body);
      analyticsCache.clear();
      broadcastSSE('sync-complete', {
        trigger: 'manual-input',
        status: 'success',
        latestDate: saved.date
      });
      return sendJSON(res, 200, { ok: true, draw: saved });
    }

    // Static files serving from /public (for local mode or fallback)
    let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
    if (!safePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      fs.createReadStream(safePath).pipe(res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
    }
  } catch (err) {
    console.error('[Server Error]', err);
    sendJSON(res, 500, { ok: false, error: err.message || 'Lỗi máy chủ nội bộ' });
  }
}

// Only bind port & start background interval when executed directly (`node server.js`), NOT when imported by Vercel Serverless (`api/index.js`)
if (require.main === module) {
  if (process.argv.includes('--sync-only')) {
    scheduler
      .executeSync('cli-sync', false)
      .then((res) => {
        console.log('[CLI Sync Result]', JSON.stringify(res, null, 2));
        process.exit(0);
      })
      .catch((err) => {
        console.error('[CLI Sync Failed]', err);
        process.exit(1);
      });
  } else {
    const server = http.createServer(handleRequest);
    server.listen(PORT, async () => {
      console.log('==============================================================');
      console.log(`  XSMB Analytics & Probabilistic Predictor dang chay!`);
      console.log(`  Dia chi Web: http://localhost:${PORT}`);
      console.log('==============================================================');
      await scheduler.start();
    });
  }
}

module.exports = handleRequest;
