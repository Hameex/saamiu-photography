import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { config, paths, ROOT } from './config.js';
import { setOnReady } from './images.js';
import * as R from './render.js';
import { adminRoutes } from './admin-api.js';
import { db } from './db.js';

export async function buildServer({ logger = true } = {}) {
  const app = Fastify({
    logger: logger ? { level: 'info', redact: ['req.headers.cookie', 'req.headers["x-csrf-token"]'] } : false,
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
  });

  // ---------- security headers on every response ----------
  const secure = config.secureCookies;
  const csp = (admin) => [
    "default-src 'self'", `img-src 'self' data:${admin ? ' blob:' : ''}`, "style-src 'self'", "style-src-attr 'unsafe-inline'",
    "font-src 'self'", "script-src 'self'", "connect-src 'self'", "form-action 'self'", "frame-ancestors 'none'",
    "base-uri 'none'", "object-src 'none'", ...(secure ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
  const CSP_PUBLIC = csp(false), CSP_ADMIN = csp(true);
  app.addHook('onSend', async (req, reply, payload) => {
    const admin = req.url.startsWith('/admin') || req.url.startsWith('/api/admin');
    reply.header('Content-Security-Policy', admin ? CSP_ADMIN : CSP_PUBLIC);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (secure) reply.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
    if (admin) { reply.header('Cache-Control', 'no-store'); reply.header('X-Robots-Tag', 'noindex, nofollow'); }
    return payload;
  });

  await app.register(rateLimit, { global: false });
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 50, fields: 10, fieldSize: 1000, parts: 60 } });

  // ---------- fast page cache: each page is built once, compressed, and served from memory ----------
  const cache = new Map();
  const clearCache = () => cache.clear();
  setOnReady(clearCache);
  const variantsOf = (body, type) => {
    const buf = Buffer.from(body);
    return {
      type, etag: `"${crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20)}"`, raw: buf,
      br: zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 10 } }), gz: zlib.gzipSync(buf, { level: 9 }),
    };
  };
  function sendCached(req, reply, entry, cacheControl) {
    reply.header('Content-Type', entry.type).header('ETag', entry.etag).header('Vary', 'Accept-Encoding').header('Cache-Control', cacheControl);
    if (req.headers['if-none-match'] === entry.etag) return reply.code(304).send();
    const ae = String(req.headers['accept-encoding'] || '');
    if (/\bbr\b/.test(ae)) return reply.header('Content-Encoding', 'br').send(entry.br);
    if (/\bgzip\b/.test(ae)) return reply.header('Content-Encoding', 'gzip').send(entry.gz);
    return reply.send(entry.raw);
  }
  const page = (key, build, type = 'text/html; charset=utf-8') => async (req, reply) => {
    let entry = cache.get(key);
    if (!entry) { const body = build(req); if (body == null) return notFound(req, reply); entry = variantsOf(body, type); cache.set(key, entry); }
    // Browsers check back each visit (cheap 304s), so changes in the admin show at once.
    return sendCached(req, reply, entry, 'public, max-age=0, must-revalidate');
  };
  function notFound(req, reply) {
    let entry = cache.get('404');
    if (!entry) { entry = variantsOf(R.renderNotFound(), 'text/html; charset=utf-8'); cache.set('404', entry); }
    reply.code(404);
    return sendCached(req, reply, entry, 'no-cache');
  }

  // ---------- static assets (CSS, JS, fonts), versioned so browsers keep them for a year ----------
  const assetDir = path.join(ROOT, 'public');
  const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
    '.avif': 'image/avif', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png', '.html': 'text/html; charset=utf-8' };
  const assets = new Map();
  const hash = crypto.createHash('sha1');
  for (const f of walk(assetDir)) {
    const rel = path.relative(assetDir, f).split(path.sep).join('/');
    const body = fs.readFileSync(f); hash.update(body);
    const type = TYPES[path.extname(f)] || 'application/octet-stream';
    assets.set(rel, /text|svg/.test(type) ? variantsOf(body, type) : { type, etag: `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`, raw: body, br: body, gz: body });
  }
  R.setAssetVersion(hash.digest('hex').slice(0, 10));
  app.get('/assets/*', (req, reply) => {
    const entry = assets.get(req.params['*']);
    if (!entry) return notFound(req, reply);
    const versioned = 'v' in (req.query || {}) || req.params['*'].startsWith('fonts/');
    if (entry.br === entry.raw) { reply.header('Content-Type', entry.type).header('ETag', entry.etag).header('Cache-Control', versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=3600'); return reply.send(entry.raw); }
    return sendCached(req, reply, entry, versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
  });

  // ---------- photos: file names carry a content hash, so they can be cached for a year ----------
  app.get('/media/:uid/:file', (req, reply) => {
    const { uid, file } = req.params;
    if (!/^[A-Za-z0-9_-]{6,32}$/.test(uid) || !/^\d{2,5}-[0-9a-f]{10}\.(avif|webp|jpg)$/.test(file)) return notFound(req, reply);
    const full = path.join(paths.media, uid, file);
    let st;
    try { st = fs.statSync(full); } catch { return notFound(req, reply); }
    const etag = `"${file}"`;
    reply.header('Cache-Control', 'public, max-age=31536000, immutable').header('ETag', etag)
      .header('Content-Type', TYPES[path.extname(file)]).header('Content-Length', st.size).header('Access-Control-Allow-Origin', '*');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.send(fs.createReadStream(full));
  });

  // ---------- public pages ----------
  app.get('/', page('/', R.renderHome));
  app.get('/portfolio', page('/portfolio', R.renderPortfolio));
  app.get('/portfolio/:slug', (req, reply) => {
    const slug = String(req.params.slug).toLowerCase();
    if (!/^[a-z0-9-]{1,80}$/.test(slug)) return notFound(req, reply);
    return page(`/portfolio/${slug}`, () => R.renderGallery(slug))(req, reply);
  });
  app.get('/about', page('/about', R.renderAbout));
  app.get('/contact', (req, reply) => (req.query?.sent ? page('/contact?sent', () => R.renderContact({ sent: true }))(req, reply) : page('/contact', R.renderContact)(req, reply)));
  app.get('/sitemap.xml', page('/sitemap.xml', R.renderSitemap, 'application/xml; charset=utf-8'));
  app.get('/robots.txt', page('/robots.txt', () => `User-agent: *\nDisallow: /admin\nDisallow: /api/\nSitemap: ${config.siteUrl}/sitemap.xml\n`, 'text/plain; charset=utf-8'));
  app.get('/healthz', async () => ({ ok: true }));

  // ---------- enquiry form ----------
  app.register(async (scope) => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 20_000 },
      (req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body))));
    scope.post('/api/enquiry', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (req, reply) => {
      const b = req.body || {};
      const wantsJson = String(req.headers.accept || '').includes('application/json');
      const fail = (msg) => (wantsJson ? reply.code(400).send({ error: msg }) : reply.code(400).type('text/plain').send(msg));
      const str = (v, max) => String(v ?? '').trim().slice(0, max);
      // Quiet traps for robots: a hidden field people never fill, and forms sent impossibly fast.
      if (str(b.website, 200) || (Number(b.t) && Date.now() - Number(b.t) < 2500)) return wantsJson ? { ok: true } : reply.redirect('/contact?sent=1', 303);
      const e = { name: str(b.name, 120), email: str(b.email, 200), phone: str(b.phone, 40), kind: str(b.kind, 60),
        event_date: str(b.event_date, 10), place: str(b.place, 120), message: str(b.message, 4000) };
      if (!e.name) return fail('Enter your name.');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.email)) return fail('Enter a valid email address.');
      if (!e.message) return fail('Write a short message.');
      if (e.event_date && !/^\d{4}-\d{2}-\d{2}$/.test(e.event_date)) e.event_date = '';
      db.prepare('INSERT INTO enquiries(name, email, phone, kind, event_date, place, message, ip) VALUES (?,?,?,?,?,?,?,?)')
        .run(e.name, e.email, e.phone, e.kind, e.event_date, e.place, e.message, req.ip);
      return wantsJson ? { ok: true } : reply.redirect('/contact?sent=1', 303);
    });
  });

  // ---------- admin ----------
  await app.register(adminRoutes, { clearCache });
  const adminDir = path.join(ROOT, 'admin');
  const adminFiles = new Map();
  for (const f of walk(adminDir)) adminFiles.set(path.relative(adminDir, f).split(path.sep).join('/'), { body: fs.readFileSync(f), type: TYPES[path.extname(f)] });
  app.get('/admin/assets/:file', (req, reply) => {
    const f = adminFiles.get(req.params.file);
    if (!f || req.params.file === 'index.html') return notFound(req, reply);
    return reply.type(f.type).send(f.body);
  });
  const adminShell = (req, reply) => reply.type('text/html; charset=utf-8').send(adminFiles.get('index.html').body);
  app.get('/admin', adminShell);
  app.get('/admin/*', adminShell);

  app.setNotFoundHandler((req, reply) => (req.url.startsWith('/api/') ? reply.code(404).send({ error: 'Not found' }) : notFound(req, reply)));
  app.setErrorHandler((err, req, reply) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) req.log.error(err);
    const msg = status >= 500 ? 'Something went wrong on the server.' : err.message;
    return req.url.startsWith('/api/') ? reply.code(status).send({ error: msg }) : reply.code(status).type('text/plain').send(msg);
  });
  return app;
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p); else yield p;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.join(ROOT, 'src', 'server.js')) {
  const app = await buildServer();
  await app.listen({ port: config.port, host: config.host });
  const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (!users) app.log.warn('No admin account yet. Run: npm run create-admin');
}
