// Builds the public pages from one snapshot of the database. Rendering itself never waits on the database.
import { mergeSettings } from './db.js';
import { ASSET_VERSION } from './asset-version.js';

// Saamiu monogram (italic S in a ring), drawn in the text colour.
const BRAND_MARK = '<svg class="brand-mark" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><circle cx="50" cy="50" r="48.88" fill="none" stroke="currentColor" stroke-width="2.25"/><path fill="currentColor" d="M45.98 78.64Q43.81 78.64 41.37 78.17Q38.93 77.71 36.8 76.89Q34.66 76.08 33.42 74.99Q33.04 74.61 32.92 74.22Q32.8 73.83 32.96 73.06L35.13 60.89Q35.36 59.49 36.37 59.49Q37.3 59.49 37.3 61.04L37.38 64.07Q37.53 70.58 39.62 73.44Q41.72 76.31 46.44 76.31Q50.78 76.31 53.65 73.17Q56.52 70.03 56.52 64.76Q56.52 61.35 54.66 57.63Q52.8 53.91 49.47 50.19Q45.51 45.78 43.62 42.13Q41.72 38.49 41.72 34.46Q41.72 31.28 43.27 28.3Q44.82 25.32 47.96 23.34Q51.09 21.36 55.98 21.36Q62.72 21.36 66.28 24.39Q67.37 25.24 67.06 26.94L64.89 38.26Q64.66 39.42 63.8 39.42Q62.95 39.42 62.8 38.1L62.72 36.48Q62.41 30.2 60.98 26.9Q59.54 23.61 55.28 23.61Q52.18 23.61 50.32 25.01Q48.46 26.4 47.61 28.45Q46.75 30.51 46.75 32.52Q46.75 34.77 47.37 36.83Q47.99 38.88 49.51 41.16Q51.02 43.45 53.65 46.71Q57.37 51.12 59.46 55.15Q61.56 59.18 61.56 62.98Q61.56 67.55 59.5 71.08Q57.45 74.61 53.96 76.62Q50.47 78.64 45.98 78.64Z"/></svg>';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const paras = (text) => String(text || '').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
  .map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('\n');
const assetVersion = ASSET_VERSION;

// ---------- data ----------
/** Reads everything the public pages need in one round trip. */
export async function loadSnapshot(env) {
  const [s, p, g, gp] = await env.DB.batch([
    env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('site','about','contact')"),
    env.DB.prepare("SELECT id, uid, width, height, color, lqip, alt, caption, variants FROM photos WHERE status = 'ready' ORDER BY id DESC"),
    env.DB.prepare('SELECT id, kind, slug, title, description, cover_photo_id, published, position FROM galleries ORDER BY position, id'),
    env.DB.prepare('SELECT gallery_id, photo_id FROM gallery_photos ORDER BY position, photo_id'),
  ]);
  const photos = new Map();
  for (const row of p.results) photos.set(row.id, { ...row, variants: JSON.parse(row.variants || '[]') });
  const members = new Map();
  for (const r of gp.results) {
    const ph = photos.get(r.photo_id); if (!ph) continue;
    if (!members.has(r.gallery_id)) members.set(r.gallery_id, []);
    members.get(r.gallery_id).push(ph);
  }
  return { settings: mergeSettings(s.results), photos, galleries: g.results, members, base: '' };
}
const galleryPhotos = (snap, id) => snap.members.get(id) || [];
const publishedGalleries = (snap) => snap.galleries.filter((g) => g.kind === 'gallery' && g.published && galleryPhotos(snap, g.id).length);
const coverFor = (snap, g) => (g.cover_photo_id && snap.photos.get(g.cover_photo_id)) || galleryPhotos(snap, g.id)[0];
const photoById = (snap, id) => (id ? snap.photos.get(Number(id)) || null : null);

export function pictureData(p) {
  const v = p.variants;
  const by = (ext) => v.filter((x) => x.ext === ext).sort((a, b) => a.w - b.w);
  const url = (x) => `/media/${p.uid}/${x.file}`;
  const set = (ext) => by(ext).map((x) => `${url(x)} ${x.w}w`).join(', ');
  const jpgs = by('jpg');
  const mid = jpgs.find((x) => x.w >= 1200) || jpgs.at(-1);
  const big = jpgs.at(-1);
  return { avif: '', webp: set('webp'), jpg: set('jpg'), src: mid ? url(mid) : '', full: big ? url(big) : '' };
}

// ---------- pieces ----------
const ICONS = {
  instagram: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.2" cy="6.8" r=".6" class="dot"/></svg>',
  facebook: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 21v-7.5h2.6l.4-3H14V8.7c0-.9.3-1.5 1.5-1.5H17V4.5c-.3 0-1.2-.1-2.3-.1-2.3 0-3.7 1.4-3.7 3.9v2.2H8.5v3H11V21"/></svg>',
  whatsapp: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1.2-3.9A8 8 0 1 1 8 19z"/><path d="M9 8.5c0 3.2 3 6.4 6.5 6.6l1-1.4-2-1-1 .9c-1-.4-2.4-1.8-2.8-2.8l.9-1-1-2-1.4 1z" class="fill"/></svg>',
  email: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5.5" width="18" height="13" rx="1.5"/><path d="M3.5 6.5 12 13l8.5-6.5"/></svg>',
  tiktok: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3.8v10.8a3.6 3.6 0 1 1-3.6-3.6M14 3.8c.4 2.5 2.1 4.2 4.7 4.4"/></svg>',
  youtube: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.8" y="5.5" width="18.4" height="13" rx="3.6"/><path d="M10.2 9.2v5.6l4.8-2.8z" class="fill"/></svg>',
  pinterest: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.6"/><path d="M11.3 10.4 9.2 20.3M10.3 13.8c.5.9 1.4 1.4 2.6 1.4 2.4 0 3.9-2 3.9-4.5 0-2.4-2-4.2-4.7-4.2-3 0-4.7 2-4.7 4.3 0 1 .4 2 1.1 2.4"/></svg>',
  linkedin: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="2.6"/><path d="M8.2 10.6V16.4M8.2 7.6v.2M11.6 16.4v-5.8M11.6 13.2c0-1.6 1-2.7 2.4-2.7s2.2.9 2.2 2.7v3.2"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.6 4.5h4.2l10.6 15h-4.2zM18.8 4.5l-5.9 6.6M10.9 13.4 5.2 19.5"/></svg>',
  threads: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.4 10.6c-.6-2.1-2.1-3.2-4.2-3.2-2.5 0-4.2 1.9-4.2 4.6s1.7 4.6 4 4.6c2.2 0 3.6-1.5 3.6-3.4 0-1.6-1.2-2.6-3-2.6-1.6 0-2.7.8-2.7 1.9 0 1 .8 1.7 2 1.7 2.4 0 3.6-1.9 3.6-4.6M18.7 8.3C17.6 5.5 15.2 3.8 12 3.8 7 3.8 4 7.2 4 12s3 8.2 8 8.2c3.5 0 6-1.6 7.1-4.2"/></svg>',
  behance: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h4.4a2.3 2.3 0 0 1 0 4.6H3zM3 11.6h5a2.7 2.7 0 0 1 0 5.4H3zM3 7v10M14 13.6h6.8a3.4 3.4 0 1 0-1 2.6M14.6 7.4h5"/></svg>',
};
// Each network: settings key, label, and how a plain name becomes an address.
const NETWORKS = [
  ['instagram', 'Instagram', (h) => `https://instagram.com/${h}`],
  ['facebook', 'Facebook', (h) => `https://facebook.com/${h}`],
  ['tiktok', 'TikTok', (h) => `https://www.tiktok.com/@${h}`],
  ['youtube', 'YouTube', (h) => `https://www.youtube.com/@${h}`],
  ['pinterest', 'Pinterest', (h) => `https://pinterest.com/${h}`],
  ['linkedin', 'LinkedIn', (h) => `https://www.linkedin.com/in/${h}`],
  ['x', 'X', (h) => `https://x.com/${h}`],
  ['threads', 'Threads', (h) => `https://www.threads.net/@${h}`],
  ['behance', 'Behance', (h) => `https://www.behance.net/${h}`],
];
/** Turns what was typed in the admin (a name, @name or a full address) into a safe link, or '' if it can't. */
function profileUrl(value, make) {
  const v = String(value || '').trim();
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) { try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.toString() : ''; } catch { return ''; } }
  const h = v.replace(/^@/, '').replace(/^(www\.)?[a-z0-9.-]+\.[a-z]{2,}\/(@|in\/)?/i, '').replace(/\/+$/, '');
  return /^[\w.\-]{1,100}$/.test(h) ? make(h) : '';
}
export const profileLinks = (site) => NETWORKS.map(([k, label, make]) => [k, profileUrl(site[k], make), label]).filter(([, url]) => url);
function socialLinks(site, { max = 99, contact = true } = {}) {
  const out = profileLinks(site);
  if (contact && site.whatsapp) out.push(['whatsapp', `https://wa.me/${site.whatsapp.replace(/\D/g, '')}`, 'WhatsApp']);
  if (contact && site.email) out.push(['email', `mailto:${site.email}`, 'Email']);
  if (!out.length) return '';
  return `<ul class="social">${out.slice(0, max).map(([k, href, label]) => `<li><a href="${esc(href)}" rel="me noopener" ${k === 'email' ? '' : 'target="_blank"'} aria-label="${label}" title="${label}">${ICONS[k]}</a></li>`).join('')}</ul>`;
}

/** Email and phone written out in the footer, so they can be copied as well as tapped. */
function contactLine(site) {
  const bits = [];
  if (site.email) bits.push(`<a href="mailto:${esc(site.email)}">${esc(site.email)}</a>`);
  const tel = site.phone || site.whatsapp;
  if (tel) bits.push(`<a href="tel:${esc(tel.replace(/[^\d+]/g, ''))}">${esc(tel)}</a>`);
  return bits.length ? `<p class="foot-contact">${bits.join('<span aria-hidden="true"> · </span>')}</p>` : '';
}

function picture(p, { sizes, eager = false, high = false, cls = '' } = {}) {
  const d = pictureData(p);
  return `<picture>
${d.webp ? `<source type="image/webp" srcset="${d.webp}" sizes="${sizes}">` : ''}
<img src="${d.src}" srcset="${d.jpg}" sizes="${sizes}" width="${p.width}" height="${p.height}" alt="${esc(p.alt)}"${cls ? ` class="${cls}"` : ''} loading="${eager ? 'eager' : 'lazy'}" decoding="async"${high ? ' fetchpriority="high"' : ''}>
</picture>`;
}

/** Places photos in the shortest column, in reading order, for 2 and 3 columns. No script needed and nothing jumps. */
const GAP_UNITS = 2;
function placeWall(photos, cols) {
  const heights = new Array(cols).fill(1);
  return photos.map((p) => {
    const span = Math.max(20, Math.round((100 * p.height) / p.width)) + GAP_UNITS;
    let c = 0;
    for (let i = 1; i < cols; i++) if (heights[i] < heights[c] - 0.5) c = i;
    const row = heights[c];
    heights[c] += span;
    return { c: c + 1, r: row, s: span };
  });
}

export const WALL_SIZES = '(min-width: 900px) calc((100vw - 56px) / 3), calc((100vw - 18px) / 2)';
function wall(photos, { eagerCount = 4, label = 'Photographs' } = {}) {
  if (!photos.length) return '<p class="empty">Photos are on their way.</p>';
  const two = placeWall(photos, 2), three = placeWall(photos, 3);
  const items = photos.map((p, i) => {
    const d = pictureData(p);
    const style = `--c2:${two[i].c};--r2:${two[i].r};--c3:${three[i].c};--r3:${three[i].r};--s:${two[i].s};background:${p.color} url(${p.lqip}) center/cover`;
    const cap = p.caption ? ` data-caption="${esc(p.caption)}"` : '';
    return `<li style="${style}"><a href="${d.full}" data-webp="${d.webp}" data-jpg="${d.jpg}" data-w="${p.width}" data-h="${p.height}"${cap} aria-label="Open photo ${i + 1} of ${photos.length}${p.alt ? `: ${esc(p.alt)}` : ''}">${picture(p, { sizes: WALL_SIZES, eager: i < eagerCount, high: i < 2 })}</a></li>`;
  }).join('\n');
  return `<div class="wall-box"><ul class="wall" aria-label="${esc(label)}">\n${items}\n</ul></div>`;
}

function layout(snap, { title, description, path, body, image, jsonld = true, noindex = false }) {
  const s = snap.settings.site, c = snap.settings.contact, base = snap.base;
  const galleries = publishedGalleries(snap);
  const url = base + path;
  const ogImage = image ? base + pictureData(image).src : '';
  const fullTitle = title ? `${title} | ${s.name}` : `${s.name} | ${s.tagline}`;
  const current = (href) => (path === href || (href !== '/' && path.startsWith(href)) ? ' aria-current="page"' : '');
  const pfLinks = galleries.map((g) => `<li><a href="/portfolio/${esc(g.slug)}"${current(`/portfolio/${g.slug}`)}>${esc(g.title)}</a></li>`).join('');
  const portfolioNav = galleries.length
    ? `<li class="has-sub"><a href="/portfolio"${current('/portfolio')}>Portfolio</a><ul class="sub">${pfLinks}</ul></li>`
    : '';
  const nav = `<li><a href="/"${path === '/' ? ' aria-current="page"' : ''}>Home</a></li>${portfolioNav}<li><a href="/about"${current('/about')}>About</a></li><li><a href="/contact"${current('/contact')}>Contact</a></li>`;
  const ld = jsonld ? `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org', '@type': 'ProfessionalService', name: s.name, url: base + '/',
    description: s.description, image: ogImage || undefined, email: s.email || undefined, telephone: s.phone || undefined,
    address: { '@type': 'PostalAddress', addressLocality: s.location || undefined },
    sameAs: profileLinks(s).map(([, url]) => url),
  }).replace(/</g, '\\u003c')}</script>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(description || s.description)}">
${noindex ? '<meta name="robots" content="noindex">' : ''}
<link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(s.name)}">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(description || s.description)}">
<meta property="og:url" content="${esc(url)}">
${ogImage ? `<meta property="og:image" content="${esc(ogImage)}"><meta name="twitter:card" content="summary_large_image">` : ''}
<meta name="theme-color" content="#ffffff">
<link rel="preload" href="/assets/fonts/instrument-serif-latin-400-italic.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/site.css?v=${assetVersion}">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
<script src="/assets/site.js?v=${assetVersion}" defer></script>
${ld}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="head">
  <a class="brand" href="/" aria-label="${esc(s.name)}, home">${BRAND_MARK}<span class="brand-text"><span class="brand-name">${esc(s.wordmark || s.name)}</span><span class="brand-sub">photography</span></span></a>
  <nav class="nav" aria-label="Main"><ul>${nav}</ul></nav>
  ${socialLinks(s, { max: 4 })}
  <a class="menu-btn" href="#site-menu" aria-label="Menu" aria-haspopup="dialog"><span></span><span></span></a>
</header>
<main id="main">
${body}
</main>
<footer class="foot" id="site-menu">
  ${path === '/contact' ? '' : `<div class="foot-cta"><p class="foot-lead">${esc(c.footer_lead)}</p><a class="btn" href="/contact">${esc(c.footer_button || 'Get in touch')}</a></div>`}
  ${socialLinks(s)}
  ${contactLine(s)}
  <nav aria-label="Menu"><ul>${nav}</ul></nav>
  <p class="copy">© ${new Date().getFullYear()} ${esc(s.copyright || s.name)}${s.location ? ` · ${esc(s.location)}` : ''}</p>
</footer>
<dialog class="viewer" aria-label="Photo viewer">
  <figure><picture><source type="image/avif"><source type="image/webp"><img alt=""></picture><figcaption></figcaption></figure>
  <p class="count" aria-live="polite"></p>
  <button class="v-close" type="button" aria-label="Close" autofocus><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
  <button class="v-prev" type="button" aria-label="Previous photo"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 4 7 12l8 8"/></svg></button>
  <button class="v-next" type="button" aria-label="Next photo"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 4 8 8-8 8"/></svg></button>
</dialog>
</body>
</html>`;
}

// ---------- pages ----------
export function renderHome(snap) {
  const home = snap.galleries.find((g) => g.kind === 'home');
  let photos = home ? galleryPhotos(snap, home.id) : [];
  if (!photos.length) photos = [...snap.photos.values()].slice(0, 30);
  const s = snap.settings.site;
  const body = `<h1 class="vh">${esc(s.name)}: ${esc(s.tagline)}</h1>\n${wall(photos, { eagerCount: 6, label: 'Selected work' })}`;
  return layout(snap, { path: '/', body, image: photos[0] });
}

export function renderPortfolio(snap) {
  const gs = publishedGalleries(snap);
  const tiles = gs.map((g, i) => {
    const c = coverFor(snap, g);
    return `<li><a href="/portfolio/${esc(g.slug)}"><span class="tile" style="background:${c.color} url(${c.lqip}) center/cover">${picture(c, { sizes: '(min-width: 900px) 33vw, 50vw', eager: i < 4, cls: 'cover' })}</span><span class="tile-name">${esc(g.title)}</span></a></li>`;
  }).join('\n');
  const body = `<header class="page-head"><h1>Portfolio</h1></header>\n<ul class="tiles">${tiles || '<li class="empty">Galleries are on their way.</li>'}</ul>`;
  return layout(snap, { title: 'Portfolio', path: '/portfolio', body, image: gs[0] && coverFor(snap, gs[0]) });
}

export function renderGallery(snap, slug) {
  const g = snap.galleries.find((x) => x.slug === slug && x.kind === 'gallery' && x.published);
  if (!g) return null;
  const photos = galleryPhotos(snap, g.id);
  const body = `<header class="page-head"><h1>${esc(g.title)}</h1>${g.description ? `<div class="intro">${paras(g.description)}</div>` : ''}</header>\n${wall(photos, { label: g.title })}`;
  return layout(snap, { title: g.title, description: g.description ? g.description.slice(0, 160) : undefined, path: `/portfolio/${g.slug}`, body, image: coverFor(snap, g) });
}

export function renderAbout(snap) {
  const a = snap.settings.about;
  const p = photoById(snap, a.photo_id);
  const body = `<article class="about${p ? '' : ' no-photo'}">
${p ? `<div class="about-photo" style="background:${p.color} url(${p.lqip}) center/cover">${picture(p, { sizes: '(min-width: 900px) 40vw, 100vw', eager: true, high: true })}</div>` : ''}
<div class="about-text">
<h1>${esc(a.title)}</h1>
${a.lead ? `<p class="lead">${esc(a.lead)}</p>` : ''}
${paras(a.body)}
<p><a class="btn" href="/contact">Get in touch</a></p>
</div>
</article>`;
  return layout(snap, { title: a.title, description: a.lead || undefined, path: '/about', body, image: p });
}
export function renderContact(snap, { sent = false } = {}) {
  const c = snap.settings.contact, s = snap.settings.site;
  const opts = (c.types || []).map((t) => `<option>${esc(t)}</option>`).join('');
  const direct = [
    s.email && `<li>Email <a href="mailto:${esc(s.email)}">${esc(s.email)}</a></li>`,
    s.whatsapp && `<li>WhatsApp <a href="https://wa.me/${esc(s.whatsapp.replace(/\D/g, ''))}" rel="noopener" target="_blank">${esc(s.whatsapp)}</a></li>`,
    s.phone && `<li>Phone <a href="tel:${esc(s.phone.replace(/[^\d+]/g, ''))}">${esc(s.phone)}</a></li>`,
  ].filter(Boolean).join('');
  const body = `<section class="contact">
<header class="page-head"><h1>${esc(c.title)}</h1><div class="intro">${paras(c.intro)}</div>${direct ? `<ul class="direct">${direct}</ul>` : ''}</header>
<p class="sent" role="status" ${sent ? '' : 'hidden'} tabindex="-1">Thank you. Your message has arrived and you will hear back soon.</p>
<form class="enquiry" action="/api/enquiry" method="post" novalidate ${sent ? 'hidden' : ''}>
  <div class="errors" role="alert" tabindex="-1" hidden></div>
  <p class="req-note">Fields marked * are needed.</p>
  <div class="f"><label for="f-name">Your name *</label><input id="f-name" name="name" autocomplete="name" required maxlength="120"></div>
  <div class="f"><label for="f-email">Email *</label><input id="f-email" name="email" type="email" autocomplete="email" required maxlength="200"></div>
  <div class="f"><label for="f-phone">Phone or WhatsApp</label><input id="f-phone" name="phone" type="tel" autocomplete="tel" maxlength="40"></div>
  <div class="f"><label for="f-kind">What is it for?</label><select id="f-kind" name="kind"><option value="">Choose one</option>${opts}</select></div>
  <div class="f"><label for="f-date">Date</label><input id="f-date" name="event_date" type="date"></div>
  <div class="f"><label for="f-place">Place or island</label><input id="f-place" name="place" maxlength="120"></div>
  <div class="f wide"><label for="f-msg">Message *</label><textarea id="f-msg" name="message" rows="6" required maxlength="4000"></textarea></div>
  <div class="hp" aria-hidden="true"><label for="f-web">Leave empty</label><input id="f-web" name="website" tabindex="-1" autocomplete="off"></div>
  <input type="hidden" name="t" value="">
  <button class="btn" type="submit">Send message</button>
</form>
</section>`;
  return layout(snap, { title: c.title, path: sent ? '/contact' : '/contact', body });
}

export function renderNotFound(snap) {
  return layout(snap, { title: 'Page not found', path: '/404', noindex: true, jsonld: false,
    body: '<section class="page-head missing"><h1>That page is not here</h1><p><a class="btn" href="/">Back to the photos</a></p></section>' });
}

export function renderSitemap(snap) {
  const urls = ['/', '/portfolio', '/about', '/contact', ...publishedGalleries(snap).map((g) => `/portfolio/${g.slug}`)];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `<url><loc>${esc(snap.base + u)}</loc></url>`).join('\n')}\n</urlset>\n`;
}
