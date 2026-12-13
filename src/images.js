import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import sharp from 'sharp';
import { db, getSettings } from './db.js';
import { config, paths } from './config.js';

sharp.cache(false);            // keep memory flat on a small server
// Threads used to make copies. Keep 1 on a small server (512 MB) so big photos never run out of memory.
sharp.concurrency(Number(process.env.SHARP_CONCURRENCY) || Math.max(1, Math.min(4, (await import('node:os')).availableParallelism())));

const ACCEPTED = new Set(['jpeg', 'png', 'webp', 'avif', 'heif', 'tiff']);
const EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', avif: 'avif', heif: 'heic', tiff: 'tif' };

export class UploadError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

/** Saves an uploaded stream untouched as the original, after checking it really is a photo. */
export async function saveOriginal(stream, originalName) {
  const uid = crypto.randomBytes(9).toString('base64url');
  const tmp = path.join(paths.originals, `.upload-${uid}`);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      if (bytes > config.maxUploadBytes) return cb(new UploadError(`That file is over ${Math.round(config.maxUploadBytes / 1048576)} MB.`, 413));
      hash.update(chunk); cb(null, chunk);
    },
  });
  try {
    await pipeline(stream, meter, fs.createWriteStream(tmp, { mode: 0o600 }));
    if (stream.truncated) throw new UploadError(`That file is over ${Math.round(config.maxUploadBytes / 1048576)} MB.`, 413);
    let meta;
    try { meta = await sharp(tmp, { limitInputPixels: config.maxInputPixels, failOn: 'error' }).metadata(); }
    catch { throw new UploadError('That file is not a photo this site can use. Use JPEG, PNG, WebP, AVIF, HEIC or TIFF.'); }
    if (!ACCEPTED.has(meta.format)) throw new UploadError('That file type is not accepted. Use JPEG, PNG, WebP, AVIF, HEIC or TIFF.');
    const digest = hash.digest('hex');
    const dupe = db.prepare('SELECT id FROM photos WHERE hash = ?').get(digest);
    if (dupe) { await fsp.rm(tmp, { force: true }); return { duplicateOf: dupe.id }; }
    const file = `${uid}.${EXT[meta.format]}`;
    await fsp.rename(tmp, path.join(paths.originals, file));
    // Width and height as the photo is meant to be seen (after camera rotation).
    const swap = (meta.orientation || 1) >= 5;
    const width = swap ? meta.height : meta.width, height = swap ? meta.width : meta.height;
    const name = String(originalName || 'photo').slice(0, 200);
    const alt = name.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').replace(/\b(img|dsc|_?mg)\s*\d+\b/gi, '').trim();
    const id = Number(db.prepare(`INSERT INTO photos(uid, original_name, original_file, format, width, height, bytes, hash, alt)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(uid, name, file, meta.format, width, height, bytes, digest, alt).lastInsertRowid);
    enqueue(id);
    return { id };
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    throw e;
  }
}

/** Widths to make for a photo: the standard steps below its own width, plus its own width (capped). */
export function widthsFor(width) {
  const max = Math.min(width, config.widths.at(-1));
  const list = config.widths.filter((w) => w < max - 80);
  list.push(max);
  return list;
}

/** Makes the sized copies. The original file is only ever read. */
export async function processPhoto(id) {
  const p = db.prepare('SELECT * FROM photos WHERE id = ?').get(id);
  if (!p) return;
  const src = path.join(paths.originals, p.original_file);
  const outDir = path.join(paths.media, p.uid);
  const tmpDir = `${outDir}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  await fsp.mkdir(tmpDir, { recursive: true });
  try {
    const settings = getSettings();
    const copyright = `© ${new Date().getFullYear()} ${settings.site.copyright || settings.site.name}`;
    const base = () => sharp(src, { limitInputPixels: config.maxInputPixels }).rotate();
    // Colour placeholder and a tiny blurred preview shown while the photo loads
    const { dominant } = await base().resize(64).stats();
    const color = '#' + [dominant.r, dominant.g, dominant.b].map((v) => v.toString(16).padStart(2, '0')).join('');
    const tiny = await base().resize(20).blur(0.6).webp({ quality: 40 }).toBuffer();
    const lqip = `data:image/webp;base64,${tiny.toString('base64')}`;

    const variants = [];
    const q = config.quality;
    for (const w of widthsFor(p.width)) {
      const h = Math.round((p.height * w) / p.width);
      const resized = () => base().resize({ width: w, kernel: 'lanczos3', withoutEnlargement: true }).keepIccProfile();
      const jobs = [
        ['avif', resized().avif({ quality: q.avif, effort: 4, chromaSubsampling: '4:4:4' })],
        ['webp', resized().webp({ quality: q.webp, effort: 5, smartSubsample: true })],
        ['jpg', resized().withExif({ IFD0: { Copyright: copyright, Artist: settings.site.name } }).jpeg({ quality: q.jpeg, mozjpeg: true, chromaSubsampling: '4:4:4' })],
      ];
      for (const [ext, img] of jobs) {
        const buf = await img.toBuffer();
        const tag = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);
        const file = `${w}-${tag}.${ext}`;
        await fsp.writeFile(path.join(tmpDir, file), buf);
        variants.push({ w, h, ext, file, bytes: buf.length });
      }
    }
    await fsp.rm(outDir, { recursive: true, force: true });
    await fsp.rename(tmpDir, outDir);
    db.prepare(`UPDATE photos SET status='ready', error='', color=?, lqip=?, variants=?, updated_at=datetime('now') WHERE id=?`)
      .run(color, lqip, JSON.stringify(variants), id);
    onReady?.(id);
  } catch (e) {
    await fsp.rm(tmpDir, { recursive: true, force: true });
    db.prepare(`UPDATE photos SET status='failed', error=?, updated_at=datetime('now') WHERE id=?`).run(String(e.message).slice(0, 300), id);
    throw e;
  }
}

// One photo at a time, in the background, so uploads return quickly and the site stays fast.
const queue = [];
let running = false;
let onReady = null;
export function setOnReady(fn) { onReady = fn; }
export function enqueue(id) { if (!queue.includes(id)) queue.push(id); drain(); }
export function queueLength() { return queue.length + (running ? 1 : 0); }
async function drain() {
  if (running) return;
  running = true;
  while (queue.length) {
    const id = queue.shift();
    try { await processPhoto(id); } catch (e) { console.error(`photo ${id} failed:`, e.message); }
  }
  running = false;
}
export async function whenIdle() { while (queue.length || running) await new Promise((r) => setTimeout(r, 100)); }

// Restart unfinished work after a restart.
for (const r of db.prepare("SELECT id FROM photos WHERE status = 'processing'").all()) enqueue(r.id);

export async function deletePhotoFiles(p) {
  await fsp.rm(path.join(paths.media, p.uid), { recursive: true, force: true });
  await fsp.rm(path.join(paths.originals, p.original_file), { force: true });
}

/** Builds the <picture> data for a photo. */
export function pictureData(p) {
  const v = typeof p.variants === 'string' ? JSON.parse(p.variants) : p.variants;
  const by = (ext) => v.filter((x) => x.ext === ext).sort((a, b) => a.w - b.w);
  const url = (x) => `/media/${p.uid}/${x.file}`;
  const set = (ext) => by(ext).map((x) => `${url(x)} ${x.w}w`).join(', ');
  const jpgs = by('jpg');
  const mid = jpgs.find((x) => x.w >= 1200) || jpgs.at(-1);
  const big = { avif: by('avif').at(-1), webp: by('webp').at(-1), jpg: jpgs.at(-1) };
  return {
    avif: set('avif'), webp: set('webp'), jpg: set('jpg'),
    src: mid ? url(mid) : '', full: big.jpg ? url(big.jpg) : '',
    fullAvif: big.avif ? url(big.avif) : '', fullWebp: big.webp ? url(big.webp) : '',
  };
}
