// Saamiu Photography admin. No build step. Photo copies are made in this browser (see photo-copies.js).
import { makeCopies, sha256 } from './photo-copies.js';
const app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const mb = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
let csrf = '', me = null, photosCache = null;

// Passwords are stretched here (PBKDF2-SHA256, 600,000 rounds) so the server only ever sees the result.
async function stretch(username, password) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(String(password).normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600000,
    salt: enc.encode(`saamiu-photography|${String(username).trim().toLowerCase()}`) }, base, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 12) return 'Use at least 12 characters for the password.';
  if (pw.length > 200) return 'Use 200 characters or fewer for the password.';
  if (/^(.)\1+$/.test(pw) || /^(password|123456|qwerty)/i.test(pw)) return 'Choose a less guessable password.';
  return null;
}

// ---------- talking to the server ----------
export async function api(method, url, body, { raw = false } = {}) {
  const opts = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
  if (method !== 'GET') opts.headers['X-CSRF-Token'] = csrf;
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(url, opts);
  if (raw) return res;
  const out = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.includes('/login')) { me = null; renderSignIn('You were signed out. Please sign in again.'); throw new Error('Signed out'); }
  if (!res.ok) throw new Error(out.error || `Something went wrong (${res.status}).`);
  return out;
}
let toastTimer;
function toast(msg, bad = false) {
  const t = $('#toast'); t.textContent = msg; t.className = `on${bad ? ' bad' : ''}`;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = ''; }, bad ? 6000 : 2600);
}
async function run(button, fn) {
  const label = button?.textContent; if (button) { button.disabled = true; }
  try { return await fn(); } catch (e) { if (e.message !== 'Signed out') toast(e.message, true); } finally { if (button) { button.disabled = false; button.textContent = label; } }
}

// ---------- sign in ----------
function renderSignIn(note = '') {
  document.title = 'Sign in | Saamiu Photography admin';
  app.innerHTML = `<form class="signin" novalidate>
    <p class="brand">Saamiu</p><h1>Sign in</h1><p class="muted">Admin for Saamiu Photography</p>
    ${note ? `<p class="err" role="alert">${esc(note)}</p>` : ''}
    <div class="step1"><div class="field"><label for="u">Username</label><input id="u" autocomplete="username" required autocapitalize="none"></div>
    <div class="field"><label for="p">Password</label><input id="p" type="password" autocomplete="current-password" required></div></div>
    <div class="step2" hidden><div class="field"><label for="c">6-digit code</label><span class="hint">From your authenticator app</span><input id="c" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="6"></div></div>
    <p class="err" role="alert" hidden></p>
    <button type="submit">Sign in</button></form>`;
  const form = $('form', app), err = $('.err[hidden]', form) || $$('.err', form).at(-1);
  $('#u').focus();
  let stage = 1;
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); err.hidden = true;
    const btn = $('button', form);
    await run(btn, async () => {
      try {
        const r = stage === 1
          ? await api('POST', '/api/admin/login', { username: $('#u').value, key: await stretch($('#u').value, $('#p').value) })
          : await api('POST', '/api/admin/login/code', { code: $('#c').value });
        if (r.next === 'code') { stage = 2; $('.step1', form).hidden = true; $('.step2', form).hidden = false; $('#c').focus(); btn.textContent = 'Continue'; return; }
        csrf = r.csrf; await boot();
      } catch (ex) { err.textContent = ex.message; err.hidden = false; err.focus?.(); }
    });
  });
}

// ---------- first run: make the admin account ----------
function renderSetup(ready) {
  document.title = 'Set up | Saamiu Photography admin';
  if (!ready) {
    app.innerHTML = `<div class="signin"><p class="brand">Saamiu</p><h1>Almost there</h1>
      <p>To make the admin account, first add a secret called <code>SETUP_CODE</code> to this Worker in Cloudflare (Settings, then Variables and Secrets), with any long phrase as its value. Then reload this page.</p></div>`;
    return;
  }
  app.innerHTML = `<form class="signin" novalidate>
    <p class="brand">Saamiu</p><h1>Make the admin account</h1><p class="muted">This only works once, before any account exists.</p>
    <div class="field"><label for="sc">Setup code</label><span class="hint">The SETUP_CODE secret you added in Cloudflare</span><input id="sc" type="password" autocomplete="off" required></div>
    <div class="field"><label for="u">Username</label><input id="u" autocomplete="username" required autocapitalize="none" minlength="3" maxlength="60"></div>
    <div class="field"><label for="p">Password</label><span class="hint">At least 12 characters. A short sentence works well.</span><input id="p" type="password" autocomplete="new-password" required minlength="12"></div>
    <div class="field"><label for="p2">Password again</label><input id="p2" type="password" autocomplete="new-password" required></div>
    <p class="err" role="alert" hidden></p>
    <button type="submit">Make account</button></form>`;
  const form = $('form', app), err = $('.err', form);
  $('#sc').focus();
  form.addEventListener('submit', (e) => {
    e.preventDefault(); err.hidden = true;
    run($('button', form), async () => {
      try {
        const u = $('#u').value.trim(), pw = $('#p').value;
        const problem = !/^[\w.@-]{3,60}$/.test(u) ? 'Use 3 to 60 letters, numbers, dots or dashes for the username.' : passwordProblem(pw) || (pw !== $('#p2').value ? 'The two passwords are not the same.' : null);
        if (problem) throw new Error(problem);
        const r = await api('POST', '/api/admin/setup', { code: $('#sc').value, username: u, key: await stretch(u, pw) });
        csrf = r.csrf; toast('Your admin account is ready. Next, turn on two-step sign-in under Account and security.'); await boot();
      } catch (ex) { err.textContent = ex.message; err.hidden = false; }
    });
  });
}

// ---------- layout ----------
const SECTIONS = [
  ['photos', 'Photos'], ['galleries', 'Galleries'], ['home', 'Home page'], ['pages', 'About and contact'],
  ['settings', 'Site details'], ['enquiries', 'Enquiries'], ['account', 'Account and security'],
];
async function boot() {
  try { me = await api('GET', '/api/admin/me'); csrf = me.csrf; } catch {
    const st = await api('GET', '/api/admin/setup-state').catch(() => ({ has_admin: true }));
    return st.has_admin ? renderSignIn() : renderSetup(st.setup_ready);
  }
  route();
}
function shell(active) {
  const unread = me.counts.unread;
  app.innerHTML = `<header class="top"><a class="brand" href="/admin/photos">Saamiu admin</a>
    <a class="btn ghost small" href="/" target="_blank" rel="noopener">View site</a>
    <button class="ghost small" id="out" type="button">Sign out</button></header>
    <div class="shell"><nav class="side" aria-label="Admin">${SECTIONS.map(([k, t]) => `<a href="/admin/${k}"${k === active ? ' aria-current="page"' : ''}>${t}${k === 'enquiries' && unread ? `<span class="badge">${unread}</span>` : ''}</a>`).join('')}</nav>
    <main id="main" tabindex="-1"></main></div>`;
  $('#out').addEventListener('click', async () => { await api('POST', '/api/admin/logout').catch(() => {}); csrf = ''; renderSignIn('You are signed out.'); history.replaceState(null, '', '/admin'); });
  $$('.side a, .top .brand').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); go(a.getAttribute('href')); }));
  return $('#main');
}
function go(url) { history.pushState(null, '', url); route(); }
addEventListener('popstate', route);
async function route() {
  if (!me) return boot();
  const [, , section = 'photos', id] = location.pathname.split('/');
  const name = SECTIONS.find(([k]) => k === section) ? section : 'photos';
  const main = shell(name);
  document.title = `${SECTIONS.find(([k]) => k === name)[1]} | Saamiu Photography admin`;
  const views = { photos: viewPhotos, galleries: id ? () => viewGallery(main, Number(id)) : viewGalleries, home: viewHome, pages: viewPages, settings: viewSettings, enquiries: viewEnquiries, account: viewAccount };
  try { await views[name](main); } catch (e) { if (e.message !== 'Signed out') main.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
  main.focus({ preventScroll: true });
}
async function photos(force = false) { if (!photosCache || force) photosCache = await api('GET', '/api/admin/photos'); return photosCache; }
const thumbHtml = (p) => p.thumb ? `<img src="${esc(p.thumb)}" alt="" loading="lazy" decoding="async">` : '';

// ---------- photos ----------
async function viewPhotos(main) {
  main.innerHTML = `<div class="head-row"><div><h1>Photos</h1><p class="muted">Every photo is kept exactly as you upload it. The site shows sharp, smaller copies made from it for each screen size.</p></div></div>
  <div class="drop card" id="drop"><p><strong>Drop photos here</strong> or</p>
    <label class="btn" for="files" style="display:inline-flex">Choose photos</label>
    <input id="files" type="file" accept="image/jpeg,image/png,image/webp,image/avif,image/heic,image/heif" multiple class="vh">
    <p class="muted small">JPEG, PNG, WebP or AVIF (HEIC works in Safari). Upload full-size files: this page makes the smaller copies itself, so keep it open until the list says Done.</p>
    <ul class="uploads"></ul></div>
  <div class="filters"><label class="vh" for="q">Search photos</label><input id="q" placeholder="Search by description or file name">
  <select id="show" aria-label="Show"><option value="">All photos</option><option value="unused">Not in any gallery</option><option value="noalt">Missing a description</option></select></div>
  <ul class="lib" id="lib"></ul>`;
  const list = await photos(true);
  const draw = () => {
    const q = $('#q').value.toLowerCase(), show = $('#show').value;
    const rows = list.filter((p) => (!q || `${p.alt} ${p.original_name} ${p.caption}`.toLowerCase().includes(q))
      && (show !== 'unused' || !p.in.length) && (show !== 'noalt' || !p.alt));
    $('#lib').innerHTML = rows.length ? rows.map((p) => `<li><button class="thumb" type="button" data-id="${p.id}" style="background-color:${esc(p.color)}" aria-label="Edit ${esc(p.alt || p.original_name)}">${thumbHtml(p)}</button>
      ${p.status !== 'ready' ? `<span class="state ${p.status}">${p.status === 'failed' ? 'Did not finish' : 'Uploading…'}</span>` : ''}
      <div class="meta" title="${esc(p.original_name)}">${esc(p.alt || p.original_name)}</div></li>`).join('') : '<li class="muted" style="border:0;background:none">No photos here yet.</li>';
    $$('#lib .thumb').forEach((b) => b.addEventListener('click', () => editPhoto(Number(b.dataset.id), () => viewPhotos(main))));
  };
  $('#q').addEventListener('input', draw); $('#show').addEventListener('change', draw); draw();
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
  drop.addEventListener('drop', (e) => { e.preventDefault(); upload([...e.dataTransfer.files], main); });
  $('#files').addEventListener('change', (e) => upload([...e.target.files], main));
}

// Sends one file with progress, using XHR because fetch cannot report upload progress.
function put(url, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url); xhr.setRequestHeader('X-CSRF-Token', csrf); xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => { let out = {}; try { out = JSON.parse(xhr.responseText); } catch {} xhr.status < 400 ? resolve(out) : reject(new Error(out.error || `Upload failed (${xhr.status}).`)); };
    xhr.onerror = () => reject(new Error('Upload failed. Check the connection.'));
    xhr.send(blob);
  });
}
async function sendCopies(id, copies, progress) {
  let sent = 0; const total = copies.reduce((n, c) => n + c.bytes, 0);
  const queue = [...copies];
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (queue.length) { const c = queue.shift(); await put(`/api/admin/photos/${id}/media/${c.file}`, c.blob); sent += c.bytes; progress(sent / total); }
  }));
}
const declare = (copies) => copies.map(({ blob, ...c }) => c);
async function siteNames() { const s = (await api('GET', '/api/admin/settings')).site; return { artist: s.name, copyright: `© ${new Date().getFullYear()} ${s.copyright || s.name}` }; }

async function upload(files, main) {
  const ul = $('.uploads');
  const images = files.filter((f) => /^image\//.test(f.type) || /\.(heic|heif|tif|tiff|avif)$/i.test(f.name));
  if (!images.length) return toast('Those files are not photos.', true);
  const names = await siteNames();
  const rows = images.map((f) => {
    const li = document.createElement('li');
    li.innerHTML = `<span>${esc(f.name)}</span><span class="muted">Waiting</span><progress max="100" value="0"></progress>`;
    ul.append(li); return { f, li };
  });
  let done = 0;
  // One photo at a time: making copies of large photos needs a lot of memory, above all on phones.
  for (const { f, li } of rows) {
    const note = li.children[1], bar = $('progress', li);
    const say = (t, bad = false) => { note.textContent = t; note.className = bad ? 'err' : 'muted'; };
    try {
      if (f.size > 50 * 1048576) throw new Error('Too large: photos can be up to 50 MB.');
      say('Checking…');
      const hash = await sha256(f);
      const check = await api('POST', '/api/admin/photos/check', { hash });
      if (check.duplicateOf) { say('Already in your library'); bar.value = 100; continue; }
      const made = await makeCopies(f, { ...names, onStep: (t) => say(t) });
      bar.value = 20;
      const start = await api('POST', '/api/admin/photos/start', { name: f.name, type: f.type, bytes: f.size, hash,
        width: made.width, height: made.height, color: made.color, lqip: made.lqip, variants: declare(made.copies) });
      if (start.duplicateOf) { say('Already in your library'); bar.value = 100; continue; }
      say('Uploading the original…');
      await put(`/api/admin/photos/${start.id}/original`, f, (x) => { bar.value = 20 + 50 * x; });
      say('Uploading the copies…');
      await sendCopies(start.id, made.copies, (x) => { bar.value = 70 + 28 * x; });
      await api('POST', `/api/admin/photos/${start.id}/finish`);
      bar.value = 100; say('Done'); done++;
    } catch (e) {
      if (e.message === 'Signed out') return;
      say(e.message, true);
    }
  }
  if (done) toast(`${done} ${done === 1 ? 'photo is' : 'photos are'} ready.`);
  photosCache = null;
  setTimeout(() => viewPhotos(main), 800);
}

/** Makes fresh copies from the stored original, for example after a change to the copyright name. */
async function remakeCopies(p, onStep) {
  onStep('Downloading the original…');
  const res = await api('GET', `/api/admin/photos/${p.id}/original`, undefined, { raw: true });
  if (!res.ok) throw new Error('The original could not be downloaded.');
  const blob = await res.blob();
  const made = await makeCopies(new File([blob], p.original_name, { type: blob.type }), { ...(await siteNames()), onStep });
  await api('POST', '/api/admin/photos/start', { photo_id: p.id, color: made.color, lqip: made.lqip, variants: declare(made.copies) });
  onStep('Uploading the copies…');
  await sendCopies(p.id, made.copies, () => {});
  await api('POST', `/api/admin/photos/${p.id}/finish`);
}

function panel(html) {
  const d = document.createElement('dialog'); d.className = 'panel';
  d.innerHTML = `<div class="panel-in">${html}</div>`;
  document.body.append(d); d.addEventListener('close', () => d.remove());
  d.showModal(); return d;
}

async function editPhoto(id, after) {
  const p = (await photos()).find((x) => x.id === id);
  if (!p) return;
  const d = panel(`<div class="panel-head"><h2>Photo details</h2><button class="ghost small" type="button" data-close>Close</button></div>
    <div class="photo-edit"><div>${p.full ? `<img src="${esc(p.full)}" alt="">` : `<p class="muted">${p.status === 'failed' ? `This photo could not be prepared: ${esc(p.error)}` : 'This upload did not finish. Delete it and upload the photo again.'}</p>`}</div>
    <form><div class="field"><label for="alt">Description</label><span class="hint">Read aloud to people who cannot see the photo, and used by Google. Say what is in it.</span><input id="alt" value="${esc(p.alt)}" maxlength="300"></div>
    <div class="field"><label for="cap">Caption</label><span class="hint">Shown under the photo in the full-screen view. Optional.</span><input id="cap" value="${esc(p.caption)}" maxlength="300"></div>
    <dl class="facts"><dt>File</dt><dd>${esc(p.original_name)}</dd><dt>Size</dt><dd>${p.width} × ${p.height}, ${mb(p.bytes)} (${esc(p.format.toUpperCase())})</dd>
    ${p.copies ? `<dt>Site copies</dt><dd>${p.copies} files, ${mb(p.copies_bytes)} in all</dd>` : ''}<dt>Used in</dt><dd>${p.in.length ? esc(p.in.join(', ')) : 'Not in any gallery yet'}</dd></dl>
    <div class="row"><button type="submit">Save</button><a class="btn ghost" href="/api/admin/photos/${p.id}/original">Download original</a>
    ${p.status === 'ready' ? '<button class="ghost" type="button" data-redo>Remake copies</button>' : ''}<button class="danger" type="button" data-del>Delete</button></div></form></div>`);
  $('[data-close]', d).addEventListener('click', () => d.close());
  $('form', d).addEventListener('submit', (e) => { e.preventDefault(); run($('button[type=submit]', d), async () => {
    await api('PATCH', `/api/admin/photos/${id}`, { alt: $('#alt', d).value, caption: $('#cap', d).value });
    toast('Saved'); d.close(); photosCache = null; after?.();
  }); });
  $('[data-redo]', d)?.addEventListener('click', (e) => run(e.target, async () => { await remakeCopies(p, (t) => { e.target.textContent = t; }); toast('New copies are ready.'); d.close(); photosCache = null; after?.(); }));
  $('[data-del]', d).addEventListener('click', (e) => {
    if (!confirm(`Delete this photo for good?${p.in.length ? ` It will also come out of: ${p.in.join(', ')}.` : ''}`)) return;
    run(e.target, async () => { await api('DELETE', `/api/admin/photos/${id}`); toast('Photo deleted'); d.close(); photosCache = null; after?.(); });
  });
}

// Choose photos from the library
async function pickPhotos({ title, multiple = true, exclude = [] }) {
  const list = (await photos(true)).filter((p) => p.status === 'ready' && !exclude.includes(p.id));
  return new Promise((resolve) => {
    const chosen = new Set();
    const d = panel(`<div class="panel-head"><h2>${esc(title)}</h2><div class="row"><button class="ghost small" type="button" data-close>Cancel</button><button class="small" type="button" data-ok ${multiple ? '' : 'hidden'}>Add chosen</button></div></div>
      ${list.length ? `<ul class="lib">${list.map((p) => `<li data-id="${p.id}"><button class="thumb" type="button" aria-pressed="false" aria-label="${esc(p.alt || p.original_name)}" style="background-color:${esc(p.color)}">${thumbHtml(p)}</button><div class="meta">${esc(p.alt || p.original_name)}</div></li>`).join('')}</ul>` : '<p class="muted">No photos to add. Upload some under Photos first.</p>'}`);
    let result = null;
    $('[data-close]', d).addEventListener('click', () => d.close());
    $('[data-ok]', d).addEventListener('click', () => { result = [...chosen]; d.close(); });
    $$('li[data-id] .thumb', d).forEach((b) => b.addEventListener('click', () => {
      const li = b.closest('li'), id = Number(li.dataset.id);
      if (!multiple) { result = [id]; return d.close(); }
      chosen.has(id) ? chosen.delete(id) : chosen.add(id);
      li.classList.toggle('chosen', chosen.has(id)); b.setAttribute('aria-pressed', chosen.has(id));
      $('[data-ok]', d).textContent = chosen.size ? `Add ${chosen.size}` : 'Add chosen';
    }));
    d.addEventListener('close', () => resolve(result));
  });
}

// An ordered set of photos with move, drag and remove
function photoOrder(container, ids, all, save) {
  const byId = new Map(all.map((p) => [p.id, p]));
  const draw = () => {
    container.innerHTML = ids.length ? `<ul class="lib">${ids.map((id, i) => { const p = byId.get(id); if (!p) return '';
      return `<li draggable="true" data-i="${i}"><span class="thumb" style="background-color:${esc(p.color)}">${thumbHtml(p)}</span>
      <div class="moves"><button class="ghost small" type="button" data-m="-1" aria-label="Move earlier" ${i === 0 ? 'disabled' : ''}>←</button>
      <button class="ghost small" type="button" data-rm aria-label="Remove from here">Remove</button>
      <button class="ghost small" type="button" data-m="1" aria-label="Move later" ${i === ids.length - 1 ? 'disabled' : ''}>→</button></div></li>`; }).join('')}</ul>`
      : '<p class="muted">No photos here yet.</p>';
    $$('li', container).forEach((li) => {
      const i = Number(li.dataset.i);
      $$('[data-m]', li).forEach((b) => b.addEventListener('click', () => { const j = i + Number(b.dataset.m); [ids[i], ids[j]] = [ids[j], ids[i]]; commit(); }));
      $('[data-rm]', li).addEventListener('click', () => { ids.splice(i, 1); commit(); });
      li.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', String(i)); li.classList.add('dragging'); });
      li.addEventListener('dragend', () => li.classList.remove('dragging'));
      li.addEventListener('dragover', (e) => e.preventDefault());
      li.addEventListener('drop', (e) => { e.preventDefault(); const from = Number(e.dataTransfer.getData('text/plain')); if (from === i) return; const [m] = ids.splice(from, 1); ids.splice(i, 0, m); commit(); });
    });
  };
  const commit = async () => { draw(); try { await save(ids); toast('Order saved'); } catch (e) { toast(e.message, true); } };
  draw();
  return { add: (more) => { for (const id of more) if (!ids.includes(id)) ids.push(id); commit(); } };
}

// ---------- galleries ----------
async function viewGalleries(main) {
  const gs = (await api('GET', '/api/admin/galleries')).filter((g) => g.kind === 'gallery');
  const all = await photos();
  const byId = new Map(all.map((p) => [p.id, p]));
  main.innerHTML = `<div class="head-row"><div><h1>Galleries</h1><p class="muted">Each published gallery shows in the Portfolio menu, in this order.</p></div></div>
    <form class="card row" id="new"><label class="vh" for="nt">New gallery name</label><input id="nt" placeholder="New gallery name, for example Weddings" style="flex:1;min-width:220px" maxlength="120"><button type="submit">Add gallery</button></form>
    <ul class="glist">${gs.map((g, i) => { const c = byId.get(g.cover_photo_id) || byId.get(g.photo_ids[0]);
      return `<li><img src="${esc(c?.thumb || '')}" alt=""><div class="t"><a href="/admin/galleries/${g.id}" data-go><strong>${esc(g.title)}</strong></a><br><span class="muted small">${g.photo_ids.length} photos · /portfolio/${esc(g.slug)}</span></div>
      <span class="pill ${g.published ? '' : 'off'}">${g.published ? 'Published' : 'Hidden'}</span>
      <button class="ghost small" type="button" data-mv="${i}" data-d="-1" aria-label="Move ${esc(g.title)} up" ${i === 0 ? 'disabled' : ''}>↑</button>
      <button class="ghost small" type="button" data-mv="${i}" data-d="1" aria-label="Move ${esc(g.title)} down" ${i === gs.length - 1 ? 'disabled' : ''}>↓</button></li>`; }).join('') || '<li class="muted">No galleries yet.</li>'}</ul>`;
  $$('[data-go]', main).forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); go(a.getAttribute('href')); }));
  $('#new').addEventListener('submit', (e) => { e.preventDefault(); run($('#new button'), async () => { const g = await api('POST', '/api/admin/galleries', { title: $('#nt').value }); go(`/admin/galleries/${g.id}`); }); });
  $$('[data-mv]', main).forEach((b) => b.addEventListener('click', () => run(b, async () => {
    const i = Number(b.dataset.mv), j = i + Number(b.dataset.d), ids = gs.map((g) => g.id); [ids[i], ids[j]] = [ids[j], ids[i]];
    await api('PUT', '/api/admin/galleries-order', { ids }); viewGalleries(main);
  })));
}

async function viewGallery(main, id) {
  const g = (await api('GET', '/api/admin/galleries')).find((x) => x.id === id);
  if (!g || g.kind !== 'gallery') { main.innerHTML = '<p>That gallery was not found.</p>'; return; }
  const all = await photos(true);
  const cover = all.find((p) => p.id === g.cover_photo_id);
  main.innerHTML = `<p><a href="/admin/galleries" data-go>← All galleries</a></p>
  <div class="head-row"><h1>${esc(g.title)}</h1><div class="row">${g.published ? `<a class="btn ghost small" href="/portfolio/${esc(g.slug)}" target="_blank" rel="noopener">View on site</a>` : ''}<button class="danger small" type="button" id="del">Delete gallery</button></div></div>
  <form class="card" id="gf"><div class="grid2"><div class="field"><label for="gt">Name</label><input id="gt" value="${esc(g.title)}" maxlength="120" required></div>
  <div class="field"><label for="gs">Web address</label><span class="hint">saamiumaldives.com/portfolio/…</span><input id="gs" value="${esc(g.slug)}" maxlength="80"></div></div>
  <div class="field"><label for="gd">Short introduction</label><span class="hint">Shown above the photos. Optional.</span><textarea id="gd" maxlength="2000">${esc(g.description)}</textarea></div>
  <div class="field"><span class="check"><input type="checkbox" id="gp" ${g.published ? 'checked' : ''}><label for="gp" style="margin:0">Published (shows on the site)</label></span></div>
  <div class="field"><label>Cover photo</label><div class="row">${cover ? `<img src="${esc(cover.thumb)}" alt="" width="64" height="64" style="object-fit:cover;border-radius:6px">` : '<span class="muted">The first photo is used.</span>'}<button class="ghost small" type="button" id="cv">Choose cover</button>${cover ? '<button class="ghost small" type="button" id="cvx">Use first photo</button>' : ''}</div></div>
  <button type="submit">Save gallery</button></form>
  <div class="card"><div class="head-row"><h2>Photos in this gallery</h2><button class="small" type="button" id="add">Add photos</button></div><p class="muted small">Drag to reorder, or use the arrows.</p><div id="order"></div></div>`;
  $$('[data-go]', main).forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); go(a.getAttribute('href')); }));
  const ord = photoOrder($('#order'), [...g.photo_ids], all, (ids) => api('PUT', `/api/admin/galleries/${id}/photos`, { photo_ids: ids }));
  $('#add').addEventListener('click', async () => { const ids = await pickPhotos({ title: 'Add photos to this gallery', exclude: g.photo_ids }); if (ids?.length) { ord.add(ids); g.photo_ids.push(...ids); } });
  $('#gf').addEventListener('submit', (e) => { e.preventDefault(); run($('#gf button[type=submit]'), async () => {
    await api('PATCH', `/api/admin/galleries/${id}`, { title: $('#gt').value, slug: $('#gs').value, description: $('#gd').value, published: $('#gp').checked });
    toast('Gallery saved'); viewGallery(main, id);
  }); });
  $('#cv').addEventListener('click', async () => { const [pid] = (await pickPhotos({ title: 'Choose the cover photo', multiple: false })) || []; if (pid) { await api('PATCH', `/api/admin/galleries/${id}`, { cover_photo_id: pid }); toast('Cover saved'); viewGallery(main, id); } });
  $('#cvx')?.addEventListener('click', async () => { await api('PATCH', `/api/admin/galleries/${id}`, { cover_photo_id: null }); viewGallery(main, id); });
  $('#del').addEventListener('click', (e) => { if (confirm(`Delete the gallery "${g.title}"? The photos stay in your library.`)) run(e.target, async () => { await api('DELETE', `/api/admin/galleries/${id}`); toast('Gallery deleted'); go('/admin/galleries'); }); });
}

async function viewHome(main) {
  const home = (await api('GET', '/api/admin/galleries')).find((x) => x.kind === 'home');
  const all = await photos(true);
  main.innerHTML = `<div class="head-row"><div><h1>Home page</h1><p class="muted">These photos make the wall on the home page, in this order. Put your strongest photos first: the first six load straight away.</p></div><button type="button" id="add">Add photos</button></div><div class="card" id="order"></div>`;
  const ord = photoOrder($('#order'), [...home.photo_ids], all, (ids) => api('PUT', `/api/admin/galleries/${home.id}/photos`, { photo_ids: ids }));
  $('#add').addEventListener('click', async () => { const ids = await pickPhotos({ title: 'Add photos to the home page', exclude: home.photo_ids }); if (ids?.length) { ord.add(ids); home.photo_ids.push(...ids); } });
}

// ---------- text pages and settings ----------
function fieldsForm(main, { title, intro, fields, values, save, extra = '' }) {
  main.innerHTML = `<div class="head-row"><div><h1>${esc(title)}</h1>${intro ? `<p class="muted">${intro}</p>` : ''}</div></div>
  <form class="card" novalidate>${extra}${fields.map(([k, label, hint, type]) => `<div class="field"><label for="f-${k}">${esc(label)}</label>${hint ? `<span class="hint">${esc(hint)}</span>` : ''}
    ${type === 'long' ? `<textarea id="f-${k}" name="${k}" rows="8">${esc(Array.isArray(values[k]) ? values[k].join('\n') : values[k])}</textarea>` : `<input id="f-${k}" name="${k}" type="${type || 'text'}" value="${esc(values[k])}">`}</div>`).join('')}
  <button type="submit">Save</button></form>`;
  const form = $('form', main);
  form.addEventListener('submit', (e) => { e.preventDefault(); run($('button[type=submit]', form), async () => {
    const data = Object.fromEntries(fields.map(([k]) => [k, form.elements[k].value])); await save(data); toast('Saved. The site is updated.');
  }); });
  return form;
}

async function viewPages(main) {
  const s = await api('GET', '/api/admin/settings');
  const all = await photos();
  const ph = all.find((p) => p.id === s.about.photo_id);
  main.innerHTML = '<div id="a"></div><div id="c"></div>';
  const a = document.createElement('div'); const c = document.createElement('div');
  fieldsForm(a, { title: 'About page', fields: [['title', 'Page title'], ['lead', 'Opening line', 'One short sentence, shown large.'], ['body', 'Text', 'Leave an empty line between paragraphs.', 'long']],
    values: s.about, save: (d) => api('PUT', '/api/admin/settings/about', d),
    extra: `<div class="field"><label>Photo</label><div class="row">${ph ? `<img src="${esc(ph.thumb)}" alt="" width="64" height="64" style="object-fit:cover;border-radius:6px">` : '<span class="muted">No photo yet.</span>'}<button class="ghost small" type="button" id="ap">Choose photo</button></div></div>` });
  fieldsForm(c, { title: 'Contact page', fields: [['title', 'Page title'], ['intro', 'Introduction', '', 'long'], ['types', 'Choices for “What is it for?”', 'One per line.', 'long'],
      ['footer_lead', 'Line at the bottom of every page', 'Invites people to get in touch.'], ['footer_button', 'Button under that line', 'It opens the contact page.']],
    values: s.contact, save: (d) => api('PUT', '/api/admin/settings/contact', d) });
  main.replaceChildren(...a.childNodes, ...c.childNodes);
  $('#ap', main).addEventListener('click', async () => { const [pid] = (await pickPhotos({ title: 'Choose the About photo', multiple: false })) || []; if (pid) { await api('PUT', '/api/admin/settings/about', { photo_id: pid }); toast('Photo saved'); viewPages(main); } });
}

async function viewSettings(main) {
  const s = await api('GET', '/api/admin/settings');
  fieldsForm(main, { title: 'Site details', intro: 'Contact details only show on the site once you fill them in.',
    fields: [['name', 'Business name'], ['wordmark', 'Name in the logo', 'Shown large at the top, with “Photography” underneath.'], ['tagline', 'Tagline', 'Used in the browser tab and on Google.'],
      ['description', 'Short description for Google and social links', 'About 150 characters.', 'long'], ['location', 'Where you are based'], ['email', 'Email', '', 'email'],
      ['phone', 'Phone', '', 'text'], ['whatsapp', 'WhatsApp number', 'With the country code, for example +960 7xx xxxx.'], ['instagram', 'Instagram', 'Your name there, for example saamiuphotography, or the full address.'],
      ['facebook', 'Facebook', 'Your page name or the full address.'], ['tiktok', 'TikTok', 'Your name there or the full address.'],
      ['youtube', 'YouTube', 'Your channel name or the full address.'], ['pinterest', 'Pinterest', 'Your name there or the full address.'],
      ['linkedin', 'LinkedIn', 'Your profile name or the full address (use the full address for a company page).'], ['x', 'X (Twitter)', 'Your name there or the full address.'],
      ['threads', 'Threads', 'Your name there or the full address.'], ['behance', 'Behance', 'Your name there or the full address.'],
      ['copyright', 'Name in the copyright line']],
    values: s.site, save: (d) => api('PUT', '/api/admin/settings/site', d) });
}

// ---------- enquiries ----------
async function viewEnquiries(main) {
  const list = await api('GET', '/api/admin/enquiries');
  main.innerHTML = `<div class="head-row"><div><h1>Enquiries</h1><p class="muted">Messages sent from the contact page.</p></div></div>
  ${list.map((e) => `<details class="enq ${e.is_read ? '' : 'unread'}" data-id="${e.id}"><summary><b>${esc(e.name)}</b><span class="muted">${esc(e.kind || 'Enquiry')}${e.event_date ? ` · ${esc(e.event_date)}` : ''}</span><span class="muted small">${esc(e.created_at)} UTC</span></summary>
    <div class="body"><dl class="facts"><dt>Email</dt><dd><a href="mailto:${esc(e.email)}">${esc(e.email)}</a></dd>${e.phone ? `<dt>Phone</dt><dd>${esc(e.phone)}</dd>` : ''}${e.place ? `<dt>Place</dt><dd>${esc(e.place)}</dd>` : ''}</dl>${esc(e.message)}
    <div class="row" style="margin-top:12px"><button class="ghost small" type="button" data-unread>Mark as unread</button><button class="danger small" type="button" data-del>Delete</button></div></div></details>`).join('') || '<p class="muted">No enquiries yet.</p>'}`;
  $$('.enq', main).forEach((d) => {
    const id = d.dataset.id;
    d.addEventListener('toggle', () => { if (d.open && d.classList.contains('unread')) { d.classList.remove('unread'); api('PATCH', `/api/admin/enquiries/${id}`, { is_read: 1 }); me.counts.unread = Math.max(0, me.counts.unread - 1); } });
    $('[data-unread]', d).addEventListener('click', async () => { await api('PATCH', `/api/admin/enquiries/${id}`, { is_read: 0 }); d.classList.add('unread'); d.open = false; });
    $('[data-del]', d).addEventListener('click', async () => { if (confirm('Delete this enquiry?')) { await api('DELETE', `/api/admin/enquiries/${id}`); d.remove(); } });
  });
}

// ---------- account ----------
async function viewAccount(main) {
  me = await api('GET', '/api/admin/me');
  const log = await api('GET', '/api/admin/activity');
  const NAMES = { login: 'Signed in', login_failed: 'Wrong password', code_failed: 'Wrong code', login_locked: 'Sign-in blocked (too many tries)', photo_upload: 'Uploaded', photo_delete: 'Deleted photo',
    gallery_create: 'Made gallery', gallery_delete: 'Deleted gallery', settings: 'Changed text', password_change: 'Changed password', '2fa_on': 'Turned on two-step sign-in', '2fa_off': 'Turned off two-step sign-in' };
  main.innerHTML = `<div class="head-row"><div><h1>Account and security</h1><p class="muted">Signed in as ${esc(me.user.username)}.</p></div></div>
  <section class="card"><h2>Two-step sign-in</h2>${me.user.totp_enabled
    ? `<p><span class="pill">On</span> Signing in needs your password and a code from your phone.</p><details><summary>Turn it off</summary><form id="off" style="margin-top:10px"><div class="grid2"><div class="field"><label for="op">Password</label><input id="op" type="password" autocomplete="current-password"></div><div class="field"><label for="oc">Current code</label><input id="oc" inputmode="numeric" maxlength="6"></div></div><button class="danger" type="submit">Turn off</button></form></details>`
    : `<p><span class="pill off">Off</span> Strongly recommended: with it on, a stolen password is not enough to get in.</p><div id="tfa"><button type="button" id="start">Set up two-step sign-in</button></div>`}</section>
  <section class="card"><h2>Change password</h2><form id="pw"><input type="text" autocomplete="username" value="${esc(me.user.username)}" hidden><div class="grid2"><div class="field"><label for="cur">Current password</label><input id="cur" type="password" autocomplete="current-password"></div>
  <div class="field"><label for="nw">New password</label><span class="hint">At least 12 characters. A short sentence works well.</span><input id="nw" type="password" autocomplete="new-password" minlength="12"></div></div><button type="submit">Change password</button></form></section>
  <section class="card"><h2>Recent activity</h2><div style="overflow:auto"><table><thead><tr><th>When (UTC)</th><th>What</th><th>Detail</th><th>From</th></tr></thead><tbody>
  ${log.map((l) => `<tr><td>${esc(l.at)}</td><td>${esc(NAMES[l.action] || l.action)}</td><td>${esc(l.detail)}</td><td class="muted">${esc(l.ip)}</td></tr>`).join('')}</tbody></table></div></section>`;
  $('#pw').addEventListener('submit', (e) => { e.preventDefault(); run($('#pw button'), async () => { const problem = passwordProblem($('#nw').value); if (problem) throw new Error(problem);
    await api('POST', '/api/admin/account/password', { current: await stretch(me.user.username, $('#cur').value), next: await stretch(me.user.username, $('#nw').value) }); $('#pw').reset(); toast('Password changed. Other devices were signed out.'); }); });
  $('#start')?.addEventListener('click', (e) => run(e.target, async () => {
    const r = await api('POST', '/api/admin/account/2fa/start');
    $('#tfa').innerHTML = `<ol><li>Open an authenticator app on your phone (Google Authenticator, Microsoft Authenticator or 1Password).</li><li>Scan this code, or type the key below.</li><li>Enter the 6-digit code it shows.</li></ol>
      <div class="row" style="align-items:flex-start;gap:20px"><div class="qr">${r.qr}</div><div><p class="small muted">Key</p><p><code class="secret">${esc(r.secret.match(/.{1,4}/g).join(' '))}</code></p>
      <form id="en"><div class="field"><label for="ec">6-digit code</label><input id="ec" inputmode="numeric" autocomplete="one-time-code" maxlength="6" style="max-width:160px"></div><button type="submit">Turn on</button></form></div></div>`;
    $('.qr svg')?.setAttribute('role', 'img'); $('.qr svg')?.setAttribute('aria-label', 'QR code for your authenticator app');
    $('#en').addEventListener('submit', (ev) => { ev.preventDefault(); run($('#en button'), async () => { await api('POST', '/api/admin/account/2fa/enable', { code: $('#ec').value }); toast('Two-step sign-in is on.'); viewAccount(main); }); });
  }));
  $('#off')?.addEventListener('submit', (e) => { e.preventDefault(); run($('#off button'), async () => { await api('POST', '/api/admin/account/2fa/disable', { key: await stretch(me.user.username, $('#op').value), code: $('#oc').value }); toast('Two-step sign-in is off.'); viewAccount(main); }); });
}

if (location.pathname === '/admin' || location.pathname === '/admin/') history.replaceState(null, '', '/admin/photos');
boot();
