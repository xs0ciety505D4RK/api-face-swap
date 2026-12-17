/*
Scrape by xs0ciety505/xs0cietyHUB
t.me/xs0cietyHUB
wa.me/9779845668812
*/

export const config = { runtime: 'nodejs', maxDuration: 60 };

const BASE = 'https://api.remaker.ai';
const PRODUCT_CODE = '067003';
const SOURCE = 'ai_face_vary';
const MODEL_VERSION = '2';

const DEFAULT_SERIAL = process.env.REMAKER_PRODUCT_SERIAL || '4bc2eee53fbfd3e2439a83cbe82560e3';
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================
//  SERIAL MANAGER
// ============================================================
let serialState = { serial: null, expiresAt: 0, inflight: null };

async function scrapeSerial() {
  try {
    const r = await fetch('https://remaker.ai/id/face-swap-free/', {
      headers: { 'user-agent': UA, 'accept': 'text/html' },
    });
    if (!r.ok) return null;
    const html = await r.text();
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
    throw Object.assign(new Error(`Serial invalid (HTTP ${r.status})`), { retryable: true, serialError: true });
  }
  if (r.status === 503 || r.status === 429) {
    throw Object.assign(new Error(`Transient HTTP ${r.status}`), { retryable: true });
  }
  if (data.code !== 100000 || !data.result?.job_id) {
    throw new Error(`create-job gagal: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data.result.job_id;
}

// ============================================================
//  WAIT FOR RESULT
// ============================================================
async function waitForResult(jobId, maxWaitMs = 50000) {
  const start = Date.now();
  let transientFails = 0;

  while (Date.now() - start < maxWaitMs) {
    await sleep(2500);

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

      if ([100002, 300006, 100000, 200007].includes(data.code)) continue;

      const msg = data.message?.en || data.message || '';
      if (/failed|not found|no face|no human|invalid/i.test(msg)) {
        throw new Error(`Job gagal: ${msg}`);
      }
      throw new Error(`Job error (code ${data.code}): ${msg}`);
    } catch (e) {
      if (e.message.startsWith('Job') || e.message.startsWith('get-job')) throw e;
    }
  }
  throw new Error(`Timeout ${maxWaitMs}ms`);
}

// ============================================================
//  QUEUE
// ============================================================
let queueChain = Promise.resolve();
function runExclusive(fn) {
  const next = queueChain.then(fn, fn);
  queueChain = next.catch(() => {});
  return next;
}

// ============================================================
//  HELPERS
// ============================================================
async function toBuffer(data) {
  if (typeof data !== 'string') throw new Error('Data tidak valid');
  if (data.startsWith('http://') || data.startsWith('https://')) {
    const r = await fetch(data);
    if (!r.ok) throw new Error(`Fetch HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }
  return Buffer.from(data.replace(/^data:image\/\w+;base64,/, ''), 'base64');
}

async function proxyImage(url, res) {
  const allowed = ['cdn.rmimgs.com', 'rmimgs.com', 'remaker.ai'];
  let host;
  try { host = new URL(url).hostname.toLowerCase(); }
  catch { return res.status(400).send('URL invalid'); }

  if (!allowed.some((d) => host === d || host.endsWith('.' + d))) {
    return res.status(400).send(`Host tidak diizinkan: ${host}`);
  }

  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA, 'referer': 'https://remaker.ai/', 'origin': 'https://remaker.ai' },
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
//  BODY PARSER (JSON + form-data + urlencoded)
// ============================================================
async function readBody(req) {
  if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
    return req.body;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    try { return JSON.parse(req.body); } catch {}
  }

  const ct = String(req.headers['content-type'] || '').toLowerCase();

  // Kalau ada formData() (Web Request style)
  if (typeof req.formData === 'function') {
    try {
      const fd = await req.formData();
      const out = {};
      for (const [k, v] of fd.entries()) {
        out[k] = v;
      }
      return out;
    } catch {}
  }

  // Raw stream fallback (Node IncomingMessage)
  if (typeof req.on === 'function') {
    const raw = await new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(Buffer.alloc(0)));
    });

    if (!raw.length) return {};

    const text = raw.toString('utf8');

    if (ct.includes('application/json')) {
      try { return JSON.parse(text); } catch { return {}; }
    }

    if (ct.includes('application/x-www-form-urlencoded')) {
      const out = {};
      for (const [k, v] of new URLSearchParams(text).entries()) out[k] = v;
      return out;
    }

    // multipart/form-data manual sederhana
    if (ct.includes('multipart/form-data')) {
      const m = ct.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
      const boundary = m && (m[1] || m[2]);
      if (!boundary) return {};
      const parts = text.split('--' + boundary);
      const out = {};
      for (const part of parts) {
        const nameMatch = part.match(/name="([^"]+)"/);
        if (!nameMatch) continue;
        const name = nameMatch[1];
        const idx = part.indexOf('\r\n\r\n');
        if (idx === -1) continue;
        let val = part.slice(idx + 4);
        val = val.replace(/\r\n$/, '');
        out[name] = val;
      }
      return out;
    }
  }

  return {};
}

// ============================================================
//  FIELD EXTRACTOR (case-insensitive, banyak alias)
// ============================================================
function pickField(body, aliases) {
  const map = {};
  for (const [k, v] of Object.entries(body || {})) {
    map[k.toLowerCase()] = v;
  }
  for (const a of aliases) {
    const v = map[a.toLowerCase()];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

// ============================================================
//  HANDLER
// ============================================================
export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();

  // GET: health / proxy
  if (req.method === 'GET') {
    const urlParam =
      req.query?.url ||
      new URL(req.url, 'http://x').searchParams.get('url');

    if (urlParam) return proxyImage(String(urlParam), res);

    return res.status(200).json({
      ok: true,
      service: 'faceswap',
      serial: serialState.serial ? serialState.serial.slice(0, 12) + '...' : null,
      serialExpiresAt: serialState.expiresAt ? new Date(serialState.expiresAt).toISOString() : null,
      time: new Date().toISOString(),
    });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const START = Date.now();

  try {
    const body = await readBody(req);

    // Alias target (foto target)
    const targetData = pickField(body, [
      'imageBase64', 'image_base64', 'image_url', 'imageUrl',
      'target_url', 'targetUrl', 'targetImage', 'target_image',
      'targetImageBase64', 'target_image_base64', 'target_base64',
      'target', 'image', 'img1', 'image1',
      'foto_target', 'fotoTarget', 'photo_target', 'photoTarget',
      'file_target', 'targetFile',
    ]);

    // Alias source (foto wajah / sumber)
    const sourceData = pickField(body, [
      'faceBase64', 'face_base64', 'face_url', 'faceUrl',
      'source_url', 'sourceUrl', 'sourceImage', 'source_image',
      'sourceImageBase64', 'source_image_base64', 'source_base64',
      'source', 'face', 'img2', 'image2',
      'foto_wajah', 'fotoWajah', 'foto_sumber', 'fotoSumber',
      'photo_source', 'photoSource', 'file_source', 'sourceFile',
    ]);

    if (!targetData || !sourceData) {
      return res.status(400).json({
        ok: false,
        error: 'Butuh target + source (foto wajah & foto target)',
        receivedKeys: Object.keys(body || {}),
        contentType: req.headers['content-type'] || null,
      });
    }

    const [targetBuf, sourceBuf] = await Promise.all([
      toBuffer(targetData),
      toBuffer(sourceData),
    ]);

    if (targetBuf.length > 15_000_000 || sourceBuf.length > 15_000_000) {
      return res.status(400).json({ ok: false, error: 'Gambar max 15 MB' });
    }

    const result = await runExclusive(async () => {
      let jobId;
      let lastErr;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          jobId = await createJob(targetBuf, sourceBuf);
          break;
        } catch (e) {
          lastErr = e;
          if (e.retryable && attempt < 3) {
            await sleep(1500 * attempt);
            continue;
          }
          throw e;
        }
      }
      if (!jobId) throw lastErr || new Error('create-job gagal');
      const resultUrl = await waitForResult(jobId);
      return { jobId, resultUrl };
    });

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
