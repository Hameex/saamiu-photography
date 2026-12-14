# Saamiu Photography

Website and admin for Saamiu Photography, a photographer in the Maldives. Mobile first, fast, and built to run on Cloudflare's free plan.

To put it online, follow [DEPLOY.md](DEPLOY.md).

## What it does

- **Public site**: a photo wall on the home page, portfolio galleries, a full-screen photo viewer, About and Contact pages, sitemap and social sharing tags. Pages work without JavaScript.
- **Admin** at `/admin`: upload photos, arrange the home page and galleries by dragging, edit page text and site details, read enquiries from the contact form, and manage the account.
- **Photo quality**: the original file is stored byte for byte and can be downloaded again. The admin page makes the copies the site shows in your browser before uploading: WebP and JPEG at 480 to 3200 pixels wide, resized with a high-quality filter (pica, Lanczos-type with gentle sharpening), rotated the right way, with the copyright and name written into each JPEG and location data left out. Visitors get the right size for their screen.
- **Speed**: pages are built once after each change and kept in memory; photos and site files are cached by browsers for a year; a tiny blurred preview shows while each photo loads, and the wall is laid out on the server so nothing jumps.
- **Security**: passwords are stretched in the browser (PBKDF2, 600,000 rounds) so the server never sees them; optional two-step sign-in codes; sign-in lockout after 5 wrong tries; HttpOnly SameSite=Strict session cookies; CSRF tokens and same-site checks on every change; strict Content Security Policy and other security headers; an activity log; every upload is checked for its size and file type, and files up to 8 MB also against their SHA-256 hash.

## Files

- `src/worker.js` routes, page cache, photos from the photo databases, contact form
- `src/render.js` the public pages
- `src/admin-api.js` the admin API, including the four-step upload
- `src/auth.js` sessions, password keys, two-step codes
- `src/files.js` photo storage in the free D1 databases (files cut into 1.5 MB pieces)
- `src/db.js` database tables (made automatically on first run) and defaults
- `public/assets` site CSS, JavaScript, fonts
- `public/admin` the admin page; `photo-copies.js` makes the sized copies
- `wrangler.jsonc` Cloudflare settings

## Working on it locally

```
npm install
cp .dev.vars.example .dev.vars
npm run dev
```

Then open http://localhost:8787/admin and use the `SETUP_CODE` from `.dev.vars`. A full browser test is in `test/e2e.browser.mjs`.
