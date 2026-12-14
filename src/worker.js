// Saamiu Photography on Cloudflare Workers: public pages, photos, the contact form and the admin.
import { ensureSchema, siteVersion, run, rateLimit } from './db.js';
import * as R from './render.js';
import { adminApi } from './admin-api.js';
import { fileStore } from './files.js';

export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const csp = (admin, secure) => [
  "default-src 'self'", `img-src 'self' data:${admin ? ' blob:' : ''}`, "style-src 'self'", "style-src-attr 'unsafe-inline'",
  "font-src 'self'", `script-src 'self'${admin ? " 'wasm-unsafe-eval'" : ''}`, "connect-src 'self'", `worker-src 'self'${admin ? ' blob:' : ''}`,
  "form-action 'self'", "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'", ...(secure ? ['upgrade-insecure-requests'] : []),
].join('; ');

export function withSecurity(res, { admin = false, secure = true } = {}) {
  const h = new Headers(res.headers);
  h.set('Content-Security-Policy', csp(admin, secure));
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('X-Frame-Options', 'DENY');
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  if (secure) h.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  if (admin) { h.set('Cache-Control', 'no-store'); h.set('X-Robots-Tag', 'noindex, nofollow'); }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}
export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });

// ---------- page cache: kept in memory per site version, so pages are built once after each change ----------
let mem = { key: '', snap: null, pages: new Map() };
async function snapshotFor(env, base) {
  const version = await siteVersion(env);
  const key = `${base}#${version}`;
  if (mem.key !== key) {
    const snap = await R.loadSnapshot(env);
    snap.base = base;
    mem = { key, snap, pages: new Map(), version };
  }
  return mem;
}
const etagOf = async (text) => {
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return `"${btoa(String.fromCharCode(...new Uint8Array(d))).replace(/[+/=]/g, '').slice(0, 20)}"`;
};
async function servePage(req, env, base, key, build, type = 'text/html; charset=utf-8', status = 200) {
  const m = await snapshotFor(env, base);
  let entry = m.pages.get(key);
  if (!entry) {
    const body = build(m.snap);
    if (body == null) return servePage(req, env, base, '404', (s) => R.renderNotFound(s), undefined, 404);
    entry = { body, etag: await etagOf(body) };
    m.pages.set(key, entry);
  }
  const headers = { 'Content-Type': type, ETag: entry.etag, 'Cache-Control': status === 200 ? 'public, max-age=0, must-revalidate' : 'no-cache' };
  if (status === 200 && req.headers.get('if-none-match') === entry.etag) return new Response(null, { status: 304, headers });
  return new Response(req.method === 'HEAD' ? null : entry.body, { status, headers });
}

// ---------- photos (kept in the free D1 photo databases): names carry a content hash, so browsers keep them for a year ----------
const MEDIA_TYPES = { webp: 'image/webp', jpg: 'image/jpeg' };
async function serveMedia(req, env, ctx, uid, file) {
  if (!/^[A-Za-z0-9_-]{6,32}$/.test(uid) || !/^\d{2,5}-[0-9a-f]{10}\.(webp|jpg)$/.test(file)) return null;
  const etag = `"${file}"`;
  const headers = { 'Cache-Control': 'public, max-age=31536000, immutable', ETag: etag, 'Content-Type': MEDIA_TYPES[file.split('.').pop()], 'Access-Control-Allow-Origin': '*' };
  if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(new URL(`/media/${uid}/${file}`, req.url).toString());
  if (cache) { const hit = await cache.match(cacheKey); if (hit) return hit; }
  const obj = await env.BUCKET.get(`media/${uid}/${file}`);
  if (!obj) return null;
  const res = new Response(obj.body, { headers: { ...headers, 'Content-Length': String(obj.size) } });
  if (cache) ctx.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}));
  return res;
}

// ---------- contact form ----------
async function enquiry(req, env, ip) {
  const wantsJson = (req.headers.get('accept') || '').includes('application/json');
  const ok = () => (wantsJson ? json({ ok: true }) : Response.redirect(new URL('/contact?sent=1', req.url).toString(), 303));
  const fail = (msg, status = 400) => (wantsJson ? json({ error: msg }, status) : new Response(msg, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
  const len = Number(req.headers.get('content-length') || 0);
  if (len > 20_000) return fail('That message is too long.', 413);
  const type = req.headers.get('content-type') || '';
  let b = {};
  try {
    const text = await req.text();
    if (text.length > 20_000) return fail('That message is too long.', 413);
    b = type.includes('application/json') ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
  } catch { return fail('Something in the form could not be read.'); }
  const str = (v, max) => String(v ?? '').trim().slice(0, max);
  // Quiet traps for robots: a hidden field people never fill, and forms sent impossibly fast.
  if (str(b.website, 200) || (Number(b.t) && Date.now() - Number(b.t) < 2500)) return ok();
  if (!(await rateLimit(env, `enq:${ip}`, 5, 3600))) return fail('Too many messages from here. Please try again later or email directly.', 429);
  const e = { name: str(b.name, 120), email: str(b.email, 200), phone: str(b.phone, 40), kind: str(b.kind, 60),
    event_date: str(b.event_date, 10), place: str(b.place, 120), message: str(b.message, 4000) };
  if (!e.name) return fail('Enter your name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.email)) return fail('Enter a valid email address.');
  if (!e.message) return fail('Write a short message.');
  if (e.event_date && !/^\d{4}-\d{2}-\d{2}$/.test(e.event_date)) e.event_date = '';
  await run(env, 'INSERT INTO enquiries(name, email, phone, kind, event_date, place, message, ip) VALUES (?,?,?,?,?,?,?,?)',
    e.name, e.email, e.phone, e.kind, e.event_date, e.place, e.message, ip);
  return ok();
}

async function handle(req, env, ctx) {
  // Photos live in the free D1 photo databases. If an R2 bucket is ever connected as BUCKET, it is used instead.
  if (!env.BUCKET) env = { ...env, BUCKET: fileStore(env) };
  const url = new URL(req.url);
  const path = url.pathname;
  const secure = url.protocol === 'https:';
  const base = (env.SITE_URL || url.origin).replace(/\/$/, '');
  const ip = req.headers.get('cf-connecting-ip') || '';
  const method = req.method;
  const isGet = method === 'GET' || method === 'HEAD';

  if (path === '/healthz') return json({ ok: true });
  await ensureSchema(env);

  if (path.startsWith('/api/admin/')) return withSecurity(await adminApi(req, env, ctx, { url, secure, ip, base }), { admin: true, secure });
  if (path === '/admin' || path.startsWith('/admin/')) {
    if (!isGet) return withSecurity(json({ error: 'Not found' }, 404), { admin: true, secure });
    const shell = await env.ASSETS.fetch(new Request(new URL('/admin/index.html', url).toString()));
    return withSecurity(new Response(shell.body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), { admin: true, secure });
  }
  if (path === '/api/enquiry' && method === 'POST') return withSecurity(await enquiry(req, env, ip), { secure });

  let m;
  if (isGet && (m = path.match(/^\/media\/([^/]+)\/([^/]+)$/))) {
    const res = await serveMedia(req, env, ctx, m[1], m[2]);
    if (res) return res;
  }
  if (isGet) {
    let res = null;
    if (path === '/') res = await servePage(req, env, base, '/', R.renderHome);
    else if (path === '/portfolio') res = await servePage(req, env, base, '/portfolio', R.renderPortfolio);
    else if ((m = path.match(/^\/portfolio\/([^/]+)\/?$/))) {
      const slug = decodeURIComponent(m[1]).toLowerCase();
      if (/^[a-z0-9-]{1,80}$/.test(slug)) res = await servePage(req, env, base, `/portfolio/${slug}`, (s) => R.renderGallery(s, slug));
    } else if (path === '/about') res = await servePage(req, env, base, '/about', R.renderAbout);
    else if (path === '/contact') {
      const sent = url.searchParams.has('sent');
      res = await servePage(req, env, base, sent ? '/contact?sent' : '/contact', (s) => R.renderContact(s, { sent }));
    } else if (path === '/sitemap.xml') res = await servePage(req, env, base, '/sitemap.xml', R.renderSitemap, 'application/xml; charset=utf-8');
    else if (path === '/robots.txt') res = new Response(`User-agent: *\nDisallow: /admin\nDisallow: /api/\nSitemap: ${base}/sitemap.xml\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    if (res) return withSecurity(res, { secure });
  }
  if (path.startsWith('/api/')) return withSecurity(json({ error: 'Not found' }, 404), { secure });
  return withSecurity(await servePage(req, env, base, '404', R.renderNotFound, undefined, 404), { secure });
}

export default {
  async fetch(req, env, ctx) {
    try {
      return await handle(req, env, ctx);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error(err?.stack || err);
      const msg = status >= 500 ? 'Something went wrong on the server.' : err.message;
      const api = new URL(req.url).pathname.startsWith('/api/');
      const res = api ? json({ error: msg }, status) : new Response(msg, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      return withSecurity(res, { admin: api, secure: req.url.startsWith('https:') });
    }
  },
};
