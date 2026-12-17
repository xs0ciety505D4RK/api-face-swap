/*
Scrape by xs0ciety505/xs0cietyHUB
t.me/xs0cietyHUB
wa.me/9779845668812
*/

export const config = {
  runtime: 'nodejs',
  memory: 512,
  maxDuration: 60,
  api: { bodyParser: false },
};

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
        return scraped;
      }
    } catch (_) {}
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
    throw Object.assign(new Error(`Serial invalid (HTTP ${r.status})`), {
      retryable: true,
      serialError: true,
    });
  }
  if (r.status === 503 || r.status === 429) {
    throw Object.assign(new Error(`Transient HTTP ${r.status}`), { retryable: true });
  }
  if (data.code !== 100000 || !data.result?.job_id) {
    throw new Error(`create-job gagal: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return {
    jobId: data.result.job_id,
    targetUrl: data.result.target_image,
    swapUrl: data.result.swap_image,
  };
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
      if (urls?.length) return urls;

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
//  FETCH OUTPUT AS DATA URL (biar preview langsung jalan)
// ============================================================
async function fetchOutputAsDataUrl(url) {
  try {
    const r = await fetch(url, {
      headers: {
        'user-agent': UA,
        'referer': 'https://remaker.ai/',
        'origin': 'https://remaker.ai',
        'accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      },
    });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    const ct = r.headers.get('content-type') || 'image/png';
    return `data:${ct};base64,${buf.toString('base64')}`;
  } catch (_) {
    return null;
  }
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
//  BUFFER & PROXY
// ============================================================
async function toBuffer(data) {
  if (data == null) throw new Error('Data kosong');
  if (typeof data === 'string') {
    if (data.startsWith('http://') || data.startsWith('https://')) {
      const r = await fetch(data);
      if (!r.ok) throw new Error(`Fetch HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    }
    return Buffer.from(data.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, ''), 'base64');
  }
  if (typeof data.arrayBuffer === 'function') {
    return Buffer.from(await data.arrayBuffer());
  }
  if (Buffer.isBuffer(data)) return data;
  throw new Error('Format data tidak didukung');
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
//  MULTIPART PARSER (case-sensitive boundary)
// ============================================================
function splitBuffer(buf, delim) {
  const parts = [];
  let start = 0;
  while (true) {
    const idx = buf.indexOf(delim, start);
    if (idx === -1) {
      parts.push(buf.slice(start));
      break;
    }
    parts.push(buf.slice(start, idx));
    start = idx + delim.length;
  }
  return parts;
}

function parseMultipartBuffer(buf, boundary) {
  const delim = Buffer.from('--' + boundary);
  const rawParts = splitBuffer(buf, delim);
  const fields = {};
  const files = [];

  for (let part of rawParts) {
    if (part.slice(0, 2).toString() === '\r\n') part = part.slice(2);
    if (part.slice(0, 2).toString() === '--') continue;
    if (!part.length) continue;

    const sep = part.indexOf('\r\n\r\n');
    if (sep === -1) continue;

    const headerStr = part.slice(0, sep).toString('utf8');
    let bodyBuf = part.slice(sep + 4);

    if (bodyBuf.slice(-2).toString() === '\r\n') {
      bodyBuf = bodyBuf.slice(0, -2);
    }

    const nameMatch = headerStr.match(/name="([^"]+)"/i);
    if (!nameMatch) continue;
    const name = nameMatch[1];

    const filenameMatch = headerStr.match(/filename="([^"]*)"/i);
    const ctMatch = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);
    const mime = ctMatch ? ctMatch[1].trim() : (filenameMatch ? 'application/octet-stream' : 'text/plain');

    const isImage = mime.toLowerCase().startsWith('image/') ||
      (bodyBuf.length > 3 && (
        (bodyBuf[0] === 0xff && bodyBuf[1] === 0xd8) ||
        (bodyBuf[0] === 0x89 && bodyBuf[1] === 0x50)
      ));

    if (filenameMatch || isImage) {
      const dataUrl = `data:${isImage ? mime : (mime || 'image/jpeg')};base64,${bodyBuf.toString('base64')}`;
      fields[name] = dataUrl;
      files.push({
        name,
        filename: filenameMatch ? filenameMatch[1] : '',
        mime,
        size: bodyBuf.length,
        dataUrl,
      });
    } else {
      fields[name] = bodyBuf.toString('utf8');
    }
  }

  return { fields, files };
}

// ============================================================
//  READ BODY
// ============================================================
async function readBody(req) {
  const ctRaw = String(req.headers['content-type'] || '');
  const ct = ctRaw.toLowerCase();

  let rawBuf = null;
  let parsedObj = null;

  if (Buffer.isBuffer(req.body)) {
    rawBuf = req.body;
  } else if (req.body instanceof Uint8Array) {
    rawBuf = Buffer.from(req.body);
  } else if (typeof req.body === 'string') {
    rawBuf = Buffer.from(req.body, 'utf8');
  } else if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    const keys = Object.keys(req.body);
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
      rawBuf = Buffer.from(Object.values(req.body));
    } else if (keys.length > 0) {
      parsedObj = req.body;
    }
  }

  if (!rawBuf && !parsedObj && typeof req.on === 'function') {
    rawBuf = await new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(Buffer.alloc(0)));
    });
  }

  if (parsedObj) {
    return { body: parsedObj, files: [], meta: { source: 'req.body-object' } };
  }

  if (rawBuf && rawBuf.length) {
    if (ct.includes('application/json')) {
      try {
        return { body: JSON.parse(rawBuf.toString('utf8')), files: [], meta: { source: 'raw-json' } };
      } catch {
        return { body: {}, files: [], meta: { source: 'raw-json-invalid' } };
      }
    }

    if (ct.includes('application/x-www-form-urlencoded')) {
      const obj = {};
      for (const [k, v] of new URLSearchParams(rawBuf.toString('utf8')).entries()) obj[k] = v;
      return { body: obj, files: [], meta: { source: 'raw-urlencoded' } };
    }

    if (ct.includes('multipart/form-data')) {
      const m = ctRaw.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
      const boundary = (m && (m[1] || m[2]) || '').trim();

      if (boundary) {
        const { fields, files } = parseMultipartBuffer(rawBuf, boundary);
        return {
          body: fields,
          files,
          meta: { source: 'multipart-buffer', boundary, rawLen: rawBuf.length },
        };
      }
    }

    const s = rawBuf.toString('utf8').trim();
    if (s.startsWith('{') || s.startsWith('[')) {
      try { return { body: JSON.parse(s), files: [], meta: { source: 'guess-json' } }; } catch {}
    }
  }

  return { body: {}, files: [], meta: { source: 'empty' } };
}

// ============================================================
//  FIELD MATCHER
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

const TARGET_ALIASES = [
  'imageBase64', 'image_base64', 'image_url', 'imageUrl',
  'target_url', 'targetUrl', 'targetImage', 'target_image',
  'targetImageBase64', 'target_image_base64', 'target_base64',
  'target', 'image', 'img2', 'image2', 'foto_target', 'fotoTarget',
  'photo_target', 'photoTarget', 'targetFile', 'file_target',
  'foto2', 'file2', 'gambar2',
];

const SOURCE_ALIASES = [
  'faceBase64', 'face_base64', 'face_url', 'faceUrl',
  'source_url', 'sourceUrl', 'sourceImage', 'source_image',
  'sourceImageBase64', 'source_image_base64', 'source_base64',
  'source', 'face', 'img1', 'image1', 'foto_wajah', 'fotoWajah',
  'foto_sumber', 'fotoSumber', 'photo_source', 'photoSource',
  'sourceFile', 'file_source', 'wajah', 'sumber',
  'foto1', 'file1', 'gambar1',
];

// ============================================================
//  HANDLER
// ============================================================
export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();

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
    const { body, files } = await readBody(req);

    let targetData = pickField(body, TARGET_ALIASES);
    let sourceData = pickField(body, SOURCE_ALIASES);

    if ((!targetData || !sourceData) && files.length > 0) {
      const findFile = (keywords) =>
        files.find((f) => {
          const hay = `${f.name} ${f.filename}`.toLowerCase();
          return keywords.some((k) => hay.includes(k));
        });

      const sourceKeywords = ['wajah', 'face', 'source', 'sumber', 'swap', 'img1', 'foto1', 'file1'];
      const targetKeywords = ['target', 'img2', 'foto2', 'file2', 'gambar2'];

      if (!sourceData) {
        const f = findFile(sourceKeywords);
        if (f) sourceData = f.dataUrl;
      }
      if (!targetData) {
        const f = findFile(targetKeywords);
        if (f) targetData = f.dataUrl;
      }

      if (files.length >= 2) {
        if (!sourceData && !targetData) {
          sourceData = files[0].dataUrl;
          targetData = files[1].dataUrl;
        } else if (!sourceData) {
          const other = files.find((f) => f.dataUrl !== targetData);
          if (other) sourceData = other.dataUrl;
        } else if (!targetData) {
          const other = files.find((f) => f.dataUrl !== sourceData);
          if (other) targetData = other.dataUrl;
        }
      } else if (files.length === 1) {
        if (!sourceData && targetData) sourceData = files[0].dataUrl;
        else if (!targetData && sourceData) targetData = files[0].dataUrl;
      }
    }

    if (!targetData || !sourceData) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'Butuh target + source (foto wajah & foto target)',
      });
    }

    const [targetBuf, sourceBuf] = await Promise.all([
      toBuffer(targetData),
      toBuffer(sourceData),
    ]);

    if (targetBuf.length > 15_000_000 || sourceBuf.length > 15_000_000) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'Gambar max 15 MB',
      });
    }

    const result = await runExclusive(async () => {
      let job;
      let lastErr;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          job = await createJob(targetBuf, sourceBuf);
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
      if (!job) throw lastErr || new Error('create-job gagal');

      const outputUrls = await waitForResult(job.jobId);
      const outputDataUrl = await fetchOutputAsDataUrl(outputUrls[0]);
      return {
        jobId: job.jobId,
        outputUrls,
        outputDataUrl,
        targetUrl: job.targetUrl,
        swapUrl: job.swapUrl,
      };
    });

    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const proxyUrl = `${proto}://${host}/api/faceswap?url=${encodeURIComponent(result.outputUrls[0])}`;

    return res.status(200).json({
      success: true,
      ok: true,
      data: {
        jobId: result.jobId,
        outputUrls: result.outputUrls,
        outputDataUrl: result.outputDataUrl, // base64 (dipakai frontend buat preview)
        targetUrl: result.targetUrl,
        swapUrl: result.swapUrl,
        elapsedMs: Date.now() - START,
      },
      jobId: result.jobId,
      resultUrl: proxyUrl,
      rawUrl: result.outputUrls[0],
      elapsedMs: Date.now() - START,
    });
  } catch (e) {
    console.error('[faceswap]', e.message);
    return res.status(500).json({
      success: false,
      ok: false,
      error: e.message,
      elapsedMs: Date.now() - START,
    });
  }
  }
