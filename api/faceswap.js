/*
Scrape by xs0ciety505/xs0cietyHUB
t.me/xs0cietyHUB
wa.me/9779845668812
*/

export const config = { runtime: 'nodejs', memory: 512, maxDuration: 60 };

// ============================================================
//  CONSTANTS
// ============================================================
const BASE = 'https://api.remaker.ai';
const PRODUCT_CODE = '067003';
const SOURCE = 'ai_face_vary';
const MODEL_VERSION = '2';

const DEFAULT_SERIAL = process.env.REMAKER_PRODUCT_SERIAL || '4bc2eee53fbfd3e2439a83cbe82560e3';
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================
//  SERIAL MANAGER (auto-scrape + cache)
// ============================================================
let serialState = { serial: null, expiresAt: 0, inflight: null };

async function scrapeSerial() {
  try {
    const r = await fetch('https://remaker.ai/id/face-swap-free/', {
      headers: { 'user-agent': UA, 'accept': 'text/html' },
    });
    if (!r.ok) return null;
    const html = await r.text();

    // Cari 32-hex serial yang bukan default
    const matches = [...html.matchAll(/["']([a-f0-9]{32})["']/g)].map((m) => m[1]);
    for (const m of matches) {
      if (m !== DEFAULT_SERIAL) return m;
    }
  } catch (_) {}
  return null;
}

async function ensureSerial(force = false) {
  if (!force && serialState.serial && Date.now() < serialState.expiresAt) {
    return serialState.serial;
  }
  if (serialState.inflight) return serialState.inflight;

  serialState.inflight = (async () => {
    try {
      const scraped = await scrapeSerial();
      if (scraped) {
        serialState.serial = scraped;
        serialState.expiresAt = Date.now() + 25 * 60 * 1000;
        console.log(`[serial] scraped: ${scraped.slice(0, 12)}...`);
        return scraped;
      }
    } catch (e) {
      console.error('[serial] scrape fail:', e.message);
    }
    // Fallback ke default/env
    serialState.serial = DEFAULT_SERIAL;
    serialState.expiresAt = Date.now() + 5 * 60 * 1000;
    return DEFAULT_SERIAL;
  })();

  try { return await serialState.inflight; }
  finally { serialState.inflight = null; }
}

function invalidateSerial() {
  serialState.serial = null;
  serialState.expiresAt = 0;
}

// ============================================================
//  HEADERS
// ============================================================
function baseHeaders(extra = {}) {
  return {
    'accept': '*/*',
    'accept-language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
    'user-agent': UA,
    'sec-ch-ua': '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
    'sec-ch-ua-mobile': '?1',
    'sec-ch-ua-platform': '"Android"',
    'origin': 'https://remaker.ai',
    'referer': 'https://remaker.ai/',
    'product-code': PRODUCT_CODE,
    'authorization': '',
    ...extra,
  };
}

// ============================================================
//  CREATE JOB
// ============================================================
async function createJob(imageBuf, faceBuf) {
  const serial = await ensureSerial();
  const form = new FormData();

  form.append('target_image', new Blob([imageBuf], { type: 'image/jpeg' }), 'target.jpg');
  form.append('swap_image', new Blob([faceBuf], { type: 'image/jpeg' }), 'source.jpg');
  form.append('version', MODEL_VERSION);

  const r = await fetch(`${BASE}/api/pai/v3/ai-facevary/appapi/create-job`, {
    method: 'POST',
    headers: baseHeaders({
      'source': SOURCE,
      'product-serial': serial,
    }),
    body: form,
  });

  const data = await r.json().catch(() => ({}));

  if (r.status === 403 || r.status === 401) {
    invalidateSerial();
    throw Object.assign(
      new Error(`Serial invalid (HTTP ${r.status})`),
      { retryable: true, serialError: true }
    );
  }
  if (r.status === 503 || r.status === 429) {
    throw Object.assign(
      new Error(`Transient HTTP ${r.status}`),
      { retryable: true }
    );
  }
  if (data.code !== 100000 || !data.result?.job_id) {
    throw new Error(`create-job gagal: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data.result.job_id;
}

// ============================================================
//  WAIT FOR RESULT (polling)
// ============================================================
async function waitForResult(jobId, maxWaitMs = 50000) {
  const start = Date.now();
  let attempt = 0;
  let transientFails = 0;

  while (Date.now() - start < maxWaitMs) {
    await sleep(2500);
    attempt++;

    try {
      const r = await fetch(`${BASE}/api/pai/v3/ai-facevary/appapi/get-job/${jobId}`, {
        headers: baseHeaders({ 'source': SOURCE }),
      });

      if (r.status === 503 || r.status === 429) {
        transientFails++;
        if (transientFails <= 3) {
          await sleep(2000 * transientFails);
          continue;
        }
        throw new Error(`get-job HTTP ${r.status}`);
      }
      if (!r.ok) throw new Error(`get-job HTTP ${r.status}`);

      const data = await r.json().catch(() => ({}));
      const urls = data.result?.output_image_url;
      if (urls?.length) return urls[0];

      // Pending codes (masih proses)
      if (
        data.code === 100002 ||
        data.code === 300006 ||
        data.code === 100000 ||
        data.code === 200007
      ) {
        continue;
      }

      const msg = data.message?.en || data.message || '';
      if (/failed|not found|no face|no human|invalid/i.test(msg)) {
        throw new Error(`Job gagal: ${msg}`);
      }
      throw new Error(`Job error (code ${data.code}): ${msg}`);
    } catch (e) {
      if (e.message.startsWith('Job') || e.message.startsWith('get-job')) throw e;
      // network error → retry sampai timeout
    }
  }
  throw new Error(`Timeout ${maxWaitMs}ms`);
}

// ============================================================
//  SERIALIZE QUEUE
// ============================================================
let queueChain = Promise.resolve();
function runExclusive(fn) {
  const next = queueChain.then(fn, fn);
  queueChain = next.catch(() => {});
  return next;
}

// ============================================================
//  HELPERS: buffer + proxy
// ============================================================
async function toBuffer(data) {
  if (typeof data !== 'string') throw new Error('Data tidak valid');
  if (data.startsWith('http')) {
    const r = await fetch(data);
    if (!r.ok) throw new Error(`Fetch HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }
  return Buffer.from(data.replace(/^data:image\/\w+;base64,/, ''), 'base64');
}

async function proxyImage(url, res) {
  // Validasi host (hanya CDN Remaker + CapCut-related yg diizinkan)
  const allowed = [
    'cdn.rmimgs.com',
    'rmimgs.com',
    'remaker.ai',
  ];
  let host;
  try { host = new URL(url).hostname.toLowerCase(); }
  catch { return res.status(400).send('URL invalid'); }

  if (!allowed.some((d) => host === d || host.endsWith('.' + d))) {
    return res.status(400).send(`Host tidak diizinkan: ${host}`);
  }

  try {
    const r = await fetch(url, {
      headers: {
        'user-agent': UA,
        'referer': 'https://remaker.ai/',
        'origin': 'https://remaker.ai',
      },
    });
    if (!r.ok) return res.status(r.status).send('Upstream gagal');
    res.setHeader('content-type', r.headers.get('content-type') || 'image/png');
    res.setHeader('cache-control', 'public, max-age=86400, immutable');
    return res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    return res.status(500).send(e.message);
  }
}

// ============================================================
//  HANDLER
// ============================================================
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') return res.status(204).end();

  // ============================================================
  //  GET — health check + proxy mode
  // ============================================================
  if (req.method === 'GET') {
    const urlParam =
      req.query?.url ||
      new URL(req.url, 'http://x').searchParams.get('url');

    if (urlParam) {
      return proxyImage(String(urlParam), res);
    }

    return res.status(200).json({
      ok: true,
      service: 'faceswap',
      serial: serialState.serial
        ? serialState.serial.slice(0, 12) + '...'
        : null,
      serialExpiresAt: serialState.expiresAt
        ? new Date(serialState.expiresAt).toISOString()
        : null,
      time: new Date().toISOString(),
    });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  // ============================================================
  //  POST — face swap
  // ============================================================
  const {
    imageBase64, faceBase64,
    image_url, face_url,
    target_url, source_url,
  } = req.body || {};

  const targetData = imageBase64 || image_url || target_url;
  const sourceData = faceBase64 || face_url || source_url;

  if (!targetData || !sourceData) {
    return res.status(400).json({
      ok: false,
      error: 'Butuh target (imageBase64/image_url) + source (faceBase64/face_url)',
    });
  }

  const START = Date.now();

  try {
    const [targetBuf, sourceBuf] = await Promise.all([
      toBuffer(targetData),
      toBuffer(sourceData),
    ]);

    if (targetBuf.length > 15_000_000 || sourceBuf.length > 15_000_000) {
      return res.status(400).json({ ok: false, error: 'Gambar max 15 MB' });
    }

    const result = await runExclusive(async () => {
      // Create job with retry
      let jobId;
      let lastErr;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          jobId = await createJob(targetBuf, sourceBuf);
          break;
        } catch (e) {
          lastErr = e;
          if (e.retryable && attempt < 3) {
            if (e.serialError) {
              console.log(`[retry ${attempt}] serial error, refetching`);
            } else {
              console.log(`[retry ${attempt}] transient error`);
            }
            await sleep(1500 * attempt);
            continue;
          }
          throw e;
        }
      }
      if (!jobId) throw lastErr || new Error('create-job gagal');

      // Wait result
      const resultUrl = await waitForResult(jobId);
      return { jobId, resultUrl };
    });

    // Build proxy URL
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const proxyUrl = `${proto}://${host}/api/faceswap?url=${encodeURIComponent(result.resultUrl)}`;

    return res.status(200).json({
      ok: true,
      jobId: result.jobId,
      resultUrl: proxyUrl,
      rawUrl: result.resultUrl,
      elapsedMs: Date.now() - START,
    });
  } catch (e) {
    console.error('[faceswap]', e.message);
    return res.status(500).json({
      ok: false,
      error: e.message,
      elapsedMs: Date.now() - START,
    });
  }
      }
