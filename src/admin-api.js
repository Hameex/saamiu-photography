import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { db, getSettings, saveSetting, DEFAULT_SETTINGS, tx, audit } from './db.js';
import { config, paths } from './config.js';
import * as A from './auth.js';
import { saveOriginal, deletePhotoFiles, enqueue, queueLength, UploadError, pictureData } from './images.js';

const HttpError = (status, message) => Object.assign(new Error(message), { status });
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const slugify = (s) => str(s, 200).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

function photoOut(p) {
  const out = { id: p.id, alt: p.alt, caption: p.caption, width: p.width, height: p.height, bytes: p.bytes, format: p.format,
    original_name: p.original_name, status: p.status, error: p.error, color: p.color, lqip: p.lqip, created_at: p.created_at };
  if (p.status === 'ready') {
    const v = JSON.parse(p.variants);
    const jpg = v.filter((x) => x.ext === 'jpg').sort((a, b) => a.w - b.w);
    const thumb = jpg.find((x) => x.w >= 480) || jpg[0];
    out.thumb = `/media/${p.uid}/${thumb.file}`;
    out.full = pictureData(p).full;
    out.copies = v.length;
    out.copies_bytes = v.reduce((s, x) => s + x.bytes, 0);
  }
  return out;
}

export async function adminRoutes(app, { clearCache }) {
  // Every admin call needs a full session; changes also need the CSRF token and a same-site origin.
  const OPEN = new Set(['/api/admin/login', '/api/admin/login/code', '/api/admin/setup-state']);
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/admin/')) return;
    const route = req.url.split('?')[0];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      if (origin && new URL(origin).host !== host) throw HttpError(403, 'Request blocked.');
      if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw HttpError(403, 'Request blocked.');
    }
    if (OPEN.has(route)) return;
    const s = A.readSession(req);
    if (!s || s.stage !== 'full') throw HttpError(401, 'Please sign in.');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const sent = String(req.headers['x-csrf-token'] || '');
      if (sent.length !== s.csrf.length || !crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(s.csrf))) throw HttpError(403, 'Your session has expired. Reload the page.');
    }
    req.session = s;
  });
  // Any change clears the page cache, so the public site shows it straight away.
  app.addHook('onResponse', async (req, reply) => {
    if (req.url.startsWith('/api/admin/') && req.method !== 'GET' && reply.statusCode < 400) clearCache();
  });

  const loginLimit = { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } };

  app.get('/api/admin/setup-state', async () => ({ has_admin: db.prepare('SELECT COUNT(*) n FROM users').get().n > 0 }));

  app.post('/api/admin/login', loginLimit, async (req, reply) => {
    const { username, password } = req.body || {};
    const r = await A.attemptPassword(username, password, req.ip);
    if (!r.ok) throw HttpError(401, r.locked ? `Too many tries. Try again in ${r.locked} minutes.` : 'That username or password is not right.');
    const stage = r.user.totp_enabled ? 'code' : 'full';
    const { token, csrf } = A.createSession(r.user.id, stage, req);
    reply.header('Set-Cookie', A.sessionCookie(token, stage === 'full' ? config.session.absoluteHours * 3600 : 600));
    if (stage === 'full') finishLogin(r.user.id, req);
    return { next: stage === 'code' ? 'code' : 'done', csrf: stage === 'full' ? csrf : undefined };
  });

  app.post('/api/admin/login/code', loginLimit, async (req, reply) => {
    const s = A.readSession(req);
    if (!s || s.stage !== 'code') throw HttpError(401, 'Start again with your username and password.');
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
    const step = A.checkTotp(user.totp_secret, str(req.body?.code, 10).replace(/\s/g, ''), user.totp_last_step);
    if (!step) {
      const fails = user.failed_count + 1;
      const lock = fails >= config.login.maxFailures ? Date.now() + config.login.lockMinutes * 60_000 : 0;
      db.prepare('UPDATE users SET failed_count = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : fails, lock, user.id);
      audit(user.id, 'code_failed', '', req.ip);
      if (lock) { A.destroySession(s.token); throw HttpError(401, `Too many tries. Try again in ${config.login.lockMinutes} minutes.`); }
      throw HttpError(401, 'That code is not right. Use the newest code from your authenticator app.');
    }
    db.prepare('UPDATE users SET totp_last_step = ?, failed_count = 0 WHERE id = ?').run(step, user.id);
    A.destroySession(s.token); // new session id after sign-in
    const { token, csrf } = A.createSession(user.id, 'full', req);
    reply.header('Set-Cookie', A.sessionCookie(token, config.session.absoluteHours * 3600));
    finishLogin(user.id, req);
    return { next: 'done', csrf };
  });

  function finishLogin(userId, req) {
    db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(userId);
    audit(userId, 'login', '', req.ip);
    db.prepare('DELETE FROM sessions WHERE last_seen < ?').run(Date.now() - config.session.absoluteHours * 3_600_000);
  }

  app.post('/api/admin/logout', async (req, reply) => {
    A.destroySession(req.session.token);
    reply.header('Set-Cookie', A.sessionCookie('', 0));
    return { ok: true };
  });

  app.get('/api/admin/me', async (req) => {
    const u = db.prepare('SELECT id, username, totp_enabled, last_login FROM users WHERE id = ?').get(req.session.user_id);
    const counts = {
      photos: db.prepare('SELECT COUNT(*) n FROM photos').get().n,
      galleries: db.prepare("SELECT COUNT(*) n FROM galleries WHERE kind='gallery'").get().n,
      unread: db.prepare('SELECT COUNT(*) n FROM enquiries WHERE is_read = 0').get().n,
      processing: queueLength(),
    };
    return { user: u, csrf: req.session.csrf, counts, site_url: config.siteUrl };
  });

  // ---------- photos ----------
  app.get('/api/admin/photos', async () => {
    const rows = db.prepare('SELECT * FROM photos ORDER BY id DESC').all();
    const uses = db.prepare('SELECT gp.photo_id, g.title, g.kind FROM gallery_photos gp JOIN galleries g ON g.id = gp.gallery_id').all();
    return rows.map((p) => ({ ...photoOut(p), in: uses.filter((u) => u.photo_id === p.id).map((u) => (u.kind === 'home' ? 'Home page' : u.title)) }));
  });

  app.post('/api/admin/photos', { bodyLimit: config.maxUploadBytes * 50 }, async (req) => {
    if (!req.isMultipart()) throw HttpError(400, 'Send the photos as a file upload.');
    const results = [];
    for await (const part of req.files()) {
      try {
        const r = await saveOriginal(part.file, part.filename);
        if (part.file.truncated) throw new UploadError('That file is too large.', 413);
        results.push({ name: part.filename, ...r });
        audit(req.session.user_id, 'photo_upload', part.filename, req.ip);
      } catch (e) {
        part.file.resume();
        if (e instanceof UploadError) results.push({ name: part.filename, error: e.message });
        else throw e;
      }
    }
    return { results };
  });

  app.patch('/api/admin/photos/:id', async (req) => {
    const p = db.prepare('SELECT id FROM photos WHERE id = ?').get(Number(req.params.id));
    if (!p) throw HttpError(404, 'Photo not found.');
    const b = req.body || {};
    if ('alt' in b) db.prepare("UPDATE photos SET alt = ?, updated_at = datetime('now') WHERE id = ?").run(str(b.alt, 300), p.id);
    if ('caption' in b) db.prepare("UPDATE photos SET caption = ?, updated_at = datetime('now') WHERE id = ?").run(str(b.caption, 300), p.id);
    return photoOut(db.prepare('SELECT * FROM photos WHERE id = ?').get(p.id));
  });

  app.post('/api/admin/photos/:id/reprocess', async (req) => {
    const p = db.prepare('SELECT id FROM photos WHERE id = ?').get(Number(req.params.id));
    if (!p) throw HttpError(404, 'Photo not found.');
    db.prepare("UPDATE photos SET status = 'processing' WHERE id = ?").run(p.id);
    enqueue(p.id);
    return { ok: true };
  });

  app.delete('/api/admin/photos/:id', async (req) => {
    const p = db.prepare('SELECT * FROM photos WHERE id = ?').get(Number(req.params.id));
    if (!p) throw HttpError(404, 'Photo not found.');
    tx(() => {
      db.prepare('UPDATE galleries SET cover_photo_id = NULL WHERE cover_photo_id = ?').run(p.id);
      db.prepare('DELETE FROM photos WHERE id = ?').run(p.id);
    });
    const about = getSettings().about;
    if (about.photo_id === p.id) saveSetting('about', { ...about, photo_id: null });
    await deletePhotoFiles(p);
    audit(req.session.user_id, 'photo_delete', p.original_name, req.ip);
    return { ok: true };
  });

  app.get('/api/admin/photos/:id/original', async (req, reply) => {
    const p = db.prepare('SELECT * FROM photos WHERE id = ?').get(Number(req.params.id));
    if (!p) throw HttpError(404, 'Photo not found.');
    const safe = p.original_name.replace(/[^\w.\- ]+/g, '_');
    reply.header('Content-Disposition', `attachment; filename="${safe}"`).type('application/octet-stream');
    return reply.send(fs.createReadStream(path.join(paths.originals, p.original_file)));
  });

  // ---------- galleries ----------
  const galleryOut = (g) => ({ ...g, published: !!g.published,
    photo_ids: db.prepare('SELECT photo_id FROM gallery_photos WHERE gallery_id = ? ORDER BY position, photo_id').all(g.id).map((r) => r.photo_id) });
  app.get('/api/admin/galleries', async () => db.prepare('SELECT * FROM galleries ORDER BY kind = \'home\' DESC, position, id').all().map(galleryOut));

  function uniqueSlug(base, exceptId = 0) {
    let slug = base || 'gallery', n = 2;
    while (slug === 'home' || db.prepare('SELECT id FROM galleries WHERE slug = ? AND id != ?').get(slug, exceptId)) slug = `${base}-${n++}`;
    return slug;
  }

  app.post('/api/admin/galleries', async (req) => {
    const title = str(req.body?.title, 120);
    if (!title) throw HttpError(400, 'Give the gallery a name.');
    const pos = db.prepare("SELECT COALESCE(MAX(position), 0) + 1 p FROM galleries WHERE kind = 'gallery'").get().p;
    const id = Number(db.prepare('INSERT INTO galleries(title, slug, position) VALUES (?,?,?)').run(title, uniqueSlug(slugify(title)), pos).lastInsertRowid);
    audit(req.session.user_id, 'gallery_create', title, req.ip);
    return galleryOut(db.prepare('SELECT * FROM galleries WHERE id = ?').get(id));
  });

  app.patch('/api/admin/galleries/:id', async (req) => {
    const g = db.prepare('SELECT * FROM galleries WHERE id = ?').get(Number(req.params.id));
    if (!g) throw HttpError(404, 'Gallery not found.');
    const b = req.body || {};
    const next = { ...g };
    if (g.kind === 'gallery') {
      if ('title' in b) { next.title = str(b.title, 120); if (!next.title) throw HttpError(400, 'Give the gallery a name.'); }
      if ('slug' in b) next.slug = uniqueSlug(slugify(b.slug) || slugify(next.title), g.id);
      if ('description' in b) next.description = str(b.description, 2000);
      if ('published' in b) next.published = b.published ? 1 : 0;
      if ('cover_photo_id' in b) next.cover_photo_id = b.cover_photo_id ? Number(b.cover_photo_id) : null;
    }
    db.prepare("UPDATE galleries SET title=?, slug=?, description=?, published=?, cover_photo_id=?, updated_at=datetime('now') WHERE id=?")
      .run(next.title, next.slug, next.description, next.published, next.cover_photo_id, g.id);
    return galleryOut(db.prepare('SELECT * FROM galleries WHERE id = ?').get(g.id));
  });

  app.put('/api/admin/galleries/:id/photos', async (req) => {
    const g = db.prepare('SELECT * FROM galleries WHERE id = ?').get(Number(req.params.id));
    if (!g) throw HttpError(404, 'Gallery not found.');
    const ids = [...new Set((req.body?.photo_ids || []).map(Number).filter(Number.isInteger))].slice(0, 2000);
    const exists = db.prepare('SELECT id FROM photos WHERE id = ?');
    tx(() => {
      db.prepare('DELETE FROM gallery_photos WHERE gallery_id = ?').run(g.id);
      const ins = db.prepare('INSERT INTO gallery_photos(gallery_id, photo_id, position) VALUES (?,?,?)');
      ids.forEach((id, i) => { if (exists.get(id)) ins.run(g.id, id, i); });
    });
    return galleryOut(g);
  });

  app.put('/api/admin/galleries-order', async (req) => {
    const ids = (req.body?.ids || []).map(Number);
    tx(() => ids.forEach((id, i) => db.prepare("UPDATE galleries SET position = ? WHERE id = ? AND kind = 'gallery'").run(i + 1, id)));
    return { ok: true };
  });

  app.delete('/api/admin/galleries/:id', async (req) => {
    const g = db.prepare("SELECT * FROM galleries WHERE id = ? AND kind = 'gallery'").get(Number(req.params.id));
    if (!g) throw HttpError(404, 'Gallery not found.');
    db.prepare('DELETE FROM galleries WHERE id = ?').run(g.id);
    audit(req.session.user_id, 'gallery_delete', g.title, req.ip);
    return { ok: true };
  });

  // ---------- site text and settings ----------
  app.get('/api/admin/settings', async () => getSettings());
  app.put('/api/admin/settings/:key', async (req) => {
    const key = req.params.key;
    if (!(key in DEFAULT_SETTINGS)) throw HttpError(404, 'Unknown settings.');
    const b = req.body || {};
    const out = {};
    for (const [k, def] of Object.entries(DEFAULT_SETTINGS[key])) {
      if (!(k in b)) continue;
      if (Array.isArray(def)) out[k] = (Array.isArray(b[k]) ? b[k] : String(b[k]).split('\n')).map((x) => str(x, 60)).filter(Boolean).slice(0, 12);
      else if (k === 'photo_id') out[k] = b[k] ? Number(b[k]) : null;
      else out[k] = str(b[k], k === 'body' || k === 'intro' ? 6000 : 300);
    }
    if (key === 'site' && out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) throw HttpError(400, 'That email address does not look right.');
    if (key === 'site' && 'name' in out && !out.name) throw HttpError(400, 'The site needs a name.');
    saveSetting(key, { ...getSettings()[key], ...out });
    audit(req.session.user_id, 'settings', key, req.ip);
    return getSettings();
  });

  // ---------- enquiries ----------
  app.get('/api/admin/enquiries', async () => db.prepare('SELECT id, name, email, phone, kind, event_date, place, message, is_read, created_at FROM enquiries ORDER BY id DESC LIMIT 500').all());
  app.patch('/api/admin/enquiries/:id', async (req) => {
    db.prepare('UPDATE enquiries SET is_read = ? WHERE id = ?').run(req.body?.is_read ? 1 : 0, Number(req.params.id));
    return { ok: true };
  });
  app.delete('/api/admin/enquiries/:id', async (req) => {
    db.prepare('DELETE FROM enquiries WHERE id = ?').run(Number(req.params.id));
    return { ok: true };
  });

  // ---------- account security ----------
  app.post('/api/admin/account/password', async (req, reply) => {
    const { current, next } = req.body || {};
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user_id);
    if (!(await A.verifyPassword(String(current || ''), u.pass_hash))) throw HttpError(400, 'Your current password is not right.');
    const problem = A.passwordProblem(next);
    if (problem) throw HttpError(400, problem);
    db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(await A.hashPassword(next), u.id);
    A.destroyUserSessions(u.id, req.session.token); // signs out every other device
    audit(u.id, 'password_change', '', req.ip);
    return { ok: true };
  });

  app.post('/api/admin/account/2fa/start', async (req) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user_id);
    if (u.totp_enabled) throw HttpError(400, 'Two-step sign-in is already on.');
    const secret = A.newTotpSecret();
    db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?').run(secret, u.id);
    const url = A.otpauthUrl(secret, u.username);
    const qr = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { secret, qr };
  });

  app.post('/api/admin/account/2fa/enable', async (req) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user_id);
    if (!u.totp_secret) throw HttpError(400, 'Start the setup first.');
    const step = A.checkTotp(u.totp_secret, str(req.body?.code, 10).replace(/\s/g, ''));
    if (!step) throw HttpError(400, 'That code is not right. Check the time on your phone and try the newest code.');
    db.prepare('UPDATE users SET totp_enabled = 1, totp_last_step = ? WHERE id = ?').run(step, u.id);
    A.destroyUserSessions(u.id, req.session.token);
    audit(u.id, '2fa_on', '', req.ip);
    return { ok: true };
  });

  app.post('/api/admin/account/2fa/disable', async (req) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user_id);
    if (!(await A.verifyPassword(String(req.body?.password || ''), u.pass_hash))) throw HttpError(400, 'Your password is not right.');
    if (u.totp_enabled && !A.checkTotp(u.totp_secret, str(req.body?.code, 10), u.totp_last_step)) throw HttpError(400, 'That code is not right.');
    db.prepare("UPDATE users SET totp_enabled = 0, totp_secret = '' WHERE id = ?").run(u.id);
    audit(u.id, '2fa_off', '', req.ip);
    return { ok: true };
  });

  app.get('/api/admin/activity', async () => db.prepare('SELECT action, detail, ip, at FROM audit_log ORDER BY id DESC LIMIT 100').all());
}

