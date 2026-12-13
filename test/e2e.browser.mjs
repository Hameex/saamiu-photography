// Full browser test against a running local copy (npm run dev). Set SETUP_CODE to the same value as in .dev.vars. Never use the local test value on the live site.
// Needs: npm i -D playwright @sparticuz/chromium, then: node test/e2e.browser.mjs
// It expects a fresh local database (remove the .wrangler folder first) and the sample photos in samples/.
import { chromium } from 'playwright';
import sc from '@sparticuz/chromium';
import crypto from 'node:crypto';
import fs from 'node:fs';
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const CODE = process.env.SETUP_CODE || 'local-test-only';
const SAMPLES = new URL('../samples', import.meta.url).pathname;
const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok', m); };
const b = await chromium.launch({ executablePath: await sc.executablePath(), args: sc.args.filter((a) => !a.includes('single-process')), headless: true });
const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(`${BASE}/admin`);
await page.waitForSelector('#sc', { timeout: 15000 });
ok(true, 'setup form shows when no admin exists');
await page.fill('#sc', 'wrong-code'); await page.fill('#u', 'hassan'); await page.fill('#p', 'blue lagoon at sunrise'); await page.fill('#p2', 'blue lagoon at sunrise');
await page.click('button[type=submit]');
await page.waitForSelector('.err:not([hidden])');
ok((await page.textContent('.err')).includes('setup code'), 'wrong setup code refused');
await page.fill('#sc', CODE);
await page.click('button[type=submit]');
await page.waitForSelector('#lib', { timeout: 30000 });
ok(true, 'account made and signed in');

const files = fs.readdirSync(SAMPLES).filter((f) => f.endsWith('.jpg')).slice(0, 6).map((f) => `${SAMPLES}/${f}`);
const t0 = Date.now();
await page.setInputFiles('#files', files);
await page.waitForFunction((n) => [...document.querySelectorAll('.uploads li')].filter((li) => /Done|Already|err/.test(li.children[1].textContent + li.children[1].className)).length >= n, files.length, { timeout: 180000 });
const notes = await page.$$eval('.uploads li', (lis) => lis.map((li) => li.children[1].textContent));
console.log('upload notes', notes, `${((Date.now() - t0) / 1000).toFixed(1)} s`);
ok(notes.every((n) => n === 'Done'), 'all photos uploaded');

const api = (method, url, body) => page.evaluate(async ([method, url, body]) => {
  const me = await (await fetch('/api/admin/me')).json();
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}, [method, url, body]);
const photos = (await api('GET', '/api/admin/photos')).json;
ok(photos.length === files.length && photos.every((p) => p.status === 'ready'), `${photos.length} photos ready`);
const p0 = photos[0];
ok(p0.copies >= 2 && p0.thumb && p0.full, `copies made: ${p0.copies} files, ${(p0.copies_bytes / 1048576).toFixed(1)} MB`);
console.log('photo', p0.width, 'x', p0.height, p0.color, p0.lqip.slice(0, 30));

await page.setInputFiles('#files', [files[0]]);
await page.waitForFunction(() => [...document.querySelectorAll('.uploads li')].some((li) => li.children[1].textContent.includes('Already')), null, { timeout: 30000 });
ok(true, 'duplicate noticed');

const galleries = (await api('GET', '/api/admin/galleries')).json;
const home = galleries.find((g) => g.kind === 'home');
await api('PUT', `/api/admin/galleries/${home.id}/photos`, { photo_ids: photos.map((p) => p.id) });
const g = (await api('POST', '/api/admin/galleries', { title: 'Weddings' })).json;
await api('PUT', `/api/admin/galleries/${g.id}/photos`, { photo_ids: photos.slice(0, 3).map((p) => p.id) });
await api('PATCH', `/api/admin/galleries/${g.id}`, { published: true, description: 'Barefoot weddings on the sand.' });
await api('PUT', '/api/admin/settings/site', { email: 'hello@example.com', instagram: 'saamiu' });

const pub = await ctx.newPage();
pub.on('pageerror', (e) => errors.push(e.message));
await pub.goto(`${BASE}/`);
const imgs = await pub.$$eval('.wall img', (els) => els.map((e) => e.src));
ok(imgs.length === photos.length, `home wall shows ${imgs.length} photos`);
await pub.waitForFunction(() => [...document.querySelectorAll('.wall img')].slice(0, 4).every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 });
const first = await pub.$eval('.wall img', (e) => e.currentSrc);
ok(/\/media\/[\w-]+\/\d+-[0-9a-f]{10}\.(webp|jpg)$/.test(first), `wall image loads from storage: ${first.split('/').pop()}`);
const mediaRes = await pub.request.get(first);
ok(mediaRes.status() === 200 && /immutable/.test(mediaRes.headers()['cache-control']), 'photo cached for a year');
await pub.click('.wall a');
await pub.waitForSelector('dialog.viewer[open]');
ok(true, 'full-screen viewer opens');
await pub.keyboard.press('Escape');
await pub.goto(`${BASE}/portfolio`);
ok((await pub.textContent('.tiles')).includes('Weddings'), 'portfolio lists the gallery');
await pub.goto(`${BASE}/portfolio/weddings`);
ok((await pub.$$('.wall li')).length === 3 && (await pub.textContent('.intro')).includes('Barefoot'), 'gallery page');
await pub.goto(`${BASE}/contact`);
await pub.waitForTimeout(2600);
await pub.fill('#f-name', 'Aisha'); await pub.fill('#f-email', 'aisha@example.com'); await pub.fill('#f-msg', 'Wedding in May on Maafushi.');
await pub.click('form.enquiry button[type=submit]');
await pub.waitForSelector('.sent:not([hidden])', { timeout: 10000 });
ok(true, 'enquiry sent');
const enq = (await api('GET', '/api/admin/enquiries')).json;
ok(enq.length === 1 && enq[0].name === 'Aisha', 'enquiry arrives in the admin');
const headRes = await pub.request.get(`${BASE}/`);
ok(/default-src 'self'/.test(headRes.headers()['content-security-policy'] || ''), 'security headers on pages');
ok((await (await pub.request.get(`${BASE}/sitemap.xml`)).text()).includes('/portfolio/weddings'), 'sitemap');
ok((await pub.request.get(`${BASE}/nope`)).status() === 404, '404 page');

await page.goto(`${BASE}/admin/photos`);
await page.waitForSelector('#lib .thumb');
await page.click('#lib .thumb');
await page.waitForSelector('dialog.panel [data-redo]');
await page.click('dialog.panel [data-redo]');
await page.waitForSelector('dialog.panel', { state: 'detached', timeout: 60000 });
const after = (await api('GET', '/api/admin/photos')).json.find((p) => p.id === photos[0].id);
ok(after.status === 'ready' && after.copies === p0.copies, 'remake copies works');

const noCsrf = await page.evaluate(async () => (await fetch('/api/admin/galleries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"title":"x"}' })).status);
ok(noCsrf === 403, 'change without CSRF token refused');
const anon = await b.newContext();
const ap = await anon.newPage();
const r401 = await ap.request.get(`${BASE}/api/admin/photos`);
ok(r401.status() === 401, 'signed-out API refused');
const setupAgain = await ap.request.post(`${BASE}/api/admin/setup`, { data: { code: CODE, username: 'x2x', key: 'a'.repeat(64) } });
ok(setupAgain.status() === 403, 'setup closed once an admin exists');

const start = await api('POST', '/api/admin/account/2fa/start');
ok(start.json.qr.startsWith('<svg'), 'QR code made');
const totp = (secret, step) => {
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, v = 0; const out = [];
  for (const c of secret) { v = (v << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', Buffer.from(out)).update(msg).digest(); const o = h[h.length - 1] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
};
const step = Math.floor(Date.now() / 30000);
ok((await api('POST', '/api/admin/account/2fa/enable', { code: totp(start.json.secret, step) })).status === 200, '2FA turned on');
await ap.goto(`${BASE}/admin`);
await ap.waitForSelector('#u');
await ap.fill('#u', 'Hassan'); await ap.fill('#p', 'blue lagoon at sunrise');
await ap.click('button[type=submit]');
await ap.waitForSelector('#c:visible', { timeout: 15000 });
await ap.fill('#c', totp(start.json.secret, step + 1));
await ap.click('button[type=submit]');
await ap.waitForSelector('nav.side', { timeout: 15000 });
ok(true, 'sign-in with password and code works (username any case)');
const ctx3 = await b.newContext(); const p3 = await ctx3.newPage();
await p3.goto(`${BASE}/admin`); await p3.waitForSelector('#u');
await p3.fill('#u', 'hassan'); await p3.fill('#p', 'wrong password here'); await p3.click('button[type=submit]');
await p3.waitForSelector('.err:not([hidden])');
ok((await p3.textContent('form')).includes('not right'), 'wrong password refused');

const delId = photos.at(-1).id;
ok((await api('DELETE', `/api/admin/photos/${delId}`)).status === 200, 'photo deleted');
ok(errors.length === 0, `no page errors ${errors.join(' | ')}`);
await pub.goto(`${BASE}/`);
await pub.waitForTimeout(1500);
await pub.screenshot({ path: '/tmp/pw/home.png' });
await b.close();
