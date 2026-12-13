// Makes the sized copies of a photo right here in the browser, so the server stays within Cloudflare's free plan.
// Resizing uses pica (Lanczos-type filter with gentle sharpening), the same kind of quality as desktop editors.
// The original file is never changed: it is uploaded byte for byte.
import createPica from './vendor/pica_main.mjs';

export const WIDTHS = [480, 800, 1200, 1600, 2400, 3200];
const QUALITY = { webp: 0.86, jpg: 0.9 };
let pica;
const resizer = () => (pica ||= createPica({ workerURL: new URL('./vendor/pica_worker.js', import.meta.url).href, features: ['js', 'wasm', 'ww'] }));

export function widthsFor(width) {
  const max = Math.min(width, WIDTHS.at(-1));
  const list = WIDTHS.filter((w) => w < max - 80);
  list.push(max);
  return list;
}
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export async function sha256(blob) { return hex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())); }

function canvas(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
const toBlob = (c, type, q) => new Promise((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error('This browser could not save the photo copy.'))), type, q));

let webpSupport;
async function canWebp() {
  if (webpSupport === undefined) {
    try { webpSupport = (await toBlob(canvas(2, 2), 'image/webp', 0.8)).type === 'image/webp'; } catch { webpSupport = false; }
  }
  return webpSupport;
}

async function decode(file) {
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { /* try the slower way */ }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.decoding = 'async'; img.src = url;
    await img.decode();
    return await createImageBitmap(img);
  } catch {
    throw new Error('This browser cannot open that file. Try a JPEG, or use Safari for HEIC photos.');
  } finally { URL.revokeObjectURL(url); }
}

/** Adds a small EXIF block with the artist and copyright to a JPEG made by the browser. */
async function withCopyright(blob, artist, copyright) {
  const ascii = (s) => String(s || '').replace(/©/g, '(c)').replace(/[^\x20-\x7e]/g, '').slice(0, 200);
  const fields = [[0x013b, ascii(artist)], [0x8298, ascii(copyright)]].filter(([, v]) => v);
  if (!fields.length) return blob;
  const enc = new TextEncoder();
  const ifdSize = 2 + fields.length * 12 + 4;
  let dataOffset = 8 + ifdSize;
  const data = []; const tiff = new DataView(new ArrayBuffer(8 + ifdSize));
  tiff.setUint16(0, 0x4949); tiff.setUint16(2, 42, true); tiff.setUint32(4, 8, true);
  tiff.setUint16(8, fields.length, true);
  fields.forEach(([tag, text], i) => {
    const bytes = enc.encode(`${text}\0`);
    const o = 10 + i * 12;
    tiff.setUint16(o, tag, true); tiff.setUint16(o + 2, 2, true); tiff.setUint32(o + 4, bytes.length, true);
    if (bytes.length <= 4) { bytes.forEach((b, j) => tiff.setUint8(o + 8 + j, b)); } else { tiff.setUint32(o + 8, dataOffset, true); data.push(bytes); dataOffset += bytes.length; }
  });
  tiff.setUint32(10 + fields.length * 12, 0, true);
  const exif = new Blob([enc.encode('Exif\0\0'), tiff.buffer, ...data]);
  const len = exif.size + 2;
  if (len > 65535) return blob;
  const head = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255]);
  return new Blob([head, exif, blob.slice(2)], { type: 'image/jpeg' });
}

/**
 * Returns { width, height, color, lqip, copies: [{ w, h, ext, file, bytes, sha256, blob }] }.
 * onStep(text) reports progress for the upload list.
 */
export async function makeCopies(file, { artist = '', copyright = '', onStep = () => {} } = {}) {
  onStep('Opening…');
  const bmp = await decode(file);
  const W = bmp.width, H = bmp.height;
  const webp = await canWebp();
  const copies = [];
  try {
    const widths = widthsFor(W).sort((a, b) => b - a);
    let smallest = null;
    for (const [n, w] of widths.entries()) {
      onStep(`Making copies ${n + 1} of ${widths.length}…`);
      const h = Math.max(1, Math.round((H * w) / W));
      const c = canvas(w, h);
      if (w === W) c.getContext('2d').drawImage(bmp, 0, 0);
      else await resizer().resize(bmp, c);
      const outs = [];
      if (webp) outs.push(['webp', await toBlob(c, 'image/webp', QUALITY.webp)]);
      outs.push(['jpg', await withCopyright(await toBlob(c, 'image/jpeg', QUALITY.jpg), artist, copyright)]);
      for (const [ext, blob] of outs) {
        const sum = await sha256(blob);
        copies.push({ w, h, ext, file: `${w}-${sum.slice(0, 10)}.${ext}`, bytes: blob.size, sha256: sum, blob });
      }
      if (smallest) { smallest.width = 0; smallest.height = 0; }
      smallest = c;
    }
    // A tiny blurred preview shown while the photo loads, and its main colour.
    const lw = 24, lh = Math.max(1, Math.round((H * lw) / W));
    const tiny = canvas(lw, lh), tctx = tiny.getContext('2d');
    tctx.imageSmoothingQuality = 'high';
    tctx.drawImage(smallest, 0, 0, lw, lh);
    const lqip = tiny.toDataURL(webp ? 'image/webp' : 'image/jpeg', 0.5);
    const dot = canvas(1, 1), dctx = dot.getContext('2d', { willReadFrequently: true });
    dctx.imageSmoothingQuality = 'high';
    dctx.drawImage(tiny, 0, 0, 1, 1);
    const [r, g, b] = dctx.getImageData(0, 0, 1, 1).data;
    const color = `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
    smallest.width = 0;
    return { width: W, height: H, color, lqip: lqip.length < 4000 ? lqip : '', copies };
  } finally { bmp.close(); }
}
