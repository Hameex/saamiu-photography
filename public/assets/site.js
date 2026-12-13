// Saamiu Photography: small enhancements. The site works without this file.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const X = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg>';

  // ---- mobile menu ----
  const btn = $('.menu-btn');
  if (btn) {
    const dlg = document.createElement('dialog');
    dlg.className = 'menu-dlg';
    dlg.setAttribute('aria-label', 'Menu');
    const links = $('.foot nav ul').cloneNode(true);
    links.className = 'links';
    const social = $('.foot .social');
    dlg.innerHTML = `<div class="inner"></div><button class="close" type="button" aria-label="Close menu">${X}</button>`;
    $('.inner', dlg).append(links);
    if (social) $('.inner', dlg).append(social.cloneNode(true));
    document.body.append(dlg);
    btn.setAttribute('role', 'button');
    btn.addEventListener('click', (e) => { e.preventDefault(); dlg.showModal(); btn.setAttribute('aria-expanded', 'true'); });
    $('.close', dlg).addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => { btn.setAttribute('aria-expanded', 'false'); });
  }

  // ---- photo viewer ----
  const viewer = $('.viewer');
  const items = $$('.wall a');
  if (viewer && items.length) {
    const img = $('img', viewer), [avif, webp] = $$('source', viewer), cap = $('figcaption', viewer), count = $('.count', viewer);
    let i = 0, opener = null;
    const sizesFor = (a) => {
      const w = +a.dataset.w, h = +a.dataset.h;
      const px = Math.min(innerWidth, Math.max(200, innerHeight - 110) * (w / h));
      return `${Math.ceil(px)}px`;
    };
    const show = (n) => {
      i = (n + items.length) % items.length;
      const a = items[i], sizes = sizesFor(a);
      img.removeAttribute('src');
      avif.srcset = a.dataset.avif || ''; avif.sizes = sizes;
      webp.srcset = a.dataset.webp || ''; webp.sizes = sizes;
      img.sizes = sizes; img.srcset = a.dataset.jpg; img.src = a.href;
      img.width = +a.dataset.w; img.height = +a.dataset.h;
      img.alt = $('img', a).alt;
      cap.textContent = a.dataset.caption || '';
      count.textContent = `${i + 1} / ${items.length}`;
      // warm up the next photo
      const nx = items[(i + 1) % items.length];
      const pre = new Image(); pre.sizes = sizesFor(nx); pre.srcset = nx.dataset.jpg;
    };
    items.forEach((a, n) => a.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
      e.preventDefault(); opener = a; show(n); viewer.showModal();
    }));
    $('.v-prev', viewer).addEventListener('click', () => show(i - 1));
    $('.v-next', viewer).addEventListener('click', () => show(i + 1));
    $('.v-close', viewer).addEventListener('click', () => viewer.close());
    viewer.addEventListener('close', () => { img.removeAttribute('src'); opener?.focus(); });
    viewer.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') { e.preventDefault(); show(i + 1); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); show(i - 1); }
    });
    let x0 = null, y0 = 0;
    viewer.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
    viewer.addEventListener('touchend', (e) => {
      if (x0 === null) return;
      const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) show(i + (dx < 0 ? 1 : -1));
      else if (dy > 90 && Math.abs(dy) > Math.abs(dx)) viewer.close();
      x0 = null;
    });
    addEventListener('resize', () => { if (viewer.open) { const s = sizesFor(items[i]); img.sizes = avif.sizes = webp.sizes = s; } });
  }

  // ---- enquiry form ----
  const form = $('.enquiry');
  if (form) {
    const errors = $('.errors', form), sent = $('.sent');
    const field = (name) => form.elements[name];
    if (field('t')) field('t').value = String(Date.now());
    const setErr = (el, msg) => {
      const box = el.closest('.f'); let m = $('.msg', box);
      if (msg) {
        if (!m) { m = document.createElement('p'); m.className = 'msg'; m.id = `${el.id}-msg`; box.append(m); }
        m.textContent = msg; el.setAttribute('aria-invalid', 'true'); el.setAttribute('aria-describedby', m.id);
      } else { m?.remove(); el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); }
    };
    const check = () => {
      const list = [];
      const name = field('name'), email = field('email'), msg = field('message'), date = field('event_date');
      const add = (el, text) => { list.push([el, text]); setErr(el, text); };
      [name, email, msg, date].forEach((el) => setErr(el, ''));
      if (!name.value.trim()) add(name, 'Enter your name.');
      if (!email.value.trim()) add(email, 'Enter your email address.');
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) add(email, 'Enter an email address like name@example.com.');
      if (!msg.value.trim()) add(msg, 'Write a short message.');
      if (date.value && date.value < new Date().toISOString().slice(0, 10)) add(date, 'Choose a date from today onwards.');
      return list;
    };
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const list = check();
      if (list.length) {
        errors.hidden = false;
        errors.innerHTML = `<strong>Please fix ${list.length === 1 ? 'this' : `these ${list.length} things`}:</strong><ul>${list.map(([el, t]) => `<li><a href="#${el.id}">${t}</a></li>`).join('')}</ul>`;
        errors.focus();
        return;
      }
      errors.hidden = true;
      if (form.dataset.preview) { form.hidden = true; sent.textContent = 'This is a preview, so nothing was sent. On the live site this message goes to the admin inbox.'; sent.hidden = false; sent.focus(); return; }
      const button = $('button[type=submit]', form);
      button.disabled = true; button.textContent = 'Sending…';
      try {
        const res = await fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(Object.fromEntries(new FormData(form))) });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || 'The message could not be sent. Please try again in a minute.');
        form.hidden = true; sent.hidden = false; sent.focus();
      } catch (err) {
        errors.hidden = false; errors.textContent = err.message; errors.focus();
      } finally { button.disabled = false; button.textContent = 'Send message'; }
    });
  }
})();
