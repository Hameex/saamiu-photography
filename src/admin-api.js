// The admin's API: sign-in, photos (sized in the browser, stored in the photo databases), galleries, page text, enquiries, security.
import QRCode from 'qrcode';
import { one, all, run, stmt, batch, audit, auditStmt, getSettings, saveSettingStmt, bumpVersionStmt, DEFAULT_SETTINGS, rateLimit } from './db.js';
import * as A from './auth.js';
import { pictureData } from './render.js';

const HttpError = (status, message) => Object.assign(new Error(message), { status });
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const slugify = (s) => str(s, 200).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });

export const LIMITS = { originalBytes: 50 * 1024 * 1024, copyBytes: 40 * 1024 * 1024, maxSide: 20000, maxCopies: 24 };
const FILE_RE = /^(\d{2,5})-([0-9a-f]{10})\.(webp|jpg)$/;
const ORIGINAL_TYPES = {
  'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp', 'image/avif': 'avif', 'image/heic': 'heic', 'image/heif': 'heif', 'image/tiff': 'tiff',
};

function photoOut(p) {
  const out = { id: p.id, alt: p.alt, caption: p.caption, width: p.width, height: p.height, bytes: p.bytes, format: p.format,
    original_name: p.original_name, status: p.status, error: p.error, color: p.color, lqip: p.lqip, created_at: p.created_at };
  if (p.status === 'uploading' && Date.now() - Date.parse(`${p.updated_at.replace(' ', 'T')}Z`) > 3_600_000) out.status = 'failed', out.error = 'The upload did not finish.';
  const v = JSON.parse(p.variants || '[]');
  if (v.length) {
    const jpg = v.filter((x) => x.ext === 'jpg').sort((a, b) => a.w - b.w);
    const thumb = jpg.find((x) => x.w >= 480) || jpg[0];
    if (thumb) out.thumb = `/media/${p.uid}/${thumb.file}`;
    out.full = pictureData({ ...p, variants: v }).full;
    out.copies = v.length;
    out.copies_bytes = v.reduce((s, x) => s + x.bytes, 0);
  }
  return out;
}

/** Checks the first bytes of an upload, so only real image files are stored. */
function sniff(bytes) {
  const b = bytes, s = (i, n) => String.fromCharCode(...b.slice(i, i + n));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b[0] === 0x89 && s(1, 3) === 'PNG') return 'png';
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return 'webp';
  if (s(0, 4) === 'II*\0' || s(0, 4) === 'MM\0*') return 'tiff';
  if (s(4, 4) === 'ftyp') { const brand = s(8, 4); return /avi[fs]/.test(brand) ? 'avif' : 'heic'; }
  return '';
}
/** Streams the request body to photo storage without holding it in memory, checking its type and size on the way. */
async function streamToR2(env, req, key, { maxBytes, sha256, accept, contentType }) {
  const len = Number(req.headers.get('content-length'));
  if (!Number.isFinite(len) || len <= 0) throw HttpError(411, 'The upload has no size.');
  if (len > maxBytes) throw HttpError(413, 'That file is too large.');
  if (!req.body) throw HttpError(400, 'The upload is empty.');
  let head = new Uint8Array(0), checked = false, seen = 0;
  const check = new TransformStream({
    transform(chunk, ctrl) {
      seen += chunk.byteLength;
      if (seen > len) throw HttpError(413, 'That file is too large.');
      if (!checked) {
        const merged = new Uint8Array(head.length + chunk.length); merged.set(head); merged.set(chunk, head.length); head = merged;
        if (head.length >= 16 || seen >= len) {
          checked = true;
          if (!accept(sniff(head))) throw HttpError(415, 'That file is not a photo this site can use.');
        }
      }
      ctrl.enqueue(chunk);
    },
  });
  const fixed = new FixedLengthStream(len);
  const piping = req.body.pipeThrough(check).pipeTo(fixed.writable);
  const [obj] = await Promise.all([
    env.BUCKET.put(key, fixed.readable, { sha256, httpMetadata: { contentType, cacheControl: 'public, max-age=31536000, immutable' } }),
    piping,
  ]).catch((e) => { throw e.status ? e : HttpError(400, 'The upload did not arrive whole. Please try again.'); });
  return obj;
}

async function deletePrefix(env, prefix) {
  let cursor;
  do {
    const list = await env.BUCKET.list({ prefix, cursor });
    if (list.objects.length) await env.BUCKET.delete(list.objects.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
}

function validCopies(list) {
  if (!Array.isArray(list) || !list.length || list.length > LIMITS.maxCopies) throw HttpError(400, 'The photo copies are missing.');
  const out = [], seen = new Set();
  for (const v of list) {
    const file = str(v?.file, 40), m = file.match(FILE_RE);
    const w = Number(v?.w), h = Number(v?.h), bytes = Number(v?.bytes), sha = str(v?.sha256, 64);
    if (!m || Number(m[1]) !== w || m[3] !== v.ext || !/^[0-9a-f]{64}$/.test(sha) || sha.slice(0, 10) !== m[2]
      || !Number.isInteger(w) || !Number.isInteger(h) || w < 16 || h < 16 || w > 8000 || h > 20000
      || !Number.isInteger(bytes) || bytes < 100 || bytes > LIMITS.copyBytes || seen.has(file)) throw HttpError(400, 'A photo copy is not right.');
    seen.add(file);
    out.push({ w, h, ext: m[3], file, bytes, sha256: sha });
  }
  if (!out.some((x) => x.ext === 'jpg')) throw HttpError(400, 'Each photo needs JPEG copies.');
  return out;
}

export async function adminApi(req, env, ctx, { url, secure, ip, base }) {
  const route = url.pathname.slice('/api/admin'.length);
  const method = req.method;
  const reading = method === 'GET' || method === 'HEAD';
  const reqCtx = { ip, ua: (req.headers.get('user-agent') || '').slice(0, 200) };

  // Changes must come from this site itself.
  if (!reading) {
    const origin = req.headers.get('origin');
    if (origin && origin !== url.origin) throw HttpError(403, 'Request blocked.');
    const site = req.headers.get('sec-fetch-site');
    if (site && !['same-origin', 'none'].includes(site)) throw HttpError(403, 'Request blocked.');
  }
  const body = async () => {
    if ((req.headers.get('content-type') || '').includes('application/json')) {
      const text = await req.text();
      if (text.length > 200_000) throw HttpError(413, 'That is too much at once.');
      try { return JSON.parse(text || '{}') || {}; } catch { throw HttpError(400, 'The request could not be read.'); }
    }
    return {};
  };
  const limit = async (name, max, sec) => { if (!(await rateLimit(env, `${name}:${ip}`, max, sec))) throw HttpError(429, 'Too many tries. Please wait a few minutes.'); };
  const cookie = (token, age) => ({ 'Set-Cookie': A.sessionCookie(token, age, secure) });
  const fullAge = A.SESSION.absoluteHours * 3600;

  // ---------- open routes ----------
  if (route === '/setup-state' && reading) {
    const n = (await one(env, 'SELECT COUNT(*) n FROM users')).n;
    return json({ has_admin: n > 0, setup_ready: !!env.SETUP_CODE });
  }
  if (route === '/setup' && method === 'POST') {
    await limit('setup', 10, 900);
    const b = await body();
    if ((await one(env, 'SELECT COUNT(*) n FROM users')).n > 0) throw HttpError(403, 'The admin account already exists.');
    if (!env.SETUP_CODE) throw HttpError(403, 'Add a SETUP_CODE secret in Cloudflare first.');
    if (!A.sameText(str(b.code, 200), env.SETUP_CODE)) { await audit(env, null, 'setup_failed', '', ip); throw HttpError(403, 'That setup code is not right.'); }
    const username = str(b.username, 60);
    if (!/^[\w.@-]{3,60}$/.test(username)) throw HttpError(400, 'Use 3 to 60 letters, numbers, dots or dashes for the username.');
    if (!A.isKey(b.key)) throw HttpError(400, 'The password could not be read.');
    const r = await run(env, 'INSERT INTO users(username, pass_hash) VALUES (?, ?)', username, await A.hashKey(b.key));
    const userId = r.meta.last_row_id;
    await audit(env, userId, 'setup', username, ip);
    const { token, csrf } = await A.createSession(env, userId, 'full', reqCtx);
    return json({ next: 'done', csrf }, 200, cookie(token, fullAge));
  }
  if (route === '/login' && method === 'POST') {
    await limit('login', 10, 900);
    const b = await body();
    const r = await A.attemptPassword(env, b.username, b.key, ip);
    if (!r.ok) throw HttpError(401, r.locked ? `Too many tries. Try again in ${r.locked} minutes.` : 'That username or password is not right.');
    const stage = r.user.totp_enabled ? 'code' : 'full';
    const { token, csrf } = await A.createSession(env, r.user.id, stage, reqCtx);
    if (stage === 'full') await finishLogin(r.user.id);
    return json({ next: stage === 'code' ? 'code' : 'done', csrf: stage === 'full' ? csrf : undefined }, 200, cookie(token, stage === 'full' ? fullAge : 600));
  }
  if (route === '/login/code' && method === 'POST') {
    await limit('login', 10, 900);
    const s = await A.readSession(env, req, secure);
    if (!s || s.stage !== 'code') throw HttpError(401, 'Start again with your username and password.');
    const b = await body();
    const user = await one(env, 'SELECT * FROM users WHERE id = ?', s.user_id);
    if (user.locked_until > Date.now()) throw HttpError(401, 'Too many tries. Please wait and start again.');
    const step = await A.checkTotp(user.totp_secret, str(b.code, 10), user.totp_last_step);
    if (!step) {
      const lock = await A.recordFailure(env, user, 'code_failed', ip);
      if (lock) { await A.destroySession(env, s.token); throw HttpError(401, `Too many tries. Try again in ${lock} minutes.`); }
      throw HttpError(401, 'That code is not right. Use the newest code from your authenticator app.');
    }
    await run(env, 'UPDATE users SET totp_last_step = ?, failed_count = 0 WHERE id = ?', step, user.id);
    await A.destroySession(env, s.token); // a new session id after sign-in
    const { token, csrf } = await A.createSession(env, user.id, 'full', reqCtx);
    await finishLogin(user.id);
    return json({ next: 'done', csrf }, 200, cookie(token, fullAge));
  }
  async function finishLogin(userId) {
    await batch(env, [
      stmt(env, "UPDATE users SET last_login = datetime('now') WHERE id = ?", userId),
      auditStmt(env, userId, 'login', '', ip),
      stmt(env, 'DELETE FROM sessions WHERE last_seen < ?', Date.now() - A.SESSION.absoluteHours * 3_600_000),
      stmt(env, 'DELETE FROM rate_limits WHERE reset_at < ?', Date.now()),
    ]);
  }

  // ---------- everything else needs a full session, and changes need the CSRF token ----------
  const session = await A.readSession(env, req, secure);
  if (!session || session.stage !== 'full') throw HttpError(401, 'Please sign in.');
  if (!reading && !A.sameText(req.headers.get('x-csrf-token') || '', session.csrf)) throw HttpError(403, 'Your session has expired. Reload the page.');
  const uid = session.user_id;
  const changed = () => bumpVersionStmt(env).run(); // the public pages show changes straight away

  let m;
  const id = (i = 1) => Number(m[i]);

  if (route === '/logout' && method === 'POST') {
    await A.destroySession(env, session.token);
    return json({ ok: true }, 200, cookie('', 0));
  }
  if (route === '/me' && reading) {
    const [u, p, g, e, up] = await batch(env, [
      stmt(env, 'SELECT id, username, totp_enabled, last_login FROM users WHERE id = ?', uid),
      stmt(env, 'SELECT COUNT(*) n FROM photos'),
      stmt(env, "SELECT COUNT(*) n FROM galleries WHERE kind = 'gallery'"),
      stmt(env, 'SELECT COUNT(*) n FROM enquiries WHERE is_read = 0'),
      stmt(env, "SELECT COUNT(*) n FROM photos WHERE status = 'uploading'"),
    ]);
    return json({ user: u.results[0], csrf: session.csrf, site_url: base,
      counts: { photos: p.results[0].n, galleries: g.results[0].n, unread: e.results[0].n, processing: up.results[0].n } });
  }

  // ---------- photos ----------
  if (route === '/photos' && reading) {
    const [rows, uses] = await batch(env, [
      stmt(env, 'SELECT * FROM photos ORDER BY id DESC'),
      stmt(env, 'SELECT gp.photo_id, g.title, g.kind FROM gallery_photos gp JOIN galleries g ON g.id = gp.gallery_id'),
    ]);
    return json(rows.results.map((p) => ({ ...photoOut(p), in: uses.results.filter((x) => x.photo_id === p.id).map((x) => (x.kind === 'home' ? 'Home page' : x.title)) })));
  }

  // Before any work: is this exact file already in the library?
  if (route === '/photos/check' && method === 'POST') {
    const hash = str((await body()).hash, 64);
    if (!/^[0-9a-f]{64}$/.test(hash)) throw HttpError(400, 'The photo could not be checked.');
    const dup = await one(env, "SELECT id FROM photos WHERE hash = ? AND status = 'ready'", hash);
    return json({ duplicateOf: dup ? dup.id : null });
  }
  // Step 1 of an upload: the browser has already made the sized copies and says what it will send.
  if (route === '/photos/start' && method === 'POST') {
    const b = await body();
    const copies = validCopies(b.variants);
    const color = /^#[0-9a-f]{6}$/i.test(b.color) ? b.color : '#d8d8d8';
    const lqip = typeof b.lqip === 'string' && b.lqip.length < 4000 && /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(b.lqip) ? b.lqip : '';
    if (b.photo_id) { // new copies for a photo already in the library
      const p = await one(env, 'SELECT * FROM photos WHERE id = ?', Number(b.photo_id));
      if (!p) throw HttpError(404, 'Photo not found.');
      await run(env, "UPDATE photos SET pending = ?, color = ?, lqip = ?, updated_at = datetime('now') WHERE id = ?", JSON.stringify(copies), color, lqip || p.lqip, p.id);
      return json({ id: p.id, uid: p.uid, need_original: false });
    }
    const hash = str(b.hash, 64), type = str(b.type, 40), name = str(b.name, 200).replace(/[\u0000-\u001f/\\]+/g, '_') || 'photo';
    const width = Number(b.width), height = Number(b.height), bytes = Number(b.bytes);
    if (!/^[0-9a-f]{64}$/.test(hash)) throw HttpError(400, 'The photo could not be checked.');
    if (![width, height].every((n) => Number.isInteger(n) && n >= 16 && n <= LIMITS.maxSide)) throw HttpError(400, 'The photo size could not be read.');
    if (!Number.isInteger(bytes) || bytes < 100 || bytes > LIMITS.originalBytes) throw HttpError(413, `Photos can be up to ${LIMITS.originalBytes / 1048576} MB.`);
    const dup = await one(env, "SELECT id FROM photos WHERE hash = ? AND status = 'ready'", hash);
    if (dup) return json({ duplicateOf: dup.id });
    const format = ORIGINAL_TYPES[type] || (/\.(heic|heif)$/i.test(name) ? 'heic' : /\.tiff?$/i.test(name) ? 'tiff' : 'jpeg');
    const photoUid = A.randomToken(12);
    const key = `originals/${photoUid}/${name.replace(/[^\w.\- ]+/g, '_').slice(0, 120)}`;
    const r = await run(env, 'INSERT INTO photos(uid, original_name, original_key, format, width, height, bytes, hash, color, lqip, pending) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      photoUid, name, key, format, width, height, bytes, hash, color, lqip, JSON.stringify(copies));
    return json({ id: r.meta.last_row_id, uid: photoUid, need_original: true });
  }
  // Step 2: the untouched original goes to photo storage, checked against the hash the browser worked out.
  if ((m = route.match(/^\/photos\/(\d+)\/original$/)) && method === 'PUT') {
    const p = await one(env, 'SELECT * FROM photos WHERE id = ?', id());
    if (!p || p.status !== 'uploading') throw HttpError(404, 'Photo not found.');
    if (Number(req.headers.get('content-length')) !== p.bytes) throw HttpError(400, 'The file size does not match.');
    await streamToR2(env, req, p.original_key, { maxBytes: LIMITS.originalBytes, sha256: p.hash, accept: (t) => !!t,
      contentType: Object.keys(ORIGINAL_TYPES).find((k) => ORIGINAL_TYPES[k] === p.format) || 'application/octet-stream' });
    return json({ ok: true });
  }
  // Step 3: each sized copy, checked against its declared hash.
  if ((m = route.match(/^\/photos\/(\d+)\/media\/([^/]+)$/)) && method === 'PUT') {
    const p = await one(env, 'SELECT id, uid, pending FROM photos WHERE id = ?', id());
    if (!p) throw HttpError(404, 'Photo not found.');
    const copy = JSON.parse(p.pending || '[]').find((x) => x.file === m[2]);
    if (!copy) throw HttpError(400, 'That copy was not expected.');
    if (Number(req.headers.get('content-length')) !== copy.bytes) throw HttpError(400, 'The copy size does not match.');
    await streamToR2(env, req, `media/${p.uid}/${copy.file}`, { maxBytes: LIMITS.copyBytes, sha256: copy.sha256,
      accept: (t) => t === (copy.ext === 'jpg' ? 'jpeg' : 'webp'), contentType: copy.ext === 'jpg' ? 'image/jpeg' : 'image/webp' });
    return json({ ok: true });
  }
  // Step 4: once everything is stored, the photo goes live.
  if ((m = route.match(/^\/photos\/(\d+)\/finish$/)) && method === 'POST') {
    const p = await one(env, 'SELECT * FROM photos WHERE id = ?', id());
    if (!p) throw HttpError(404, 'Photo not found.');
    const pending = JSON.parse(p.pending || '[]');
    if (!pending.length) throw HttpError(400, 'Nothing is waiting for this photo.');
    const keys = pending.map((x) => `media/${p.uid}/${x.file}`);
    if (p.status === 'uploading') keys.push(p.original_key);
    const heads = await Promise.all(keys.map((k) => env.BUCKET.head(k)));
    if (heads.some((h) => !h)) throw HttpError(400, 'Some parts of the upload are missing. Please try again.');
    const variants = pending.map(({ sha256, ...rest }) => rest);
    const keep = new Set(pending.map((x) => x.file));
    const old = JSON.parse(p.variants || '[]').filter((x) => !keep.has(x.file)).map((x) => `media/${p.uid}/${x.file}`);
    await batch(env, [
      stmt(env, "UPDATE photos SET variants = ?, pending = '[]', status = 'ready', error = '', updated_at = datetime('now') WHERE id = ?", JSON.stringify(variants), p.id),
      auditStmt(env, uid, p.status === 'uploading' ? 'photo_upload' : 'photo_redo', p.original_name, ip),
      bumpVersionStmt(env),
    ]);
    if (old.length) ctx.waitUntil(env.BUCKET.delete(old));
    return json(photoOut(await one(env, 'SELECT * FROM photos WHERE id = ?', p.id)));
  }
  if ((m = route.match(/^\/photos\/(\d+)$/)) && method === 'PATCH') {
    const p = await one(env, 'SELECT id FROM photos WHERE id = ?', id());
    if (!p) throw HttpError(404, 'Photo not found.');
    const b = await body();
    const list = [];
    if ('alt' in b) list.push(stmt(env, "UPDATE photos SET alt = ?, updated_at = datetime('now') WHERE id = ?", str(b.alt, 300), p.id));
    if ('caption' in b) list.push(stmt(env, "UPDATE photos SET caption = ?, updated_at = datetime('now') WHERE id = ?", str(b.caption, 300), p.id));
    await batch(env, [...list, bumpVersionStmt(env)]);
    return json(photoOut(await one(env, 'SELECT * FROM photos WHERE id = ?', p.id)));
  }
  if ((m = route.match(/^\/photos\/(\d+)$/)) && method === 'DELETE') {
    const p = await one(env, 'SELECT * FROM photos WHERE id = ?', id());
    if (!p) throw HttpError(404, 'Photo not found.');
    const about = (await getSettings(env)).about;
    await batch(env, [
      stmt(env, 'UPDATE galleries SET cover_photo_id = NULL WHERE cover_photo_id = ?', p.id),
      stmt(env, 'DELETE FROM gallery_photos WHERE photo_id = ?', p.id),
      stmt(env, 'DELETE FROM photos WHERE id = ?', p.id),
      ...(about.photo_id === p.id ? [saveSettingStmt(env, 'about', { ...about, photo_id: null })] : []),
      auditStmt(env, uid, 'photo_delete', p.original_name, ip),
      bumpVersionStmt(env),
    ]);
    ctx.waitUntil(Promise.all([deletePrefix(env, `media/${p.uid}/`), deletePrefix(env, `originals/${p.uid}/`)]));
    return json({ ok: true });
  }
  if ((m = route.match(/^\/photos\/(\d+)\/original$/)) && reading) {
    const p = await one(env, 'SELECT * FROM photos WHERE id = ?', id());
    if (!p) throw HttpError(404, 'Photo not found.');
    const obj = await env.BUCKET.get(p.original_key);
    if (!obj) throw HttpError(404, 'The original file is missing.');
    const safe = p.original_name.replace(/[^\w.\- ]+/g, '_');
    return new Response(obj.body, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(obj.size),
      'Content-Disposition': `attachment; filename="${safe}"` } });
  }

  // ---------- galleries ----------
  const galleryOut = async (g) => ({ ...g, published: !!g.published,
    photo_ids: (await all(env, 'SELECT photo_id FROM gallery_photos WHERE gallery_id = ? ORDER BY position, photo_id', g.id)).map((r) => r.photo_id) });
  async function uniqueSlug(baseSlug, exceptId = 0) {
    let slug = baseSlug || 'gallery', n = 2;
    while (slug === 'home' || (await one(env, 'SELECT id FROM galleries WHERE slug = ? AND id != ?', slug, exceptId))) slug = `${baseSlug || 'gallery'}-${n++}`;
    return slug;
  }
  if (route === '/galleries' && reading) {
    const [gs, gp] = await batch(env, [
      stmt(env, "SELECT * FROM galleries ORDER BY kind = 'home' DESC, position, id"),
      stmt(env, 'SELECT gallery_id, photo_id FROM gallery_photos ORDER BY position, photo_id'),
    ]);
    return json(gs.results.map((g) => ({ ...g, published: !!g.published, photo_ids: gp.results.filter((x) => x.gallery_id === g.id).map((x) => x.photo_id) })));
  }
  if (route === '/galleries' && method === 'POST') {
    const title = str((await body()).title, 120);
    if (!title) throw HttpError(400, 'Give the gallery a name.');
    const pos = (await one(env, "SELECT COALESCE(MAX(position), 0) + 1 p FROM galleries WHERE kind = 'gallery'")).p;
    const r = await run(env, 'INSERT INTO galleries(title, slug, position) VALUES (?,?,?)', title, await uniqueSlug(slugify(title)), pos);
    await audit(env, uid, 'gallery_create', title, ip);
    return json(await galleryOut(await one(env, 'SELECT * FROM galleries WHERE id = ?', r.meta.last_row_id)));
  }
  if ((m = route.match(/^\/galleries\/(\d+)$/)) && method === 'PATCH') {
    const g = await one(env, 'SELECT * FROM galleries WHERE id = ?', id());
    if (!g) throw HttpError(404, 'Gallery not found.');
    const b = await body();
    const next = { ...g };
    if (g.kind === 'gallery') {
      if ('title' in b) { next.title = str(b.title, 120); if (!next.title) throw HttpError(400, 'Give the gallery a name.'); }
      if ('slug' in b) next.slug = await uniqueSlug(slugify(b.slug) || slugify(next.title), g.id);
      if ('description' in b) next.description = str(b.description, 2000);
      if ('published' in b) next.published = b.published ? 1 : 0;
      if ('cover_photo_id' in b) next.cover_photo_id = b.cover_photo_id ? Number(b.cover_photo_id) : null;
      if (next.cover_photo_id && !(await one(env, 'SELECT id FROM photos WHERE id = ?', next.cover_photo_id))) next.cover_photo_id = null;
    }
    await batch(env, [
      stmt(env, "UPDATE galleries SET title=?, slug=?, description=?, published=?, cover_photo_id=?, updated_at=datetime('now') WHERE id=?",
        next.title, next.slug, next.description, next.published, next.cover_photo_id, g.id),
      bumpVersionStmt(env),
    ]);
    return json(await galleryOut(await one(env, 'SELECT * FROM galleries WHERE id = ?', g.id)));
  }
  if ((m = route.match(/^\/galleries\/(\d+)\/photos$/)) && method === 'PUT') {
    const g = await one(env, 'SELECT * FROM galleries WHERE id = ?', id());
    if (!g) throw HttpError(404, 'Gallery not found.');
    const wanted = [...new Set(((await body()).photo_ids || []).map(Number).filter(Number.isInteger))].slice(0, 2000);
    const known = new Set((await all(env, 'SELECT id FROM photos')).map((r) => r.id));
    const ids = wanted.filter((x) => known.has(x));
    await batch(env, [
      stmt(env, 'DELETE FROM gallery_photos WHERE gallery_id = ?', g.id),
      ...ids.map((pid, i) => stmt(env, 'INSERT INTO gallery_photos(gallery_id, photo_id, position) VALUES (?,?,?)', g.id, pid, i)),
      bumpVersionStmt(env),
    ]);
    return json(await galleryOut(g));
  }
  if (route === '/galleries-order' && method === 'PUT') {
    const ids = ((await body()).ids || []).map(Number).filter(Number.isInteger).slice(0, 500);
    await batch(env, [...ids.map((gid, i) => stmt(env, "UPDATE galleries SET position = ? WHERE id = ? AND kind = 'gallery'", i + 1, gid)), bumpVersionStmt(env)]);
    return json({ ok: true });
  }
  if ((m = route.match(/^\/galleries\/(\d+)$/)) && method === 'DELETE') {
    const g = await one(env, "SELECT * FROM galleries WHERE id = ? AND kind = 'gallery'", id());
    if (!g) throw HttpError(404, 'Gallery not found.');
    await batch(env, [
      stmt(env, 'DELETE FROM gallery_photos WHERE gallery_id = ?', g.id),
      stmt(env, 'DELETE FROM galleries WHERE id = ?', g.id),
      auditStmt(env, uid, 'gallery_delete', g.title, ip),
      bumpVersionStmt(env),
    ]);
    return json({ ok: true });
  }

  // ---------- site text and settings ----------
  if (route === '/settings' && reading) return json(await getSettings(env));
  if ((m = route.match(/^\/settings\/(\w+)$/)) && method === 'PUT') {
    const key = m[1];
    if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw HttpError(404, 'Unknown settings.');
    const b = await body();
    const out = {};
    for (const [k, def] of Object.entries(DEFAULT_SETTINGS[key])) {
      if (!(k in b)) continue;
      if (Array.isArray(def)) out[k] = (Array.isArray(b[k]) ? b[k] : String(b[k]).split('\n')).map((x) => str(x, 60)).filter(Boolean).slice(0, 12);
      else if (k === 'photo_id') out[k] = b[k] ? Number(b[k]) : null;
      else out[k] = str(b[k], k === 'body' || k === 'intro' ? 6000 : 300);
    }
    if (key === 'site' && out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) throw HttpError(400, 'That email address does not look right.');
    if (key === 'site' && 'name' in out && !out.name) throw HttpError(400, 'The site needs a name.');
    const current = await getSettings(env);
    await batch(env, [saveSettingStmt(env, key, { ...current[key], ...out }), auditStmt(env, uid, 'settings', key, ip), bumpVersionStmt(env)]);
    return json(await getSettings(env));
  }

  // ---------- enquiries ----------
  if (route === '/enquiries' && reading) return json(await all(env, 'SELECT id, name, email, phone, kind, event_date, place, message, is_read, created_at FROM enquiries ORDER BY id DESC LIMIT 500'));
  if ((m = route.match(/^\/enquiries\/(\d+)$/)) && method === 'PATCH') {
    await run(env, 'UPDATE enquiries SET is_read = ? WHERE id = ?', (await body()).is_read ? 1 : 0, id());
    return json({ ok: true });
  }
  if ((m = route.match(/^\/enquiries\/(\d+)$/)) && method === 'DELETE') {
    await run(env, 'DELETE FROM enquiries WHERE id = ?', id());
    return json({ ok: true });
  }

  // ---------- account security ----------
  if (route === '/account/password' && method === 'POST') {
    await limit('pw', 10, 900);
    const b = await body();
    const u = await one(env, 'SELECT * FROM users WHERE id = ?', uid);
    if (!(await A.verifyKey(b.current, u.pass_hash))) throw HttpError(400, 'Your current password is not right.');
    if (!A.isKey(b.next)) throw HttpError(400, 'The new password could not be read.');
    await run(env, 'UPDATE users SET pass_hash = ? WHERE id = ?', await A.hashKey(b.next), u.id);
    await A.destroyUserSessions(env, u.id, session.token); // signs out every other device
    await audit(env, u.id, 'password_change', '', ip);
    return json({ ok: true });
  }
  if (route === '/account/2fa/start' && method === 'POST') {
    const u = await one(env, 'SELECT * FROM users WHERE id = ?', uid);
    if (u.totp_enabled) throw HttpError(400, 'Two-step sign-in is already on.');
    const secret = A.newTotpSecret();
    await run(env, 'UPDATE users SET totp_secret = ? WHERE id = ?', secret, u.id);
    const qr = await QRCode.toString(A.otpauthUrl(secret, u.username), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return json({ secret, qr });
  }
  if (route === '/account/2fa/enable' && method === 'POST') {
    const u = await one(env, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u.totp_secret) throw HttpError(400, 'Start the setup first.');
    const step = await A.checkTotp(u.totp_secret, str((await body()).code, 10));
    if (!step) throw HttpError(400, 'That code is not right. Check the time on your phone and try the newest code.');
    await run(env, 'UPDATE users SET totp_enabled = 1, totp_last_step = ? WHERE id = ?', step, u.id);
    await A.destroyUserSessions(env, u.id, session.token);
    await audit(env, u.id, '2fa_on', '', ip);
    return json({ ok: true });
  }
  if (route === '/account/2fa/disable' && method === 'POST') {
    await limit('pw', 10, 900);
    const b = await body();
    const u = await one(env, 'SELECT * FROM users WHERE id = ?', uid);
    if (!(await A.verifyKey(b.key, u.pass_hash))) throw HttpError(400, 'Your password is not right.');
    if (u.totp_enabled && !(await A.checkTotp(u.totp_secret, str(b.code, 10), u.totp_last_step))) throw HttpError(400, 'That code is not right.');
    await run(env, "UPDATE users SET totp_enabled = 0, totp_secret = '' WHERE id = ?", u.id);
    await audit(env, u.id, '2fa_off', '', ip);
    return json({ ok: true });
  }
  if (route === '/activity' && reading) return json(await all(env, 'SELECT action, detail, ip, at FROM audit_log ORDER BY id DESC LIMIT 100'));

  throw HttpError(404, 'Not found');
}
