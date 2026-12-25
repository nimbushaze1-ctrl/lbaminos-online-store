// The Research Desk member tools: price checker, order builder, vial math.
// Zero dependencies. Price data is only served after a valid access code.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3000;
const ACCESS_CODE = (process.env.ACCESS_CODE || '').trim();
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'prices.json');
const PUBLIC = path.join(__dirname, 'public');
const SESSION_DAYS = 30;

// Sessions are tied to the current code: changing ACCESS_CODE signs everyone out.
const codeTag = () => crypto.createHash('sha256').update(ACCESS_CODE).digest('hex').slice(0, 12);
function sign(payload) {
  const mac = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${payload}.${mac}`;
}
function verify(token) {
  if (!token) return false;
  const i = token.lastIndexOf('.');
  if (i < 0) return false;
  const payload = token.slice(0, i);
  const good = sign(payload);
  if (good.length !== token.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(token))) return false;
  const [tag, exp] = payload.split(':');
  return tag === codeTag() && Number(exp) > Date.now();
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const j = part.indexOf('=');
    if (j > 0) out[part.slice(0, j).trim()] = decodeURIComponent(part.slice(j + 1).trim());
  }
  return out;
}

// Simple per-IP limit on code attempts.
const attempts = new Map();
function limited(ip) {
  const now = Date.now();
  const rec = attempts.get(ip) || { n: 0, t: now };
  if (now - rec.t > 15 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n += 1;
  attempts.set(ip, rec);
  return rec.n > 10;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
  'X-Robots-Tag': 'noindex, nofollow',
};
function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SEC_HEADERS, ...headers });
  res.end(body);
}
const json = (res, status, obj, headers = {}) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

let cache = { mtime: 0, body: null };
function dataBody() {
  const st = fs.statSync(DATA_FILE);
  if (st.mtimeMs !== cache.mtime) cache = { mtime: st.mtimeMs, body: fs.readFileSync(DATA_FILE) };
  return cache.body;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https');
  try {
    if (p === '/healthz') return send(res, 200, 'ok', { 'Content-Type': 'text/plain' });

    if (p === '/api/login' && req.method === 'POST') {
      const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      if (limited(ip)) return json(res, 429, { error: 'Too many tries. Wait 15 minutes.' });
      if (!ACCESS_CODE) return json(res, 503, { error: 'Access code not set up yet.' });
      let code = '';
      try { code = String(JSON.parse(await readBody(req)).code || '').trim(); } catch { return json(res, 400, { error: 'Bad request' }); }
      if (!code || !safeEqual(code.toUpperCase(), ACCESS_CODE.toUpperCase())) return json(res, 401, { error: "That code didn't work. Get this month's code in the Premium Supplier Directory course." });
      const exp = Date.now() + SESSION_DAYS * 864e5;
      const token = sign(`${codeTag()}:${exp}`);
      return json(res, 200, { ok: true }, { 'Set-Cookie': `rd=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}` });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'rd=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    }
    if (p === '/api/data') {
      if (!verify(cookies(req).rd)) return json(res, 401, { error: 'signed out' });
      if (!fs.existsSync(DATA_FILE)) return json(res, 200, { updated: 'not loaded yet', vendors: [], offers: [] });
      return send(res, 200, dataBody(), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
    }
    // Admin: replace the price data (the data never lives in the git repo).
    if (p === '/api/admin/data' && req.method === 'POST') {
      const auth = req.headers.authorization || '';
      if (!ADMIN_TOKEN || !safeEqual(auth, `Bearer ${ADMIN_TOKEN}`)) return json(res, 401, { error: 'unauthorized' });
      let body;
      try { body = JSON.parse(await readBody(req, 20 * 1024 * 1024)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
      if (!Array.isArray(body.vendors) || !Array.isArray(body.offers)) return json(res, 400, { error: 'need vendors[] and offers[]' });
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(body));
      fs.renameSync(tmp, DATA_FILE);
      return json(res, 200, { ok: true, vendors: body.vendors.length, offers: body.offers.length });
    }

    // Static files
    const rel = p === '/' ? 'index.html' : p === '/vial-math' ? 'vial-math.html' : p.replace(/^\/+/, '');
    const file = path.join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
    const cors = rel.startsWith('promo/') ? { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' } : {};
    return send(res, 200, fs.readFileSync(file), { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...cors });
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: 'Server error' });
  }
});

if (require.main === module) server.listen(PORT, () => console.log(`Research Desk tools on :${PORT}`));
module.exports = { server, sign, verify };
