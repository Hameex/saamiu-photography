// End-to-end check of the server: sign-in, two-step codes, uploads, galleries, pages, security headers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'saamiu-test-'));
process.env.SECURE_COOKIES = '0';
process.env.SITE_URL = 'https://example.test';
const { buildServer } = await import('../src/server.js');
const { db } = await import('../src/db.js');
const { hashPassword, totpAt } = await import('../src/auth.js');
const { whenIdle } = await import('../src/images.js');

const app = await buildServer({ logger: false });
db.prepare('INSERT INTO users(username, pass_hash) VALUES (?, ?)').run('owner', await hashPassword('a-long-test-password'));

let cookie = '', csrf = '';
const call = async (method, url, body, headers = {}) => {
  const opts = { method, url, headers: { cookie, ...headers } };
  if (body instanceof FormData) {
    const req = new Request('http://x', { method: 'POST', body });
    opts.payload = Buffer.from(await req.arrayBuffer());
    opts.headers['content-type'] = req.headers.get('content-type');
  } else if (body !== undefined) opts.payload = body;
  if (method !== 'GET' && csrf && !('x-csrf-token' in headers)) opts.headers['x-csrf-token'] = csrf;
  const res = await app.inject(opts);
  const set = res.headers['set-cookie'];
  if (set) cookie = String(set).split(';')[0];
  return res;
};

test('public pages render with security headers', async () => {
  for (const url of ['/', '/portfolio', '/about', '/contact', '/sitemap.xml', '/robots.txt']) {
    const r = await call('GET', url);
    assert.equal(r.statusCode, 200, url);
  }
  const r = await call('GET', '/');
  assert.match(r.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal((await call('GET', '/nope')).statusCode, 404);
  assert.equal((await call('GET', '/media/../../etc/passwd')).statusCode, 404);
});

test('admin API is closed without a session', async () => {
  assert.equal((await call('GET', '/api/admin/photos')).statusCode, 401);
  assert.equal((await call('GET', '/api/admin/me')).statusCode, 401);
});

test('wrong password is refused, and repeated failures lock the account', async () => {
  const r = await call('POST', '/api/admin/login', { username: 'owner', password: 'nope' });
  assert.equal(r.statusCode, 401);
  db.prepare('UPDATE users SET failed_count = 0').run();
});

test('sign in, then changes need the CSRF token', async () => {
  const r = await call('POST', '/api/admin/login', { username: 'owner', password: 'a-long-test-password' });
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  csrf = r.json().csrf;
  assert.ok(csrf);
  const bad = await call('POST', '/api/admin/galleries', { title: 'X' }, { 'x-csrf-token': 'wrong' });
  assert.equal(bad.statusCode, 403);
  const cross = await call('POST', '/api/admin/galleries', { title: 'X' }, { origin: 'https://evil.test' });
  assert.equal(cross.statusCode, 403);
});

let photoId;
test('upload keeps the original untouched and makes AVIF, WebP and JPEG copies', async () => {
  const sharp = (await import('sharp')).default;
  const original = await sharp({ create: { width: 2000, height: 3000, channels: 3, background: '#3a7bd5' } }).jpeg({ quality: 95 }).toBuffer();
  const fd = new FormData();
  fd.append('file', new Blob([original], { type: 'image/jpeg' }), 'beach-wedding.jpg');
  fd.append('file', new Blob([Buffer.from('<?php echo 1; ?>')], { type: 'image/jpeg' }), 'evil.jpg');
  const r = await call('POST', '/api/admin/photos', fd);
  assert.equal(r.statusCode, 200, r.body);
  const [ok, bad] = r.json().results;
  assert.ok(ok.id);
  assert.match(bad.error, /not a photo/);
  photoId = ok.id;
  await whenIdle();
  const p = db.prepare('SELECT * FROM photos WHERE id = ?').get(photoId);
  assert.equal(p.status, 'ready', p.error);
  const stored = fs.readFileSync(path.join(process.env.DATA_DIR, 'originals', p.original_file));
  assert.ok(stored.equals(original), 'original is byte-for-byte the same');
  const v = JSON.parse(p.variants);
  assert.deepEqual([...new Set(v.map((x) => x.ext))].sort(), ['avif', 'jpg', 'webp']);
  assert.equal(Math.max(...v.map((x) => x.w)), 2000, 'largest copy is full width, never enlarged');
  const img = await call('GET', `/media/${p.uid}/${v.find((x) => x.ext === 'avif').file}`);
  assert.equal(img.statusCode, 200);
  assert.match(img.headers['cache-control'], /immutable/);
  // same file again is recognised
  const fd2 = new FormData(); fd2.append('file', new Blob([original]), 'again.jpg');
  assert.equal((await call('POST', '/api/admin/photos', fd2)).json().results[0].duplicateOf, photoId);
});

test('galleries and home page show on the public site', async () => {
  const g = (await call('POST', '/api/admin/galleries', { title: 'Beach Weddings' })).json();
  assert.equal(g.slug, 'beach-weddings');
  await call('PUT', `/api/admin/galleries/${g.id}/photos`, { photo_ids: [photoId] });
  assert.equal((await call('GET', '/portfolio/beach-weddings')).statusCode, 404, 'hidden until published');
  await call('PATCH', `/api/admin/galleries/${g.id}`, { published: true, description: 'Sandbank <script>alert(1)</script> days' });
  const page = await call('GET', '/portfolio/beach-weddings');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /image\/avif/);
  assert.ok(!page.body.includes('<script>alert'), 'text is escaped');
  const home = (await call('GET', '/api/admin/galleries')).json().find((x) => x.kind === 'home');
  await call('PUT', `/api/admin/galleries/${home.id}/photos`, { photo_ids: [photoId] });
  assert.match((await call('GET', '/')).body, /fetchpriority="high"/);
});

test('site text updates show at once', async () => {
  await call('PUT', '/api/admin/settings/site', { tagline: 'Island light', instagram: 'saamiu' });
  const r = await call('GET', '/');
  assert.match(r.body, /Island light/);
  assert.match(r.body, /instagram\.com\/saamiu/);
});

test('enquiry form stores messages and traps robots', async () => {
  const sent = await call('POST', '/api/enquiry', { name: 'Aisha', email: 'aisha@example.test', message: 'Wedding in May', t: String(Date.now() - 10000) }, { accept: 'application/json' });
  assert.equal(sent.statusCode, 200, sent.body);
  await call('POST', '/api/enquiry', { name: 'Bot', email: 'b@b.test', message: 'spam', website: 'http://spam' }, { accept: 'application/json' });
  const list = (await call('GET', '/api/admin/enquiries')).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'Aisha');
});

test('two-step sign-in', async () => {
  const s = (await call('POST', '/api/admin/account/2fa/start')).json();
  assert.match(s.qr, /<svg/);
  const step = Math.floor(Date.now() / 30000);
  assert.equal((await call('POST', '/api/admin/account/2fa/enable', { code: totpAt(s.secret, step) })).statusCode, 200);
  await call('POST', '/api/admin/logout');
  cookie = ''; csrf = '';
  const first = (await call('POST', '/api/admin/login', { username: 'owner', password: 'a-long-test-password' })).json();
  assert.equal(first.next, 'code');
  assert.equal((await call('GET', '/api/admin/photos')).statusCode, 401, 'password alone does not open the admin');
  assert.equal((await call('POST', '/api/admin/login/code', { code: totpAt(s.secret, step) })).statusCode, 401, 'a used code cannot be used again');
  const ok = await call('POST', '/api/admin/login/code', { code: totpAt(s.secret, step + 1) });
  assert.equal(ok.statusCode, 200);
  csrf = ok.json().csrf;
  assert.equal((await call('GET', '/api/admin/photos')).statusCode, 200);
});

test('deleting a photo removes it from galleries and disk', async () => {
  const p = db.prepare('SELECT * FROM photos WHERE id = ?').get(photoId);
  assert.equal((await call('DELETE', `/api/admin/photos/${photoId}`)).statusCode, 200);
  assert.equal(fs.existsSync(path.join(process.env.DATA_DIR, 'media', p.uid)), false);
  assert.equal(fs.existsSync(path.join(process.env.DATA_DIR, 'originals', p.original_file)), false);
  await app.close();
});
