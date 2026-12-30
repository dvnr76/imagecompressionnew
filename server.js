/**
 * Local web interface for the WebP converter.
 *
 *   node server.js            → http://localhost:3000
 *   PORT=8080 node server.js  → other port
 *
 * Listens on 127.0.0.1 only: images never leave this machine.
 * No extra dependencies: Node's built-in http + the existing sharp / onnxruntime setup.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const face = require('./convert-face-webp.js');

const PORT = Number(process.env.PORT) || 3002;
const HOST = '127.0.0.1';
const MAX_UPLOAD = 40 * 1024 * 1024; // 40 MB per image
const INDEX = path.join(__dirname, 'web', 'index.html');
const DEFAULTS = { ...face.CONFIG, background: { ...face.CONFIG.background } };

const clamp = (v, lo, hi, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};
const hexToRgb = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return { ...DEFAULTS.background };
  const n = parseInt(m[1], 16);
  return { r: n >> 16, g: (n >> 8) & 255, b: n & 255 };
};

// --- Face-aware mode: the full passport-photo pipeline -----------------------
async function convertFace(buf, q) {
  // CONFIG is shared module state; jobs run one at a time (see queue), so
  // setting it per job and restoring afterwards is safe.
  Object.assign(face.CONFIG, {
    outputSize: Math.round(clamp(q.get('size'), 64, 1024, DEFAULTS.outputSize)),
    targetKB: clamp(q.get('kb'), 1, 500, DEFAULTS.targetKB),
    removeBackground: q.get('removeBg') !== '0',
    background: hexToRgb(q.get('bg')),
    bodySmoothing: Math.round(clamp(q.get('smooth'), 0, 3, DEFAULTS.bodySmoothing)),
    faceSharpen: q.get('sharpen') === '1',
    faceScale: clamp(q.get('zoom'), 1.4, 4, DEFAULTS.faceScale),
  });
  try {
    const r = await face.renderToTarget(buf);
    return { buf: r.buf, quality: r.q, face: !!r.parts.face, width: r.parts.S, height: r.parts.S };
  } finally {
    Object.assign(face.CONFIG, DEFAULTS, { background: { ...DEFAULTS.background } });
  }
}

// --- General mode: keep the whole picture, just make it smaller --------------
async function convertGeneral(buf, q) {
  const maxSide = Math.round(clamp(q.get('maxSide'), 0, 8000, 2000)); // 0 = keep size
  const targetKB = clamp(q.get('kb'), 0, 20000, 0);                    // 0 = fixed quality
  const fixedQ = Math.round(clamp(q.get('quality'), 1, 100, 80));

  let base = sharp(buf, { failOn: 'none' }).rotate();
  if (maxSide) base = base.resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true });
  const { data, info } = await base.raw().toBuffer({ resolveWithObject: true });
  const raw = { raw: { width: info.width, height: info.height, channels: info.channels } };
  const enc = (quality) => sharp(data, raw)
    .webp({ quality, effort: 5, smartSubsample: true, smartDeblock: true })
    .toBuffer();

  let out, quality;
  if (!targetKB) {
    quality = fixedQ;
    out = await enc(quality);
  } else {
    // Highest quality (40–92) that fits the budget; below 40 photos look bad.
    const max = targetKB * 1024;
    let lo = 40, hi = 92;
    out = await enc(hi); quality = hi;
    if (out.length > max) {
      out = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const b = await enc(mid);
        if (b.length <= max) { out = b; quality = mid; lo = mid + 1; } else hi = mid - 1;
      }
      if (!out) { quality = 40; out = await enc(40); }
    }
  }
  return { buf: out, quality, face: null, width: info.width, height: info.height };
}

// --- One job at a time (protects shared CONFIG, keeps memory flat) -----------
let chain = Promise.resolve();
const enqueue = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

function readBody(req, limit = MAX_UPLOAD, what = 'Image too large (max 40 MB)') {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error(what), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// --- Zip hand-off: the browser builds the zip, then downloads it from here as a
// normal file. Safari often fails on in-page (blob:) downloads of big files
// ("WebKitBlobResource error 1", "Unknown.zip"); a plain HTTP download works.
const MAX_ZIP = 1024 * 1024 * 1024;          // 1 GB
const ZIP_TTL = 30 * 60 * 1000;              // keep 30 min so Safari's "retry" works
const zips = new Map();                      // id → { buf, name, t }
const pruneZips = () => {
  const now = Date.now();
  for (const [id, z] of zips) if (now - z.t > ZIP_TTL) zips.delete(id);
  while (zips.size > 3) zips.delete(zips.keys().next().value);   // keep the newest 3
};
const safeZipName = (n) => (String(n || '').replace(/\.zip$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').trim() || 'webp-images') + '.zip';

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, fs.readFileSync(INDEX), { 'Content-Type': 'text/html; charset=utf-8' });
    }
    if (req.method === 'POST' && url.pathname === '/api/zip') {
      const buf = await readBody(req, MAX_ZIP, 'Zip too large (max 1 GB)');
      if (!buf.length) return send(res, 400, 'Empty zip', { 'Content-Type': 'text/plain' });
      pruneZips();
      const id = require('crypto').randomUUID();
      zips.set(id, { buf, name: safeZipName(url.searchParams.get('name')), t: Date.now() });
      return send(res, 200, JSON.stringify({ url: `/api/zip/${id}` }), { 'Content-Type': 'application/json' });
    }
    const zm = req.method === 'GET' && /^\/api\/zip\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (zm) {
      pruneZips();
      const z = zips.get(zm[1]);
      if (!z) return send(res, 404, 'This download has expired. Click "Download all" again.', { 'Content-Type': 'text/plain' });
      const ascii = z.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
      return send(res, 200, z.buf, {
        'Content-Type': 'application/zip',
        'Content-Length': String(z.buf.length),
        'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(z.name)}`,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/convert') {
      const buf = await readBody(req);
      if (!buf.length) return send(res, 400, 'No image received', { 'Content-Type': 'text/plain' });
      const mode = url.searchParams.get('mode') === 'general' ? 'general' : 'face';
      const t0 = Date.now();
      const r = await enqueue(() => (mode === 'face' ? convertFace : convertGeneral)(buf, url.searchParams));
      return send(res, 200, r.buf, {
        'Content-Type': 'image/webp',
        'X-Quality': String(r.quality),
        'X-Face': r.face === null ? 'n/a' : r.face ? 'yes' : 'no',
        'X-Width': String(r.width),
        'X-Height': String(r.height),
        'X-Time-Ms': String(Date.now() - t0),
      });
    }
    send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  } catch (e) {
    const msg = /unsupported image format|Input buffer/i.test(e.message) ? 'Not a supported image file' : e.message;
    send(res, e.status || (msg === 'Not a supported image file' ? 400 : 500), msg, { 'Content-Type': 'text/plain' });
  }
});

(async () => {
  process.stdout.write('Loading face models… ');
  await face.loadModels();
  console.log('done');
  // If the port is taken, try the next ones (3000 → 3001 → …).
  const listen = (port, triesLeft) => {
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE' && triesLeft > 0) {
        console.log(`Port ${port} is in use, trying ${port + 1}…`);
        listen(port + 1, triesLeft - 1);
      } else {
        console.error(`Could not start server: ${e.message}`);
        process.exit(1);
      }
    });
    server.listen(port, HOST);
  };
  server.once('listening', () => {
    server.removeAllListeners('error');
    console.log(`\nWebP converter running at  http://localhost:${server.address().port}`);
    console.log('Everything runs on this computer. Press Ctrl+C to stop.\n');
  });
  listen(PORT, 20);
})();
