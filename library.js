// Flip PDF — library: shelves, tags, status lists, wishlist, bookmarks & notes, backup.
// Talks to the reader (app.js) through window.FlipReader and the 'flip:open' / 'flip:page' events.
import * as pdfjsLib from './vendor/pdf.min.mjs';
import * as db from './db.js';
import { makeZip, readZip } from './zip.js';
import { pdfParams } from './pdfopts.js';
import { initCommunity, PAGES } from './community.js';
pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get: (k, d) => { try { return localStorage.getItem('flippdf:' + k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem('flippdf:' + k, v); } catch {} },
};

const BUILD = 8;
const STATUS = { unread: 'Unread', reading: 'Reading', later: 'Read later', finished: 'Finished' };
const FILTERS = { all: 'All books', reading: 'Reading now', later: 'Read later', finished: 'Finished', fav: 'Favorites' };
const PRIORITY = { 1: 'High', 2: 'Normal', 3: 'Low' };

let com = null;   // the community pages (community.js)
const L = {
  books: new Map(), shelves: [], wish: [], marks: [],
  route: { name: 'library', key: 'all' },
  q: '', tag: null,
  sort: store.get('sort', 'recent'), layout: store.get('view', 'grid'), pick: null,
  selecting: false, selected: new Set(),
  covers: new Map(),            // book id -> { blob, url }
  fileMode: { type: 'add' },    // what the hidden file input is currently for
  readerId: null, page: 0, last: 0, bookMarks: [],
  sheetId: null, group: store.get('group','none'), visited: null, visTimer: null, hl: false, hlColor: store.get('hlColor','#ffd54a'),
};

/* ---------------- small UI helpers ---------------- */
let toastTimer;
function toast(msg, ms = 3200) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function busy(text, progress) {
  $('overlay').hidden = false; $('overlayText').textContent = text;
  $('meterWrap').hidden = progress == null;
  if (progress != null) $('meter').style.width = Math.round(progress * 100) + '%';
}
const unbusy = () => ($('overlay').hidden = true);
const fmtBytes = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
const fmtDate = (t) => (t ? new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const cleanTitle = (name) => name.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();

function visCount(b) { return b.visited ? (b.visited.match(/1/g) || []).length : 0; }
function pct(b) {
  if (b.visited && b.pages) return Math.min(100, Math.round(visCount(b) / b.pages * 100));
  return b.status === 'finished' ? 100 : 0;
}
function coverUrl(b) {
  if (!b.cover) return '';
  const c = L.covers.get(b.id);
  if (c && c.blob === b.cover) return c.url;
  if (c) URL.revokeObjectURL(c.url);
  const url = URL.createObjectURL(b.cover);
  L.covers.set(b.id, { blob: b.cover, url });
  return url;
}
const coverHtml = (b, cls = '') => {
  const u = coverUrl(b);
  return u ? `<img class="${cls}" src="${u}" alt="" draggable="false">`
    : `<div class="ph ${cls}"><span>${esc(b.title)}</span></div>`;
};

/* ---------------- dialogs ---------------- */
function openDialog(html) {
  const d = $('dialog');
  d.innerHTML = `<div class="modal-bg" data-x></div><div class="dlg" role="dialog" aria-modal="true">${html}</div>`;
  d.hidden = false; return d;
}
function closeDialog() { const d = $('dialog'); d.hidden = true; d.innerHTML = ''; }

function askText({ title, label = '', value = '', ok = 'Save', placeholder = '' }) {
  return new Promise((resolve) => {
    const d = openDialog(`<h3>${esc(title)}</h3>
      <label class="fld">${esc(label)}<input id="dlgInput" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="120"></label>
      <div class="dlg-btns"><button class="btn" data-x>Cancel</button><button class="btn primary" id="dlgOk">${esc(ok)}</button></div>`);
    const inp = $('dlgInput'); inp.focus(); inp.select();
    const done = (v) => { closeDialog(); resolve(v); };
    d.onclick = (e) => { if (e.target.closest('[data-x]')) done(null); else if (e.target.closest('#dlgOk')) done(inp.value.trim() || null); };
    inp.onkeydown = (e) => { if (e.key === 'Enter') done(inp.value.trim() || null); };
  });
}
function pickOne({ title, options, note = '' }) {
  return new Promise((resolve) => {
    const d = openDialog(`<h3>${esc(title)}</h3>${note ? `<p class="dlg-note">${esc(note)}</p>` : ''}
      <div class="dlg-list">${options.map((o) => `<button class="dlg-opt" data-v="${esc(o.value)}">${esc(o.label)}${o.sub ? `<small>${esc(o.sub)}</small>` : ''}</button>`).join('')}</div>
      <div class="dlg-btns"><button class="btn" data-x>Cancel</button></div>`);
    d.onclick = (e) => {
      const o = e.target.closest('[data-v]');
      if (o) { closeDialog(); resolve(o.dataset.v); } else if (e.target.closest('[data-x]')) { closeDialog(); resolve(null); }
    };
  });
}
function confirmBox({ title, msg, ok = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const d = openDialog(`<h3>${esc(title)}</h3><p class="dlg-note">${esc(msg)}</p>
      <div class="dlg-btns"><button class="btn" data-x>Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" id="dlgOk">${esc(ok)}</button></div>`);
    d.onclick = (e) => {
      if (e.target.closest('#dlgOk')) { closeDialog(); resolve(true); } else if (e.target.closest('[data-x]')) { closeDialog(); resolve(false); }
    };
  });
}

/* ---------------- data ---------------- */
async function loadAll() {
  const [b, s, w, m] = await Promise.all([db.books.all(), db.shelves.all(), db.wish.all(), db.marks.all()]);
  L.books = new Map(b.map((x) => [x.id, x]));
  L.shelves = s.sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0));
  L.wish = w; L.marks = m;
}
async function saveBook(b) { await db.books.put(b); L.books.set(b.id, b); }

/* ---------------- importing PDFs ---------------- */
async function renderCover(page) {
  const v1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: 360 / v1.width });
  const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext('2d', { alpha: false }); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8));
  c.width = c.height = 0;
  return blob;
}
const looksJunk = (t) => !t || /^(untitled|microsoft word|document\d*|\w+\.(docx?|indd|pdf))/i.test(t.trim()) || t.length < 2;

async function importOne(file, wish) {
  const fp = `${file.name}|${file.size}`;
  const dup = [...L.books.values()].find((b) => b.fp === fp);
  if (dup) return { book: dup, isNew: false };
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjsLib.getDocument(pdfParams(data)).promise;
  let info = {}; try { info = (await pdf.getMetadata()).info || {}; } catch {}
  const p1 = await pdf.getPage(1);
  const v1 = p1.getViewport({ scale: 1 });
  let cover = null; try { cover = await renderCover(p1); } catch (e) { console.warn('cover', e); }
  const book = {
    id: db.uid(), fp,
    title: (wish && wish.title) || (looksJunk(info.Title) ? cleanTitle(file.name) : String(info.Title).trim()),
    author: (wish && wish.author) || String(info.Author || '').trim(),
    fileName: file.name, size: file.size, pages: pdf.numPages, ratio: v1.width / v1.height,
    addedAt: Date.now(), openedAt: 0, progress: 0, status: 'unread', shelves: [], tags: [], category: '', visited: '', fav: false, rating: 0, cover,
  };
  // if the user is looking at a shelf, put new books straight onto it
  if (L.route.name === 'shelf' && L.shelves.some((s) => s.id === L.route.key)) book.shelves.push(L.route.key);
  await db.files.put({ id: book.id, blob: file });
  await saveBook(book);
  try { pdf.loadingTask.destroy(); } catch {}
  return { book, isNew: true };
}

async function importFiles(list, opts = {}) {
  const pdfs = [...list].filter((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
  if (!pdfs.length) { toast('Please choose PDF files.'); return []; }
  const out = []; let dupes = 0, failed = 0;
  for (let i = 0; i < pdfs.length; i++) {
    busy(`Adding ${i + 1} of ${pdfs.length}: ${pdfs[i].name}`, i / pdfs.length);
    try {
      const r = await importOne(pdfs[i], opts.wish);
      if (r.isNew) out.push(r.book); else { dupes++; if (pdfs.length === 1) out.push(r.book); }
    } catch (e) {
      console.error(e); failed++;
      toast(e && e.name === 'PasswordException' ? `${pdfs[i].name} is password-protected` : `Couldn't add ${pdfs[i].name}`, 4500);
    }
  }
  unbusy();
  if (out.length) db.requestPersistence();
  if (opts.wish && out.length) { await db.wish.del(opts.wish.id); L.wish = L.wish.filter((w) => w.id !== opts.wish.id); }
  render();
  if (out.length === 1 && pdfs.length === 1 && opts.open) { location.hash = '#/read/' + out[0].id; return out; }
  if (opts.silent) return out;
  const added = out.filter((b) => !b._dup).length;
  if (added) toast(`Added ${added} book${added > 1 ? 's' : ''}${dupes ? ` (${dupes} already in library)` : ''}`);
  else if (dupes && !failed) toast('That book is already in your library');
  return out;
}

/* ---------------- list helpers ---------------- */
function booksForRoute() {
  const r = L.route; let arr = [...L.books.values()];
  if (r.name === 'shelf') arr = arr.filter((b) => b.shelves.includes(r.key));
  else if (r.name === 'cat') arr = arr.filter((b) => (b.category || '') === r.key);
  else if (r.key === 'fav') arr = arr.filter((b) => b.fav);
  else if (r.key !== 'all') arr = arr.filter((b) => b.status === r.key);
  return arr;
}
function applySearchSort(arr) {
  const q = L.q.trim().toLowerCase();
  if (q) arr = arr.filter((b) => `${b.title} ${b.author} ${b.category || ''} ${b.tags.join(' ')}`.toLowerCase().includes(q));
  if (L.tag) arr = arr.filter((b) => b.tags.includes(L.tag));
  const cmp = {
    recent: (a, b) => (b.openedAt || b.addedAt) - (a.openedAt || a.addedAt),
    added: (a, b) => b.addedAt - a.addedAt,
    title: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }),
    author: (a, b) => (a.author || '~').localeCompare(b.author || '~', undefined, { sensitivity: 'base' }) || a.title.localeCompare(b.title),
    progress: (a, b) => pct(b) - pct(a),
  }[L.sort] || (() => 0);
  return arr.sort(cmp);
}

/* ---------------- rendering: sidebar ---------------- */
function counts() {
  const all = [...L.books.values()];
  return {
    all: all.length, reading: all.filter((b) => b.status === 'reading').length, later: all.filter((b) => b.status === 'later').length,
    finished: all.filter((b) => b.status === 'finished').length, fav: all.filter((b) => b.fav).length,
  };
}
function categoriesSide(r) {
  const m = new Map();
  for (const b of L.books.values()) { const c = b.category || ''; if (c) m.set(c, (m.get(c) || 0) + 1); }
  if (!m.size) return '';
  return `<div class="side-h"><span>Categories</span></div>` + [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([c, n]) => `<a class="side-item${r.name === 'cat' && r.key === c ? ' on' : ''}" href="#/cat/${encodeURIComponent(c)}"><span>${esc(c)}</span><b>${n}</b></a>`).join('');
}
function toggleMenu(open) {
  document.body.classList.toggle('menu-open', open); $('side').inert = !open; $('scrim').hidden = !open; $('screen').classList.toggle('aside', open); $('btnMenu').setAttribute('aria-expanded', String(open));
  if (open) $('side').querySelector('.side-item')?.focus(); 
}
$('btnMenu').onclick = () => toggleMenu(!document.body.classList.contains('menu-open'));
$('scrim').onclick = () => toggleMenu(false);
$('side').addEventListener('click', (e) => { if (e.target.closest('.side-item')) toggleMenu(false); });
window.addEventListener('hashchange', () => toggleMenu(false));

const ICON = {
  all: 'M12 6.500C9.500 4.700 6.500 4.300 3 4.800v13.700c3.500-.5 6.500-.1 9 1.700 2.500-1.800 5.500-2.200 9-1.700V4.800c-3.500-.5-6.500-.1-9 1.700zM12 6.500v13.700', reading: 'M6.500 3.500h11v17L12 16.700 6.500 20.500z',
  later: 'M12 3.500a8.500 8.500 0 1 0 0 17 8.500 8.500 0 0 0 0-17zM12 7.500V12l3.200 2', finished: 'M12 3.500a8.500 8.500 0 1 0 0 17 8.500 8.500 0 0 0 0-17zM8.300 12.200l2.600 2.600 4.900-5.300',
  fav: 'M12 20S3.500 14.800 3.500 8.900A4.600 4.600 0 0 1 12 6.500a4.600 4.600 0 0 1 8.500 2.400C20.500 14.800 12 20 12 20z', wish: 'M12 3.800l2.500 5.200 5.700.8-4.100 4 1 5.700-5.100-2.700-5.100 2.700 1-5.700-4.100-4 5.700-.8z',
  notes: 'M13 4.500H4.500v15h15V11M19.700 3.300l1 1L12.500 13l-2.300.8.8-2.300z', shelf: 'M4 19.500h16M6 19.500v-13h3v13M10.500 19.500v-15h3v15M15.300 7.500l2.800-.8 3 12.800',
  share: 'M8.300 10.700l6.900-3.900M8.300 13.300l6.900 3.900M6 9.400a2.600 2.600 0 1 0 0 5.200 2.600 2.600 0 0 0 0-5.200zM17.500 2.900a2.600 2.600 0 1 0 0 5.200 2.600 2.600 0 0 0 0-5.200zM17.500 15.900a2.600 2.600 0 1 0 0 5.200 2.600 2.600 0 0 0 0-5.200z', left: 'M15 5l-7 7 7 7', right: 'M9 5l7 7-7 7', look2: 'M11 4.500a6.500 6.500 0 1 0 0 13 6.500 6.500 0 0 0 0-13zM16 16l4.500 4.500',
  discover: 'M12 3.500a8.500 8.500 0 1 0 0 17 8.500 8.500 0 0 0 0-17zM15.800 8.200l-2.300 5.300-5.300 2.300 2.300-5.300z', studio: 'M4 20l1-4.500L16.500 4l3.500 3.500L8.500 19 4 20zM14 6.500l3.500 3.500', queue: 'M4.500 6.500l1.500 1.500 2.500-3M4.500 13l1.500 1.500 2.500-3M12 7h7.500M12 13.500h7.500M4.800 19h.1M12 19.500h7.500',
  look: 'M19.500 14.200A8 8 0 0 1 9.800 4.500a8 8 0 1 0 9.700 9.700z',
  back: 'M10 4.500H4.500v15H10M9 12h11M16 8l4 4-4 4', add: 'M12 4v11M7.500 10.500L12 15l4.500-4.500M4.500 19.500h15',
};
const icon = (k, n = 24) => `<svg viewBox="0 0 24 24" width="${n}" height="${n}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICON[k]}"/></svg>`;
function renderSide() {
  const c = counts(), r = L.route, dark = document.body.dataset.theme === 'dark', cats = new Map();
  for (const b of L.books.values()) if (b.category) cats.set(b.category, (cats.get(b.category) || 0) + 1);
  const item = (href, ic, label, n, on) => `<a class="side-item${on ? ' on' : ''}" href="${href}"${on ? ' aria-current="page"' : ''}>${icon(ic)}<span>${esc(label)}</span>${n ? `<b>${n}</b>` : ''}</a>`;
  const me = com?.me, who = me?.ready ? `<a class="who" href="#/author/${esc(me.handle)}">${com.face(me, 52)}<div><strong>${esc(me.name)}</strong>` : `<div class="who"><img src="icons/icon-192.png" alt="" width="52" height="52"><div><strong>Flip PDF</strong>`;
  $('side').innerHTML = `${who}<small>${c.all} book${c.all === 1 ? '' : 's'}${c.reading ? `, ${c.reading} open` : ''}</small></div>${me?.ready ? '</a>' : '</div>'}
    <div class="side-list">` +
    item('#/discover', 'discover', 'Discover', 0, r.name === 'discover') + item('#/studio', 'studio', 'My works', 0, r.name === 'studio') + (me?.admin ? item('#/queue', 'queue', 'Review queue', com.waiting, r.name === 'queue') : '') + '<div class="side-gap"></div>' +
    Object.keys(FILTERS).map((k) => item(k === 'all' ? '#/library' : '#/library/' + k, k, k === 'all' ? 'Library' : FILTERS[k], c[k], r.name === 'library' && r.key === k)).join('') +
    item('#/wishlist', 'wish', 'Wishlist', L.wish.length, r.name === 'wishlist') + item('#/notes', 'notes', 'Notes', L.marks.length, r.name === 'notes') +
    [...cats].sort((a, b) => a[0].localeCompare(b[0])).map(([k, n]) => item('#/cat/' + encodeURIComponent(k), 'shelf', k, n, r.name === 'cat' && r.key === k)).join('') +
    L.shelves.map((s) => item('#/shelf/' + s.id, 'shelf', s.name, [...L.books.values()].filter((b) => b.shelves.includes(s.id)).length, r.name === 'shelf' && r.key === s.id)).join('') +
    `<button class="side-item" data-act="newShelf">${icon('shelf')}<span>New shelf…</span></button></div>
    <div class="side-foot">${$('btnInstall').hidden ? '' : `<button class="side-item" data-act="install">${icon('add')}<span>Install app</span></button>`}
      <button class="side-item" data-act="look">${icon('look')}<span>${dark ? 'Light look' : 'Dark look'}</span></button>
      <button class="side-item" data-act="backup">${icon('back')}<span>Backup</span></button><div class="ver">Build ${BUILD}</div></div>`;
}

/* ---------------- rendering: books ---------------- */
function bookCard(b) {
  const p = pct(b), sel = L.selected.has(b.id), tip = `${b.title}${b.author ? ' by ' + b.author : ''}`;
  return `<article class="book${sel ? ' sel' : ''}" data-id="${b.id}" tabindex="0" role="button" aria-label="${esc(tip)}, ${STATUS[b.status].toLowerCase()}" title="${esc(tip)}">
    <div class="cover" style="--r:${Math.min(Math.max(b.ratio || 0.7, 0.45), 1.8).toFixed(3)};${clothOf(b)}">${coverHtml(b)}
      ${b.status === 'reading' ? '<i class="live"></i>' : ''}${p ? `<div class="pbar"><i style="width:${p}%"></i></div>` : ''}<span class="check">${sel ? '✓' : ''}</span>
    </div></article>`;
}
function ledges(list) {
  const w = $('libBody').clientWidth || 800, n = w < 560 ? 2 : Math.max(3, Math.min(7, Math.floor(w / 178))), out = [];
  for (let i = 0; i < list.length; i += n) out.push(`<div class="ledge-row"><div class="stand" style="--n:${n}">${list.slice(i, i + n).map(bookCard).join('')}</div><div class="ledge"></div></div>`);
  return `<div class="ledges">${out.join('')}</div>`;
}
function bookRow(b) {
  const p = pct(b); const sel = L.selected.has(b.id);
  const shelfNames = b.shelves.map((id) => L.shelves.find((s) => s.id === id)?.name).filter(Boolean);
  return `<article class="row${sel ? ' sel' : ''}" data-id="${b.id}" tabindex="0" aria-label="${esc(b.title)}">
    <div class="cover sm">${coverHtml(b)}<span class="check">${sel ? '✓' : ''}</span></div>
    <div class="rmeta">
      <div class="t">${esc(b.title)}${b.fav ? ' <span class="fav-i">♥</span>' : ''}</div>
      <div class="a">${esc(b.author || 'Unknown author')}</div>
      <div class="rtags"><span class="badge st-${b.status}">${STATUS[b.status]}</span>${shelfNames.map((n) => `<span class="pill">${esc(n)}</span>`).join('')}${b.tags.map((t) => `<span class="pill tag">#${esc(t)}</span>`).join('')}</div>
      <div class="rbar"><div class="pbar"><i style="width:${p}%"></i></div><span>${p}% · ${b.pages || '?'} pages</span></div>
    </div>
    <button class="more" data-act="detail" data-id="${b.id}" aria-label="Details">⋯</button>
  </article>`;
}

/* ---------------- the bookshelf: every book is a cloth spine coloured from its own cover ---------------- */
const CLOTH = [[152, 34, 24], [214, 42, 28], [8, 52, 33], [288, 30, 27], [38, 62, 38], [196, 28, 34], [345, 45, 27], [95, 22, 28], [24, 45, 32]];
const hash = (t) => { let h = 7; for (const c of String(t)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h; };
function clothOf(b) { const c = b.spine || CLOTH[hash(b.title) % CLOTH.length]; return `--h:${c[0]};--s:${c[1]}%;--l:${c[2]}%`; }
// find the cover's strongest colour and tone it down to something a bookbinder would stock
async function spineColour(b) {
  const fallback = CLOTH[hash(b.title) % CLOTH.length]; if (!b.cover) return fallback;
  const bmp = await createImageBitmap(b.cover), c = document.createElement('canvas'); c.width = 20; c.height = 28;
  const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(bmp, 0, 0, 20, 28); bmp.close && bmp.close();
  const d = x.getImageData(0, 0, 20, 28).data, bins = Array.from({ length: 18 }, () => [0, 0, 0, 0]); let dark = 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i] / 255, g = d[i + 1] / 255, bl = d[i + 2] / 255, mx = Math.max(r, g, bl), mn = Math.min(r, g, bl), k = mx - mn;
    if (mx < 0.2) dark++; if (k < 0.16) continue;
    const h = ((mx === r ? (g - bl) / k + 6 : mx === g ? (bl - r) / k + 2 : (r - g) / k + 4) * 60) % 360, q = bins[Math.floor(h / 20)];
    q[0] += k; q[1] += h * k; q[2] += (mx ? k / mx : 0) * k; q[3] += (mx + mn) / 2 * k;
  }
  const top = bins.sort((p, q) => q[0] - p[0])[0];
  if (top[0] < 14) return dark > 220 ? [24, 14, 14] : fallback;            // a grey, white or black cover
  const h = Math.round(top[1] / top[0]), warm = h > 30 && h < 70;
  return [h, Math.round(Math.min(Math.max(top[2] / top[0] * 62, 26), 58)), Math.round(Math.min(Math.max(top[3] / top[0] * 62, warm ? 30 : 23), warm ? 37 : 33))];
}
let tinting = false;
async function tintSpines() {
  if (tinting) return; tinting = true; let n = 0;
  try {
    for (const b of [...L.books.values()]) {
      const sig = b.cover ? b.cover.size : 0; if (b.spine && b.spineSig === sig) continue;
      try { b.spine = await spineColour(b); } catch { b.spine = CLOTH[hash(b.title) % CLOTH.length]; }
      b.spineSig = sig; if (L.books.has(b.id)) { await saveBook(b); n++; }
    }
  } finally { tinting = false; }
  if (n && L.layout === 'shelf' && !['wishlist', 'notes'].includes(L.route.name)) renderBooksView();
}
function shelfSize() { const w = $('libBody').clientWidth || 800; return { w, H: w < 560 ? 196 : w < 900 ? 230 : 262, pad: w < 560 ? 14 : 56 }; }
function measure(b, face, z, picked) {
  if (face) { const r = Math.min(Math.max(b.ratio || 0.7, 0.45), 2), h = Math.min(z.H * (picked ? 1.02 : 0.9), z.H * (picked ? 0.98 : 0.8) / r); return { w: Math.round(h * r), h: Math.round(h) }; }
  const k = hash(b.title) % 100 / 100; return { w: Math.round(Math.min(28 + (b.pages || 60) * 0.075, 54)), h: Math.round(z.H * (0.8 + k * 0.17)) };
}
function bookOnShelf(b, face, z, picked, lean) {
  const m = measure(b, face, z, picked), p = pct(b), sel = L.selected.has(b.id);
  const label = `${esc(b.title)}${b.author ? ' by ' + esc(b.author) : ''}, ${STATUS[b.status].toLowerCase()}`;
  const ribbon = b.status === 'reading' ? `<i class="ribbon" style="--p:${p}"></i>` : '';
  const attrs = `data-id="${b.id}" style="width:${m.w}px;height:${m.h}px;${clothOf(b)}" aria-label="${label}"`;
  if (face) return `<button class="vol face${picked ? ' picked' : ''}${sel ? ' sel' : ''}" ${attrs}${picked ? ' aria-current="true"' : ''}>${ribbon}<span class="art">${coverHtml(b)}</span><span class="check">${sel ? '✓' : ''}</span></button>`;
  return `<button class="vol spine${m.w < 33 ? ' thin' : ''}${lean ? ' lean' : ''}${sel ? ' sel' : ''}" ${attrs}>${ribbon}<span class="st">${esc(b.title)}</span><span class="sa">${esc((b.author || '').split(/[\s,]+/).pop())}</span><span class="check">${sel ? '✓' : ''}</span></button>`;
}
function shelfHtml(list, groups) {
  const z = shelfSize(), room = z.w - z.pad * 2 - 40, pickId = L.pick;
  const G = groups || [[null, list]], tight = z.w < 640, gapFace = 16, segGap = tight ? 20 : 34, rows = []; let row = null;
  const width = (b, f) => measure(b, f, z, b.id === pickId).w + (f ? gapFace : 2);
  const open = () => { row = { segs: [], w: 0 }; rows.push(row); };
  open();
  for (const [name, books] of G) {
    let seg = null;
    books.forEach((b, i) => {
      const f = b.id === pickId || (name != null && !tight && i === 0 && !books.some((x) => x.id === pickId)), w = Math.max(width(b, f), name != null && tight && books.length === 1 ? 68 : 0), gap = !seg && name != null && row.w ? segGap : 0;
      if (row.w && row.w + gap + w > room) { open(); seg = null; }
      if (!seg) { if (name != null && row.w) row.w += segGap; seg = { name, items: [] }; row.segs.push(seg); }
      seg.items.push({ b, f }); row.w += w;
    });
  }
  // a short shelf has room to turn a few more covers to face you
  const last = rows[rows.length - 1], items = last.segs.flatMap((s) => s.items);
  for (let k = items.filter((x) => x.f).length; !(groups && tight) && k < 4 && items.filter((x) => !x.f).length > 3;) {
    const x = items.filter((t) => !t.f).pop(), add = width(x.b, true) - width(x.b, false); if (last.w + add > room * 0.86) break;
    x.f = true; last.w += add; k++;
  }
  return rows.map((r, n) => {
    const all = r.segs.flatMap((s) => s.items), lone = r.w < room * 0.92, tail = all[all.length - 1], lean = !groups && lone && rows.length > 1 && n === rows.length - 1 && all.length > 2 && !tail.f && !all[all.length - 2].f;
    return `<div class="shelf"><div class="run">${lone ? '<i class="end l"></i>' : ''}${r.segs.map((s) => `<div class="seg-b${s.name != null && s.items.length === 1 ? ' min' : ''}">${s.items.map((x) => bookOnShelf(x.b, x.f, z, x.b.id === pickId, lean && x === tail)).join('')}${s.name != null ? `<span class="plate" title="${esc(s.name)}">${esc(s.name)}</span>` : ''}</div>`).join('')}${lone && !lean ? '<i class="end r"></i>' : ''}</div><div class="board"></div></div>`;
  });
}
function deskHtml(b) {
  const p = pct(b), go = b.noFile ? 'Attach PDF' : b.status === 'reading' || (b.progress > 0 && b.status !== 'finished') ? 'Continue reading' : b.status === 'finished' ? 'Read again' : 'Start reading';
  return `<div class="desk" data-pick="${b.id}"><div class="d-main"><h2>${esc(b.title)}</h2>
      <p>${[b.author, `${b.pages || '?'} pages`, p ? `${p}% read` : STATUS[b.status]].filter(Boolean).map(esc).join(' · ')}</p>
      ${p ? `<div class="pbar"><i style="width:${p}%"></i></div>` : ''}</div>
    <div class="d-btns"><button class="btn primary" data-act="open" data-id="${b.id}">${go}</button><button class="btn" data-act="detail" data-id="${b.id}">Details</button>
    <button class="btn icon-only heart${b.fav ? ' on' : ''}" data-act="fav" data-id="${b.id}" aria-label="${b.fav ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${!!b.fav}"><svg viewBox="0 0 24 24" width="20" height="20" fill="${b.fav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 20S3.500 14.800 3.500 8.900A4.600 4.600 0 0 1 12 6.500a4.600 4.600 0 0 1 8.500 2.400C20.500 14.800 12 20 12 20z"/></svg></button></div></div>`;
}
let lastW = 0;
new ResizeObserver(() => { const w = $('libBody').clientWidth; if (w && Math.abs(w - lastW) > 4) { lastW = w; if (L.layout !== 'list' && L.books.size && ['library', 'shelf', 'cat'].includes(L.route.name)) renderBooksView(); } }).observe($('libBody'));

function renderBooksView() {
  const r = L.route;
  const base = booksForRoute();
  const title = r.name === 'shelf' ? (L.shelves.find((s) => s.id === r.key)?.name || 'Shelf') : r.name === 'cat' ? (r.key || 'Uncategorised') : FILTERS[r.key];
  $('libTitle').textContent = r.name === 'library' && r.key === 'all' ? 'Your Books' : title;
  $('libSub').innerHTML = r.name === 'shelf' ? `<button class="mini" data-act="renameShelf">Rename shelf</button><button class="mini danger" data-act="deleteShelf">Delete shelf</button>` : '';
  $('libTools').hidden = !L.books.size;

  // tag chips for the current list
  const tagCount = new Map();
  base.forEach((b) => b.tags.forEach((t) => tagCount.set(t, (tagCount.get(t) || 0) + 1)));
  if (L.tag && !tagCount.has(L.tag)) L.tag = null;
  $('tagRow').innerHTML = [...tagCount.entries()].sort((a, b) => b[1] - a[1])
    .map(([t, n]) => `<button class="chip${L.tag === t ? ' on' : ''}" data-tag="${esc(t)}">#${esc(t)} <small>${n}</small></button>`).join('');

  const list = applySearchSort([...base]);
  let html = '';
  if (!L.books.size) {
    html = `<div class="ledges bare"><div class="ledge-row"><div class="stand"></div><div class="ledge"></div></div><div class="ledge-row"><div class="stand"></div><div class="ledge"></div></div></div><div class="empty"><h3>The shelf is ready for its first book</h3>
      <p>Add PDFs to build your bookshelf. Everything stays on this device, private and offline.</p>
      <button class="btn primary big" data-act="add">Add books from your device</button>
      <small>Tip: you can also drag &amp; drop PDFs anywhere on this page.</small></div>`;
  } else if (!list.length) {
    html = `<div class="empty"><h3>${L.q || L.tag ? 'No matching books' : 'Nothing here yet'}</h3>
      <p>${L.q || L.tag ? 'Try a different search or clear the tag filter.' : r.name === 'shelf' ? 'Open a book’s details (⋯) and add it to this shelf, or use Add PDF while viewing this shelf.' : 'Books you mark with this status will show up here.'}</p></div>`;
  } else {
    if (L.layout !== 'shelf' && r.name === 'library' && r.key === 'all' && !L.q && !L.tag) {
      const cur = [...L.books.values()].filter((b) => b.status === 'reading').sort((a, b) => b.openedAt - a.openedAt)[0];
      if (cur) html += `<div class="continue" data-id="${cur.id}" tabindex="0">
        <div class="cover sm">${coverHtml(cur)}</div>
        <div class="cmeta"><small>Continue reading</small><div class="t">${esc(cur.title)}</div><div class="a">${esc(cur.author || '')}</div>
        <div class="rbar"><div class="pbar"><i style="width:${pct(cur)}%"></i></div><span>${pct(cur)}%</span></div></div>
        <button class="btn primary" data-act="open" data-id="${cur.id}">Resume</button></div>`;
    }
    const wrap = (arr) => L.layout === 'grid' ? ledges(arr) : `<div class="rows">${arr.map(bookRow).join('')}</div>`;
    if (L.layout === 'shelf' && !list.some((b) => b.id === L.pick)) L.pick = (list.filter((b) => b.status === 'reading').sort((a, b) => b.openedAt - a.openedAt)[0] || list[0]).id;
    const shelves = (groups) => { const h = shelfHtml(list, groups), at = h.findIndex((x) => x.includes('aria-current="true"')); h.splice(at + 1, 0, deskHtml(L.books.get(L.pick))); return `<div class="case">${h.join('')}</div>`; };
    if (L.group === 'none') html += L.layout === 'shelf' ? shelves(null) : wrap(list);
    else {
      const keyOf = { author: (b) => b.author || 'Unknown author', category: (b) => b.category || 'Uncategorised', status: (b) => STATUS[b.status] }[L.group];
      const g = new Map(); list.forEach((b) => { const k = keyOf(b); (g.get(k) || g.set(k, []).get(k)).push(b); });
      const last = L.group === 'author' ? 'Unknown author' : 'Uncategorised';
      const keys = [...g.keys()].sort((a, b) => (a === last) - (b === last) || a.localeCompare(b, undefined, { sensitivity: 'base' }));
      if (L.layout === 'shelf') html += shelves(keys.map((k) => [k, g.get(k)]));
      else html += keys.map((k) => `<section class="grp"><h3>${esc(k)} <small>${g.get(k).length}</small></h3>${wrap(g.get(k))}</section>`).join('');
    }
  }
  $('libBody').innerHTML = html; tintSpines();
}

/* ---------------- rendering: wishlist ---------------- */
function renderWishlist() {
  $('libTitle').textContent = 'Wishlist'; $('libSub').innerHTML = '';
  $('libTools').hidden = true; $('tagRow').innerHTML = '';
  const items = [...L.wish].sort((a, b) => (a.priority - b.priority) || (b.addedAt - a.addedAt));
  $('libBody').innerHTML = `
    <form class="wish-form" id="wishForm" autocomplete="off">
      <input name="title" placeholder="Book title" required maxlength="140">
      <input name="author" placeholder="Author" maxlength="100">
      <input name="link" placeholder="Link (optional)" inputmode="url" maxlength="300">
      <input name="note" placeholder="Note: why you want it" maxlength="200">
      <select name="priority" aria-label="Priority"><option value="1">High priority</option><option value="2" selected>Normal</option><option value="3">Low</option></select>
      <button class="btn primary">Add to wishlist</button>
    </form>
    ${items.length ? `<div class="wish-list">${items.map((w) => `
      <div class="wish p${w.priority}" data-id="${w.id}">
        <div class="w-main"><div class="t">${esc(w.title)}</div>
          <div class="a">${esc(w.author || 'Unknown author')}</div>
          ${w.note ? `<div class="w-note">${esc(w.note)}</div>` : ''}
          ${w.link ? `<a class="w-link" href="${esc(w.link)}" target="_blank" rel="noopener noreferrer">Open link ↗</a>` : ''}</div>
        <span class="pill pr${w.priority}">${PRIORITY[w.priority]}</span>
        <div class="w-btns"><button class="btn" data-act="wishPdf" data-id="${w.id}">I have the PDF</button><button class="btn" data-act="wishDel" data-id="${w.id}">Remove</button></div>
      </div>`).join('')}</div>`
    : `<div class="empty"><div class="empty-ico" hidden></div><h3>Your wishlist is empty</h3><p>Save books you want to read someday. When you get the PDF, tap “I have the PDF” and it moves into your library.</p></div>`}`;
}

/* ---------------- rendering: all notes ---------------- */
function renderNotes() {
  $('libTitle').textContent = 'Notes'; $('libSub').innerHTML = '';
  $('libTools').hidden = true; $('tagRow').innerHTML = '';
  const byBook = new Map();
  L.marks.forEach((m) => { if (L.books.has(m.bookId)) (byBook.get(m.bookId) || byBook.set(m.bookId, []).get(m.bookId)).push(m); });
  if (!byBook.size) {
    $('libBody').innerHTML = `<div class="empty"><div class="empty-ico" hidden></div><h3>No bookmarks or notes yet</h3><p>While reading, tap the bookmark icon to save a page, or the notes icon to write a note. They all collect here.</p></div>`;
    return;
  }
  $('libBody').innerHTML = [...byBook.entries()].map(([id, ms]) => {
    const b = L.books.get(id);
    return `<section class="nb"><h4 data-act="open" data-id="${id}">${esc(b.title)}</h4>${ms.sort((x, y) => x.page - y.page).map((m) => `
      <div class="mark" data-act="openMark" data-id="${id}" data-page="${m.page}">
        <span class="m-ico">${m.type === 'note' ? '✎' : m.type === 'highlight' ? `<i class="dot" style="--c:${markColor(b, m)}"></i>` : '🔖'}</span><span class="m-pg">Page ${m.page + 1}</span>
        <span class="m-tx">${markLabel(b, m) ? `<b class="m-code" style="--c:${markColor(b, m)}">${esc(markLabel(b, m))}</b> ` : ''}${esc(m.text || (m.type === 'highlight' ? (markLabel(b, m) ? '' : 'Highlight') : 'Bookmark'))}</span>
        <button class="mini danger" data-act="delMark" data-mid="${m.id}" aria-label="Delete">✕</button></div>`).join('')}</section>`;
  }).join('');
}

function render() {
  renderSide();
  const r = L.route.name;
  if (r === 'wishlist') renderWishlist();
  else if (r === 'notes') renderNotes();
  else renderBooksView();
  $('views').querySelectorAll('[data-view]').forEach((b) => { const on = b.dataset.view === L.layout; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  document.body.dataset.view = L.layout;
  $('sort').value = L.sort; $('group').value = L.group;
  updateSelBar();
  if (L.sheetId) renderSheet();
}

/* ---------------- book details sheet ---------------- */
function openSheet(id) { L.sheetId = id; $('sheet').hidden = false; renderSheet(); }
function closeSheet() { L.sheetId = null; $('sheet').hidden = true; $('sheet').innerHTML = ''; }

function annotSection(b) {
  if (useCodes(b)) {
    const n = legendCounts(b);
    return `<div class="legend-list">${b.legend.map((c) => `<span class="code static" style="--c:${esc(c.color)}"><i></i>${esc(c.label)} <small>${n.get(c.id) || 0}</small></span>`).join('')}</div>
      <div class="s-actions" style="margin-top:8px"><button class="btn" data-act="editCodes">Edit colour codes</button><button class="btn" data-act="plainHl">Switch to plain highlighter</button></div>`;
  }
  return `<div class="s-info">${b.annot === 'plain' ? 'This book uses a plain highlighter.' : 'Not set up yet — you’ll be asked when you first highlight.'}</div>
    <div class="s-actions" style="margin-top:8px"><button class="btn" data-act="setupCodes">Annotate with colour codes</button></div>`;
}
function renderSheet() {
  const b = L.books.get(L.sheetId); if (!b) { closeSheet(); return; }
  const prevScroll = $('sheet').querySelector('.sheet-card')?.scrollTop || 0;
  const marks = L.marks.filter((m) => m.bookId === b.id).sort((x, y) => x.page - y.page);
  const p = pct(b);
  const note = [...marks].filter((m) => m.text).sort((x, y) => y.createdAt - x.createdAt)[0], editing = $('sheet').querySelector('.s-edit')?.open;
  const seg = Object.keys(STATUS).map((k) => `<button class="${b.status === k ? 'on' : ''}" data-status="${k}" aria-pressed="${b.status === k}">${STATUS[k]}</button>`).join('');
  $('sheet').innerHTML = `<div class="modal-bg" data-close></div>
  <div class="bp" role="dialog" aria-modal="true" aria-label="${esc(b.title)}">
    <div class="sheet-card">
      <div class="bp-hero" style="${clothOf(b)}"><div class="cover" style="--r:${Math.min(Math.max(b.ratio || 0.7, 0.45), 1.8).toFixed(3)}">${coverHtml(b)}</div></div>
      <div class="bp-card"><h2>${esc(b.title)}</h2><p>Category: ${esc(b.category || 'Not set')}</p><p>Author: ${esc(b.author || 'Unknown')}</p>
        <div class="rbar"><div class="pbar"><i style="width:${p}%"></i></div><span>${p}%</span></div></div>
      ${note ? `<div class="bp-note" data-act="openMark" data-id="${b.id}" data-page="${note.page}" role="button" tabindex="0"><div><strong>Page ${note.page + 1}</strong><span>${fmtDate(note.createdAt)}</span></div><p>${esc(note.text)}</p></div>` : ''}
      <div class="s-info facts">${b.pages || '?'} pages, ${fmtBytes(b.size || 0)}, added ${fmtDate(b.addedAt)}${b.finishedAt ? `, finished ${fmtDate(b.finishedAt)}` : ''}</div>
      <div class="s-sec"><div class="seg" role="group" aria-label="Status">${seg}</div></div>
      <div class="s-sec inline"><h4>Rating</h4><div class="stars">${[1, 2, 3, 4, 5].map((n) => `<button class="${n <= b.rating ? 'on' : ''}" data-rate="${n}" aria-label="${n} star">★</button>`).join('')}</div></div>
      <div class="s-sec"><h4>Shelves</h4><div class="chips">${L.shelves.map((s) => `<button class="chip${b.shelves.includes(s.id) ? ' on' : ''}" data-shelf="${s.id}" aria-pressed="${b.shelves.includes(s.id)}">${esc(s.name)}</button>`).join('')}<button class="chip" data-act="newShelfFor">+ New shelf</button></div></div>
      <div class="s-sec"><h4>Tags</h4><div class="chips">${b.tags.map((t) => `<span class="chip on">#${esc(t)} <button class="tx" data-deltag="${esc(t)}" aria-label="Remove tag ${esc(t)}">✕</button></span>`).join('')}<input class="tag-in" data-tag-input placeholder="Add tag, press Enter" aria-label="Add tag" maxlength="30"></div></div>
      <div class="s-sec"><h4>Bookmarks and notes</h4>
        ${marks.length ? marks.map((m) => `<div class="mark" data-act="openMark" data-id="${b.id}" data-page="${m.page}"><span class="m-pg">Page ${m.page + 1}</span><span class="m-tx">${markLabel(b, m) ? `<b class="m-code" style="--c:${markColor(b, m)}">${esc(markLabel(b, m))}</b> ` : ''}${esc(m.text || (m.type === 'highlight' ? (markLabel(b, m) ? '' : 'Highlight') : m.type === 'note' ? 'Note' : 'Bookmark'))}</span></div>`).join('') : '<div class="s-info">None yet. Add them while reading.</div>'}</div>
      <div class="s-sec"><h4>Highlighter</h4>${annotSection(b)}</div>
      <details class="s-edit"${editing ? ' open' : ''}><summary>Edit details</summary>
        <label class="fld">Title<input data-f="title" value="${esc(b.title)}" maxlength="160"></label>
        <label class="fld">Author<input data-f="author" value="${esc(b.author)}" maxlength="120" placeholder="Unknown"></label>
        <label class="fld">Category<input data-f="category" list="catList" value="${esc(b.category || '')}" placeholder="Fiction, Business, Study…" maxlength="40"></label>
        <datalist id="catList">${[...new Set(['Fiction', 'Non-fiction', 'Study', 'Business', 'Self-help', 'Tech', 'Comics', 'Reference', ...[...L.books.values()].map((x) => x.category).filter(Boolean)])].map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
        <div class="s-actions"><button class="btn" data-act="cover">Change cover</button>${b.visited ? '<button class="btn" data-act="resetProg">Reset progress</button>' : ''}<button class="btn danger" data-act="delete">Delete book</button></div></details>
    </div>
    <button class="x" data-close aria-label="Back"><svg viewBox="0 0 34 24" width="34" height="24" fill="none" stroke="currentColor" stroke-width="1.900" stroke-linecap="round" stroke-linejoin="round"><path d="M32 12H3M11 4l-8 8 8 8"/></svg></button>
    <button class="x share" data-act="share" aria-label="Share"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.600" stroke-linecap="round" stroke-linejoin="round"><path d="${ICON.share}"/></svg></button>
    <div class="bp-foot"><button class="btn heart${b.fav ? ' on' : ''}" data-act="fav" aria-label="${b.fav ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${!!b.fav}"><svg viewBox="0 0 24 24" width="28" height="28" fill="${b.fav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.600" stroke-linejoin="round"><path d="${ICON.fav}"/></svg></button>
      ${b.noFile ? '<button class="btn primary" data-act="attach">Attach the PDF</button>' : `<button class="btn primary" data-act="read">${b.status === 'finished' ? 'Read again' : b.progress > 0 || b.status === 'reading' ? 'Continue reading' : 'Start reading'}</button>`}</div>
  </div>`;
  const card = $('sheet').querySelector('.sheet-card'); if (card) card.scrollTop = prevScroll;
}

async function sheetClick(e) {
  if (e.target.closest('[data-close]')) { closeSheet(); return; }
  const b = L.books.get(L.sheetId); if (!b) return;
  const st = e.target.closest('[data-status]');
  if (st) { b.status = st.dataset.status; if (b.status === 'finished' && !b.finishedAt) b.finishedAt = Date.now(); await saveBook(b); render(); return; }
  const rt = e.target.closest('[data-rate]');
  if (rt) { const n = Number(rt.dataset.rate); b.rating = b.rating === n ? 0 : n; await saveBook(b); render(); return; }
  const sh = e.target.closest('[data-shelf]');
  if (sh) { const id = sh.dataset.shelf; b.shelves = b.shelves.includes(id) ? b.shelves.filter((x) => x !== id) : [...b.shelves, id]; await saveBook(b); render(); return; }
  const dt = e.target.closest('[data-deltag]');
  if (dt) { b.tags = b.tags.filter((t) => t !== dt.dataset.deltag); await saveBook(b); render(); return; }
  const a = e.target.closest('[data-act]'); if (!a) return;
  const act = a.dataset.act;
  if (act === 'share') { shareBook(b); return; }
  if (act === 'read') { closeSheet(); location.hash = '#/read/' + b.id; }
  else if (act === 'fav') { b.fav = !b.fav; await saveBook(b); render(); }
  else if (act === 'cover') changeCover(b);
  else if (act === 'editCodes') { await editLegend(b); }
  else if (act === 'plainHl') { b.annot = 'plain'; await saveBook(b); refreshAnnotations(); }
  else if (act === 'setupCodes') { if (!Array.isArray(b.legend) || !b.legend.length) b.legend = newCodes(); b.annot = 'codes'; await saveBook(b); await editLegend(b); }
  else if (act === 'resetProg') { if (await confirmBox({ title: 'Reset progress?', msg: 'Pages-visited tracking for this book starts again from zero.', ok: 'Reset' })) { b.visited = ''; b.progress = 0; if (b.status === 'finished') b.status = 'reading'; await saveBook(b); render(); } }
  else if (act === 'newShelfFor') { const s = await newShelf(); if (s) { b.shelves.push(s.id); await saveBook(b); render(); } }
  else if (act === 'attach') { L.fileMode = { type: 'attach', id: b.id }; $('file').click(); }
  else if (act === 'openMark') { closeSheet(); location.hash = `#/read/${a.dataset.id}?p=${Number(a.dataset.page) + 1}`; }
  else if (act === 'delete') {
    if (await confirmBox({ title: 'Delete this book?', msg: `“${b.title}” and its bookmarks and notes will be removed from this device. Your original PDF file isn’t touched.`, ok: 'Delete', danger: true })) {
      await removeBook(b.id); closeSheet(); toast('Book deleted');
    }
  }
}
$('sheet').addEventListener('click', sheetClick);
$('sheet').addEventListener('change', async (e) => {
  const f = e.target.closest('[data-f]'); const b = L.books.get(L.sheetId); if (!f || !b) return;
  const v = f.value.trim();
  if (f.dataset.f === 'title') b.title = v || b.title; else if (f.dataset.f === 'category') b.category = v; else b.author = v;
  await saveBook(b); renderSide(); renderMainOnly();
});
$('sheet').addEventListener('keydown', async (e) => {
  const inp = e.target.closest('[data-tag-input]'); if (!inp || (e.key !== 'Enter' && e.key !== ',')) return;
  e.preventDefault();
  const b = L.books.get(L.sheetId); const t = inp.value.trim().replace(/^#/, '').toLowerCase();
  if (t && !b.tags.includes(t)) { b.tags.push(t); await saveBook(b); render(); }
  $('sheet').querySelector('[data-tag-input]')?.focus();
});
function renderMainOnly() { const r = L.route.name; if (r === 'wishlist') renderWishlist(); else if (r === 'notes') renderNotes(); else renderBooksView(); }

async function removeBook(id) {
  { const b = L.books.get(id); if (b && b.fp) addIgnored(b.fp); }
  await db.deleteBook(id);
  L.books.delete(id); L.marks = L.marks.filter((m) => m.bookId !== id); L.selected.delete(id);
  const c = L.covers.get(id); if (c) { URL.revokeObjectURL(c.url); L.covers.delete(id); }
  if (L.readerId === id) L.readerId = null;
  render();
}

/* ---------------- custom covers ---------------- */
async function imageToCover(file) {
  const bmp = await createImageBitmap(file);
  const w = 360, h = Math.round(w * bmp.height / bmp.width);
  const c = document.createElement('canvas'); c.width = w; c.height = Math.min(h, 640);
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  // fill the cover box, centred (crops very tall/wide images instead of stretching)
  const sc = Math.max(c.width / bmp.width, c.height / bmp.height);
  ctx.drawImage(bmp, (c.width - bmp.width * sc) / 2, (c.height - bmp.height * sc) / 2, bmp.width * sc, bmp.height * sc);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85)); c.width = c.height = 0; bmp.close && bmp.close();
  return blob;
}
async function coverFromPage(b, pageNo) {
  const rec = await db.files.get(b.id); if (!rec) throw new Error('PDF missing');
  const pdf = await pdfjsLib.getDocument(pdfParams(new Uint8Array(await rec.blob.arrayBuffer()))).promise;
  try { return await renderCover(await pdf.getPage(Math.min(Math.max(pageNo, 1), pdf.numPages))); } finally { try { pdf.loadingTask.destroy(); } catch {} }
}
async function changeCover(b) {
  const v = await pickOne({ title: 'Change cover', options: [
    { value: 'img', label: 'Choose an image…', sub: 'Any photo or picture from your device' },
    { value: 'page', label: 'Use a page from the PDF…', sub: 'Pick a page number' },
    { value: 'first', label: 'Reset to the first page' }] });
  if (!v) return;
  try {
    if (v === 'img') { L.coverFor = b.id; $('fileCover').click(); return; }
    let blob;
    if (v === 'page') { const t = await askText({ title: 'Page for the cover', label: `Page number (1–${b.pages || '?'})`, value: String(L.page + 1 || 1), ok: 'Use page' }); if (!t) return; busy('Making cover…'); blob = await coverFromPage(b, parseInt(t, 10) || 1); }
    else { busy('Making cover…'); blob = await coverFromPage(b, 1); }
    b.cover = blob; await saveBook(b); toast('Cover updated');
  } catch (e) { console.error(e); toast('Could not change the cover'); } finally { unbusy(); render(); }
}
$('fileCover').onchange = async () => {
  const f = $('fileCover').files[0]; $('fileCover').value = ''; const b = L.books.get(L.coverFor); if (!f || !b) return;
  try { busy('Making cover…'); b.cover = await imageToCover(f); await saveBook(b); toast('Cover updated'); }
  catch (e) { console.error(e); toast('That image could not be used'); } finally { unbusy(); render(); }
};

/* ---------------- shelves ---------------- */
async function newShelf() {
  const name = await askText({ title: 'New shelf', label: 'Shelf name', placeholder: 'e.g. Novels, Study, Business', ok: 'Create' });
  if (!name) return null;
  const ex = L.shelves.find((s) => s.name.toLowerCase() === name.toLowerCase()); if (ex) return ex;
  const s = { id: db.uid(), name, createdAt: Date.now() };
  await db.shelves.put(s); L.shelves.push(s); render(); return s;
}
async function renameShelf() {
  const s = L.shelves.find((x) => x.id === L.route.key); if (!s) return;
  const name = await askText({ title: 'Rename shelf', label: 'Shelf name', value: s.name }); if (!name) return;
  s.name = name; await db.shelves.put(s); render();
}
async function deleteShelf() {
  const s = L.shelves.find((x) => x.id === L.route.key); if (!s) return;
  if (!await confirmBox({ title: `Delete shelf “${s.name}”?`, msg: 'The books stay in your library; they just leave this shelf.', ok: 'Delete shelf', danger: true })) return;
  for (const b of L.books.values()) if (b.shelves.includes(s.id)) { b.shelves = b.shelves.filter((x) => x !== s.id); await saveBook(b); }
  await db.shelves.del(s.id); L.shelves = L.shelves.filter((x) => x.id !== s.id);
  location.hash = '#/library';
}

/* ---------------- select mode (bulk organise) ---------------- */
function updateSelBar() {
  $('selbar').hidden = !L.selecting;
  $('selCount').textContent = `${L.selected.size} selected`;
  $('btnSelect').textContent = L.selecting ? 'Cancel' : 'Select';
  document.body.classList.toggle('selecting', L.selecting);
}
function setSelecting(on) { L.selecting = on; if (!on) L.selected.clear(); render(); }
async function selAction(kind) {
  const ids = [...L.selected];
  if (kind === 'cancel') { setSelecting(false); return; }
  if (!ids.length) { toast('Select some books first'); return; }
  if (kind === 'status') {
    const v = await pickOne({ title: `Set status for ${ids.length} book${ids.length > 1 ? 's' : ''}`, options: Object.entries(STATUS).map(([value, label]) => ({ value, label })) });
    if (!v) return;
    for (const id of ids) { const b = L.books.get(id); b.status = v; if (v === 'finished' && !b.finishedAt) b.finishedAt = Date.now(); await saveBook(b); }
    toast('Status updated'); setSelecting(false);
  } else if (kind === 'shelf') {
    const v = await pickOne({ title: 'Add to shelf', options: [...L.shelves.map((s) => ({ value: s.id, label: s.name })), { value: '__new', label: '+ New shelf…' }] });
    if (!v) return;
    let shelf = L.shelves.find((s) => s.id === v); if (v === '__new') shelf = await newShelf(); if (!shelf) return;
    for (const id of ids) { const b = L.books.get(id); if (!b.shelves.includes(shelf.id)) { b.shelves.push(shelf.id); await saveBook(b); } }
    toast(`Added to “${shelf.name}”`); setSelecting(false);
  } else if (kind === 'delete') {
    if (!await confirmBox({ title: `Delete ${ids.length} book${ids.length > 1 ? 's' : ''}?`, msg: 'They will be removed from this device along with their bookmarks and notes.', ok: 'Delete', danger: true })) return;
    for (const id of ids) await removeBook(id);
    toast('Deleted'); setSelecting(false);
  }
}
$('selbar').addEventListener('click', (e) => { const b = e.target.closest('[data-sel]'); if (b) selAction(b.dataset.sel); });
$('btnSelect').onclick = () => setSelecting(!L.selecting);

/* ---------------- wishlist actions ---------------- */
function normLink(v) {
  v = (v || '').trim(); if (!v) return '';
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.href : ''; } catch { return ''; }
}
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'wishForm') return;
  e.preventDefault();
  const f = new FormData(e.target);
  const title = String(f.get('title') || '').trim(); if (!title) return;
  const w = { id: db.uid(), title, author: String(f.get('author') || '').trim(), link: normLink(f.get('link')),
    note: String(f.get('note') || '').trim(), priority: Number(f.get('priority')) || 2, addedAt: Date.now() };
  await db.wish.put(w); L.wish.push(w); render(); toast('Added to wishlist');
});

/* ---------------- library events ---------------- */
$('libBody').addEventListener('click', async (e) => {
  const act = e.target.closest('[data-act]');
  if (act) {
    const a = act.dataset.act;
    if (a === 'detail') { e.stopPropagation(); openSheet(act.dataset.id); return; }
    if (a === 'fav') { const b = L.books.get(act.dataset.id); b.fav = !b.fav; await saveBook(b); render(); return; }
    if (a === 'open' && L.books.get(act.dataset.id)?.noFile) { openSheet(act.dataset.id); return; }
    if (a === 'open') { location.hash = '#/read/' + act.dataset.id; return; }
    if (a === 'add') { devicesDialog(); return; }
    if (a === 'renameShelf') { renameShelf(); return; }
    if (a === 'deleteShelf') { deleteShelf(); return; }
    if (a === 'wishPdf') { L.fileMode = { type: 'wish', id: act.dataset.id }; $('file').click(); return; }
    if (a === 'wishDel') { await db.wish.del(act.dataset.id); L.wish = L.wish.filter((w) => w.id !== act.dataset.id); render(); return; }
    if (a === 'delMark') { e.stopPropagation(); await db.marks.del(act.dataset.mid); L.marks = L.marks.filter((m) => m.id !== act.dataset.mid); render(); return; }
    if (a === 'openMark') { location.hash = `#/read/${act.dataset.id}?p=${Number(act.dataset.page) + 1}`; return; }
  }
  const tag = e.target.closest('[data-tag]');
  if (tag) { L.tag = L.tag === tag.dataset.tag ? null : tag.dataset.tag; renderBooksView(); return; }
  const vol = e.target.closest('.vol');
  if (vol && !L.selecting) {
    if (vol.dataset.id === L.pick) { location.hash = '#/read/' + vol.dataset.id; return; }
    L.pick = vol.dataset.id; renderBooksView(); const el = $('libBody').querySelector('.vol.picked'); el?.classList.add('pull'); el?.focus({ preventScroll: true });
    const d = $('libBody').querySelector('.desk'), r = d?.getBoundingClientRect(); if (r && r.bottom > innerHeight) $('viewLibrary').scrollBy({ top: r.bottom - innerHeight + 24, behavior: 'smooth' });
    return;
  }
  const card = e.target.closest('.book, .row, .continue, .vol');
  if (card) {
    const id = card.dataset.id;
    if (L.selecting && !card.classList.contains('continue')) {
      L.selected.has(id) ? L.selected.delete(id) : L.selected.add(id); renderBooksView(); updateSelBar();
    } else if (card.classList.contains('continue')) location.hash = '#/read/' + id;
    else openSheet(id);
  }
});
$('libBody').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.target.closest('input,textarea,select,button,a')) return;
  const card = e.target.closest('.book, .row, .continue'); if (card) card.click();
});
$('libSub').addEventListener('click', (e) => { const a = e.target.closest('[data-act]')?.dataset.act; if (a === 'renameShelf') renameShelf(); else if (a === 'deleteShelf') deleteShelf(); });
$('tagRow').addEventListener('click', (e) => {
  const t = e.target.closest('[data-tag]'); if (t) { L.tag = L.tag === t.dataset.tag ? null : t.dataset.tag; renderBooksView(); }
});
$('side').addEventListener('click', (e) => {
  const a = e.target.closest('[data-act]'); if (!a) return;
  if (a.dataset.act === 'newShelf') newShelf();
  else if (a.dataset.act === 'backup') backupDialog();
  else if (a.dataset.act === 'install') $('btnInstall').click();
  else if (a.dataset.act === 'look') { $('btnTheme').click(); renderSide(); }
});
let searchT;
$('search').addEventListener('input', (e) => { clearTimeout(searchT); searchT = setTimeout(() => { L.q = e.target.value; renderBooksView(); }, 120); });
$('sort').addEventListener('change', (e) => { L.sort = e.target.value; store.set('sort', L.sort); renderBooksView(); });
$('group').addEventListener('change', (e) => { L.group = e.target.value; store.set('group', L.group); renderBooksView(); });
$('views').onclick = (e) => { const v = e.target.closest('[data-view]'); if (!v) return; L.layout = v.dataset.view; store.set('view', L.layout); render(); };
$('btnFilter').onclick = () => { const on = $('libTools').classList.toggle('open'); $('btnFilter').setAttribute('aria-expanded', String(on)); };


/* ---------------- device folders: scan & auto-add ---------------- */
const canWatch = typeof window.showDirectoryPicker === 'function';
const ignoredKey = 'ignored';
function getIgnored() { try { return new Set(JSON.parse(store.get(ignoredKey, '[]'))); } catch { return new Set(); } }
function addIgnored(fp) { const s = getIgnored(); s.add(fp); store.set(ignoredKey, JSON.stringify([...s])); }

async function walk(dir, out, depth = 0) {
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'file') { if (/\.pdf$/i.test(name)) out.push(h); }
    else if (depth < 4 && !name.startsWith('.') && !/^(node_modules|\$RECYCLE\.BIN|System Volume Information|Android)$/i.test(name)) {
      try { await walk(h, out, depth + 1); } catch {}
    }
  }
}
// returns number of books added
async function scanHandle(rec, { quiet = true } = {}) {
  const hs = []; await walk(rec.handle, hs);
  const ignored = getIgnored(); const have = new Set([...L.books.values()].map((b) => b.fp));
  const fresh = [];
  for (const h of hs) {
    try { const f = await h.getFile(); const fp = `${f.name}|${f.size}`; if (!have.has(fp) && !ignored.has(fp)) { fresh.push(f); have.add(fp); } } catch {}
  }
  rec.lastScan = Date.now(); rec.found = hs.length; await db.handles.put(rec);
  if (!fresh.length) { if (!quiet) toast(`No new PDFs in “${rec.name}” (${hs.length} found)`); return 0; }
  const added = await importFiles(fresh, { silent: true });
  if (added.length) toast(`Added ${added.length} new book${added.length > 1 ? 's' : ''} from “${rec.name}”`, 4500);
  return added.length;
}
async function scanAll({ interactive = false } = {}) {
  if (!canWatch) return;
  let recs = []; try { recs = await db.handles.all(); } catch { return; }
  const need = [];
  for (const rec of recs) {
    let perm = 'prompt'; try { perm = await rec.handle.queryPermission({ mode: 'read' }); } catch {}
    if (perm === 'granted') { try { await scanHandle(rec); } catch (e) { console.warn('scan', e); } }
    else need.push(rec);
  }
  const bar = $('scanBar');
  if (need.length && !interactive) {
    bar.hidden = false;
    bar.innerHTML = `<span>📁 Allow access to ${need.map((r) => '“' + esc(r.name) + '”').join(', ')} to look for new books.</span><button class="btn primary" data-scan>Allow &amp; scan</button><button class="mini" data-scan-x aria-label="Dismiss">✕</button>`;
    bar.onclick = async (e) => {
      if (e.target.closest('[data-scan-x]')) { bar.hidden = true; return; }
      if (!e.target.closest('[data-scan]')) return;
      for (const rec of need) { try { if (await rec.handle.requestPermission({ mode: 'read' }) === 'granted') await scanHandle(rec, { quiet: false }); } catch (err) { console.warn(err); } }
      bar.hidden = true; render();
    };
  } else if (!need.length) $('scanBar').hidden = true;
}
async function addWatchedFolder() {
  let handle; try { handle = await window.showDirectoryPicker({ id: 'flippdf-books', mode: 'read' }); } catch { return; }
  const recs = await db.handles.all();
  for (const r of recs) { try { if (await r.handle.isSameEntry(handle)) { toast('That folder is already connected'); return; } } catch {} }
  const rec = { id: db.uid(), name: handle.name, handle, addedAt: Date.now() };
  await db.handles.put(rec); db.requestPersistence();
  busy(`Looking for PDFs in “${handle.name}”…`);
  try { const n = await scanHandle(rec, { quiet: false }); if (!n) { /* toast shown */ } } catch (e) { console.error(e); toast('Could not read that folder'); }
  finally { unbusy(); render(); }
}
async function devicesDialog() {
  const recs = canWatch ? await db.handles.all() : [];
  const d = openDialog(`<h3>Add books from your device</h3>
    <p class="dlg-note">${canWatch
      ? 'Connect a folder once (for example Downloads or Books). Flip PDF scans it each time you open the app and adds new PDFs automatically.'
      : 'This browser can’t keep a folder connected, so pick your PDFs yourself. On a phone, you can also use Share → Flip PDF from any file manager or app, or choose “Open with” on a PDF.'}</p>
    ${recs.length ? `<div class="dlg-list">${recs.map((r) => `<div class="fold"><span>📁 ${esc(r.name)}<small>${r.found != null ? r.found + ' PDFs' : ''}${r.lastScan ? ' · scanned ' + fmtDate(r.lastScan) : ''}</small></span><button class="mini" data-fscan="${r.id}">Scan now</button><button class="mini danger" data-fdel="${r.id}">Remove</button></div>`).join('')}</div>` : ''}
    <div class="dlg-list">
      ${canWatch ? `<button class="dlg-opt" data-d="folder">Connect a folder…<small>Auto-adds new PDFs every time you open the app</small></button>` : ''}
      <button class="dlg-opt" data-d="dir">Pick a folder once<small>One-time scan of everything inside a folder</small></button>
      <button class="dlg-opt" data-d="files">Choose PDF files…<small>Select one or many</small></button>
      ${getIgnored().size ? `<button class="dlg-opt" data-d="unignore">Bring back books I removed<small>Allows folder scans to add them again</small></button>` : ''}
    </div><div class="dlg-btns"><button class="btn" data-x>Close</button></div>`);
  d.onclick = async (e) => {
    const f = e.target.closest('[data-fscan]'), x = e.target.closest('[data-fdel]'), o = e.target.closest('[data-d]');
    if (f) { const rec = (await db.handles.all()).find((r) => r.id === f.dataset.fscan); closeDialog(); if (rec) { try { if (await rec.handle.requestPermission({ mode: 'read' }) === 'granted') { busy('Scanning…'); await scanHandle(rec, { quiet: false }); } } catch (err) { toast('Permission was not granted'); } finally { unbusy(); render(); } } }
    else if (x) { await db.handles.del(x.dataset.fdel); closeDialog(); devicesDialog(); }
    else if (o) {
      closeDialog();
      if (o.dataset.d === 'folder') addWatchedFolder();
      else if (o.dataset.d === 'files') { L.fileMode = { type: 'add' }; $('file').click(); }
      else if (o.dataset.d === 'dir') $('fileDir').click();
      else if (o.dataset.d === 'unignore') { store.set(ignoredKey, '[]'); toast('Removed books can be added again'); }
    } else if (e.target.closest('[data-x]')) closeDialog();
  };
}
$('fileDir').onchange = async () => {
  const files = [...$('fileDir').files].filter((f) => /\.pdf$/i.test(f.name)); $('fileDir').value = '';
  if (!files.length) { toast('No PDFs found in that selection'); return; }
  const ign = getIgnored(); const have = new Set([...L.books.values()].map((b) => b.fp));
  const fresh = files.filter((f) => !have.has(`${f.name}|${f.size}`) && !ign.has(`${f.name}|${f.size}`));
  if (!fresh.length) { toast('Everything in that folder is already in your library'); return; }
  const added = await importFiles(fresh); if (added.length) toast(`Added ${added.length} book${added.length > 1 ? 's' : ''}`);
};
document.addEventListener('visibilitychange', () => { if (!document.hidden && document.body.classList.contains('view-library')) scanAll(); });

/* ---------------- adding files (button, drag & drop, share, file handler) ---------------- */
$('btnAdd').onclick = () => devicesDialog();
$('file').onchange = async () => {
  const files = [...$('file').files]; $('file').value = '';
  const mode = L.fileMode; L.fileMode = { type: 'add' };
  if (!files.length) return;
  if (mode.type === 'wish') {
    const w = L.wish.find((x) => x.id === mode.id); await importFiles(files.slice(0, 1), { wish: w });
  } else if (mode.type === 'attach') {
    await attachPdf(mode.id, files[0]);
  } else await importFiles(files);
};
async function attachPdf(id, file) {
  const b = L.books.get(id); if (!b) return;
  try {
    busy('Attaching PDF…');
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await pdfjsLib.getDocument(pdfParams(data)).promise;
    b.pages = pdf.numPages; b.size = file.size; b.fileName = file.name; b.fp = `${file.name}|${file.size}`; delete b.noFile;
    if (!b.cover) { try { b.cover = await renderCover(await pdf.getPage(1)); } catch {} }
    await db.files.put({ id, blob: file }); await saveBook(b); try { pdf.loadingTask.destroy(); } catch {}
    toast('PDF attached');
  } catch (e) { console.error(e); toast('That file could not be opened'); } finally { unbusy(); render(); }
}

let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  importFiles(files, { open: files.length === 1 });
});

// PDFs shared to the installed phone app (the service worker stashes them first)
async function openSharedPdf() {
  if (!location.search.includes('shared=1') || !('caches' in window)) return;
  try {
    const c = await caches.open('flippdf-shared');
    const r = await c.match('shared-pdf');
    history.replaceState(null, '', location.pathname + location.hash);
    if (!r) return;
    const blob = await r.blob();
    const name = decodeURIComponent(r.headers.get('x-name') || 'shared.pdf');
    await c.delete('shared-pdf');
    await importFiles([new File([blob], name, { type: 'application/pdf' })], { open: true });
  } catch (e) { console.warn(e); }
}
// "Open with Flip PDF" from the desktop (installed desktop app)
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (p) => {
    if (p.files && p.files.length) {
      const files = await Promise.all(p.files.map((h) => h.getFile()));
      importFiles(files, { open: files.length === 1 });
    }
  });
}

/* ---------------- backup & restore ---------------- */
async function backupDialog() {
  const info = await db.storageInfo();
  const d = openDialog(`<h3>Backup &amp; restore</h3>
    <p class="dlg-note">Your library lives on this device. A backup file lets you move it to another phone or computer, or keep a safety copy.</p>
    <div class="store-info">Flip PDF build ${BUILD} · ${L.books.size} books · using ${fmtBytes(info.usage)}${info.quota ? ` of ${fmtBytes(info.quota)}` : ''} · ${info.persisted ? 'protected from automatic cleanup' : 'browser may clear it if storage runs low'}</div>
    <div class="dlg-list">
      <button class="dlg-opt" data-b="full">Export backup with PDFs<small>One .zip with books, covers, shelves, notes and progress</small></button>
      <button class="dlg-opt" data-b="meta">Export backup without PDFs<small>Small file: only your organisation, notes and progress</small></button>
      <button class="dlg-opt" data-b="restore">Restore from a backup…<small>Adds anything missing; never overwrites your existing books</small></button>
    </div>
    <div class="dlg-btns"><button class="btn" data-x>Close</button></div>`);
  d.onclick = async (e) => {
    const o = e.target.closest('[data-b]');
    if (o) { closeDialog(); if (o.dataset.b === 'restore') $('fileRestore').click(); else exportBackup(o.dataset.b === 'full'); }
    else if (e.target.closest('[data-x]')) closeDialog();
  };
}
async function exportBackup(withPdfs) {
  try {
    busy('Preparing backup…', 0);
    const books = [...L.books.values()];
    const meta = {
      format: 'flippdf-backup', version: 1, exportedAt: Date.now(), withPdfs,
      books: books.map(({ cover, ...rest }) => ({ ...rest, hasCover: !!cover })),
      shelves: L.shelves, marks: L.marks, wish: L.wish,
    };
    const entries = [{ name: 'library.json', data: JSON.stringify(meta) }];
    for (const b of books) {
      if (b.cover) entries.push({ name: `covers/${b.id}.jpg`, data: b.cover });
      if (withPdfs && !b.noFile) { const rec = await db.files.get(b.id); if (rec) entries.push({ name: `pdfs/${b.id}.pdf`, data: rec.blob }); }
    }
    const zip = await makeZip(entries, (p) => busy('Packing backup…', p));
    const name = `flip-pdf-library-${new Date().toISOString().slice(0, 10)}.zip`;
    const a = document.createElement('a'); a.href = URL.createObjectURL(zip); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast(`Backup saved (${fmtBytes(zip.size)})`, 4500);
  } catch (e) { console.error(e); toast('Backup failed: ' + e.message, 5000); } finally { unbusy(); }
}
$('fileRestore').onchange = async () => {
  const f = $('fileRestore').files[0]; $('fileRestore').value = ''; if (!f) return;
  try {
    busy('Reading backup…');
    const map = await readZip(f);
    const metaBlob = map.get('library.json'); if (!metaBlob) throw new Error('This is not a Flip PDF backup');
    const meta = JSON.parse(await metaBlob.text());
    if (meta.format !== 'flippdf-backup') throw new Error('This is not a Flip PDF backup');
    let added = 0, skipped = 0, noPdf = 0;
    const haveFp = new Set([...L.books.values()].map((b) => b.fp));
    for (const s of meta.shelves || []) if (!L.shelves.some((x) => x.id === s.id)) await db.shelves.put(s);
    const known = new Set([...L.books.keys()]);
    for (const mb of meta.books || []) {
      if (known.has(mb.id) || (mb.fp && haveFp.has(mb.fp))) { skipped++; continue; }
      const { hasCover, ...b } = mb;
      const cv = map.get(`covers/${mb.id}.jpg`); b.cover = cv ? new Blob([cv], { type: 'image/jpeg' }) : null;
      const pdf = map.get(`pdfs/${mb.id}.pdf`);
      if (pdf) await db.files.put({ id: b.id, blob: new Blob([pdf], { type: 'application/pdf' }) }); else { b.noFile = true; noPdf++; }
      await db.books.put(b); added++;
    }
    const markIds = new Set(L.marks.map((m) => m.id));
    for (const m of meta.marks || []) if (!markIds.has(m.id) && (known.has(m.bookId) || (meta.books || []).some((x) => x.id === m.bookId))) await db.marks.put(m);
    const wishIds = new Set(L.wish.map((w) => w.id));
    for (const w of meta.wish || []) if (!wishIds.has(w.id)) await db.wish.put(w);
    await loadAll(); render();
    toast(`Restored ${added} book${added === 1 ? '' : 's'}${skipped ? `, ${skipped} already here` : ''}${noPdf ? `. ${noPdf} need their PDF re-attached (open the book’s details)` : ''}`, 7000);
  } catch (e) { console.error(e); toast('Restore failed: ' + e.message, 6000); } finally { unbusy(); }
};

/* ---------------- reader integration: progress, bookmarks, notes ---------------- */
let saveTimer = null;
function markVisited(b, from, to) {
  const n = b.pages || window.FlipReader.n || 0; if (!n) return;
  let v = b.visited && b.visited.length === n ? b.visited : '0'.repeat(n);
  for (let i = Math.max(0, from); i <= Math.min(n - 1, to); i++) v = v.slice(0, i) + '1' + v.slice(i + 1);
  b.visited = v;
}
async function flushProgress() {
  clearTimeout(saveTimer); saveTimer = null;
  const id = L.readerId; const b = id && L.books.get(id); if (!b) return;
  const n = window.FlipReader.n || b.pages;
  b.progress = L.page; b.openedAt = Date.now(); b.pages = n;
  if (L.last >= n - 1 && n > 1 && b.status !== 'finished' && pct(b) >= 85) { b.status = 'finished'; b.finishedAt = Date.now(); toast('Finished! Marked as read.'); }
  else if (L.page > 0 && (b.status === 'unread' || b.status === 'later')) b.status = 'reading';
  try { await saveBook(b); } catch (e) { console.warn(e); }
}
window.addEventListener('flip:open', async (e) => {
  L.readerId = e.detail.bookId; L.page = window.FlipReader.page;
  L.bookMarks = L.readerId ? await db.marks.byBook(L.readerId) : [];
  const b = L.books.get(L.readerId); if (b) { b.openedAt = Date.now(); b.pages = e.detail.n; saveBook(b); }
  updateBookmarkBtn(); renderHighlights(); if (!$('drawer').hidden) renderDrawer();
});
window.addEventListener('flip:page', (e) => {
  if (e.detail.bookId !== L.readerId) return;
  L.page = e.detail.idx; L.last = e.detail.last;
  updateBookmarkBtn();
  clearTimeout(saveTimer); saveTimer = setTimeout(flushProgress, 600);
  // a page only counts as visited once you've stayed on it for a moment (flicking past doesn't count)
  clearTimeout(L.visTimer);
  const from = e.detail.idx, to = e.detail.last;
  L.visTimer = setTimeout(() => {
    const b = L.books.get(L.readerId); if (!b || L.page !== from) return;
    markVisited(b, from, to); showReadPct(); clearTimeout(saveTimer); saveTimer = setTimeout(flushProgress, 300);
  }, 1200);
  showReadPct();
  if (!$('drawer').hidden) renderDrawer();
});
document.addEventListener('visibilitychange', () => { if (document.hidden) flushProgress(); });
window.addEventListener('pagehide', flushProgress);

const marksHere = () => L.bookMarks.filter((m) => m.type === 'bookmark' && m.page >= L.page && m.page <= Math.max(L.last, L.page));
function updateBookmarkBtn() {
  const on = marksHere().length > 0;
  $('bmIcon').setAttribute('fill', on ? 'currentColor' : 'none');
  $('btnBookmark').title = on ? 'Remove bookmark (B)' : 'Bookmark this page (B)';
  $('btnBookmark').classList.toggle('on', on);
}
async function toggleBookmark() {
  if (!L.readerId) return;
  const here = marksHere();
  if (here.length) {
    for (const m of here) await db.marks.del(m.id);
    L.bookMarks = L.bookMarks.filter((m) => !here.includes(m)); toast('Bookmark removed', 1400);
  } else {
    const m = { id: db.uid(), bookId: L.readerId, page: L.page, type: 'bookmark', text: '', createdAt: Date.now() };
    await db.marks.put(m); L.bookMarks.push(m); toast(`Bookmarked page ${L.page + 1}`, 1400);
  }
  L.marks = await db.marks.all(); updateBookmarkBtn(); if (!$('drawer').hidden) renderDrawer();
}
$('btnBookmark').onclick = toggleBookmark;

function showReadPct() {
  let s = $('readPct');
  if (!s) { s = document.createElement('span'); s.id = 'readPct'; s.className = 'readpct'; $('bar').appendChild(s); }
  const b = L.books.get(L.readerId); if (!b) { s.textContent = ''; return; }
  s.textContent = `${pct(b)}% read · ${visCount(b)} of ${b.pages || '?'} pages visited`;
}

/* ---------------- highlights & comments (draw a box over any part of a page) ---------------- */
const HL_COLORS = ['#ffd54a', '#7bdc8a', '#6ec6ff', '#ff8fb1'];
// Storytelling colour codes (the starting set; every book can rename, recolour, add or remove its own)
const DEFAULT_CODES = [
  ['#ff6b6b', 'Plot twist'], ['#4dabf7', 'Character development'], ['#b197fc', 'Genre & tone'], ['#ffd43b', 'Theme & motif'],
  ['#69db7c', 'Setting & world'], ['#ffa94d', 'Foreshadowing'], ['#f783ac', 'Great quote'],
];
const newCodes = (src = DEFAULT_CODES) => src.map(([color, label]) => ({ id: db.uid(), color, label }));
const bookOf = (id) => L.books.get(id);
const useCodes = (b) => !!(b && b.annot === 'codes' && Array.isArray(b.legend));
const codeOf = (b, m) => (useCodes(b) && m.code ? b.legend.find((c) => c.id === m.code) : null);
const markColor = (b, m) => (codeOf(b, m) || {}).color || m.color || HL_COLORS[0];
const markLabel = (b, m) => (codeOf(b, m) || {}).label || '';
const legendCounts = (b) => { const n = new Map(); L.marks.filter((m) => m.bookId === b.id && m.type === 'highlight' && m.code).forEach((m) => n.set(m.code, (n.get(m.code) || 0) + 1)); return n; };

// Ask once per book: annotate with colour codes, or just a plain highlighter?
async function askAnnotate(b) {
  const v = await pickOne({ title: 'Annotate this book with a colour code?',
    note: 'Colour codes turn highlights into meaning: for example red = plot twist, blue = character development. You can rename and recolour them any time. Or skip it and use a plain highlighter.',
    options: [
      { value: 'themes', label: 'Yes — storytelling codes', sub: 'Plot twist, Character development, Genre & tone, Theme, Setting, Foreshadowing, Quote' },
      { value: 'custom', label: 'Yes — make my own codes', sub: 'Start empty and name your own' },
      { value: 'plain', label: 'No — plain highlighter', sub: 'Just coloured highlights, no meanings' }] });
  if (!v) return false;
  if (v === 'plain') { b.annot = 'plain'; delete b.legend; }
  else { b.annot = 'codes'; b.legend = newCodes(v === 'themes' ? DEFAULT_CODES : [['#ff6b6b', 'Code 1'], ['#4dabf7', 'Code 2'], ['#ffd43b', 'Code 3']]); }
  await saveBook(b);
  if (v === 'custom') await editLegend(b);
  return true;
}

// Edit the colour-code list (rename, recolour, add, remove). Existing highlights follow automatically.
function editLegend(b) {
  return new Promise((resolve) => {
    if (!Array.isArray(b.legend)) b.legend = [];
    let rows = b.legend.map((c) => ({ ...c }));
    const draw = () => {
      const d = $('dialog'); d.hidden = false;
      d.innerHTML = `<div class="modal-bg" data-x></div><div class="dlg" role="dialog" aria-modal="true"><h3>Colour codes · ${esc(b.title)}</h3>
        <p class="dlg-note">Each colour has a meaning for this book. Rename it or pick a new colour — highlights you already made update to match.</p>
        <div class="legend-rows">${rows.map((r, i) => `<div class="lg-row"><input type="color" value="${esc(r.color)}" data-i="${i}" data-k="color" aria-label="Colour"><input type="text" value="${esc(r.label)}" data-i="${i}" data-k="label" maxlength="40" placeholder="Name this code"><button class="mini danger" data-rm="${i}" aria-label="Remove">✕</button></div>`).join('') || '<div class="side-hint">No codes yet.</div>'}</div>
        <div class="dlg-btns" style="justify-content:flex-start"><button class="btn" data-add>+ Add code</button><button class="btn" data-reset>Reset to storytelling codes</button></div>
        <div class="dlg-btns"><button class="btn" data-x>Cancel</button><button class="btn primary" data-save>Save</button></div></div>`;
    };
    draw();
    const d = $('dialog');
    d.oninput = (e) => { const t = e.target.closest('[data-i]'); if (t) rows[Number(t.dataset.i)][t.dataset.k] = t.value; };
    d.onclick = async (e) => {
      const rm = e.target.closest('[data-rm]');
      if (rm) { rows.splice(Number(rm.dataset.rm), 1); draw(); return; }
      if (e.target.closest('[data-add]')) { const used = new Set(rows.map((r) => r.color)); const c = ['#ff6b6b', '#4dabf7', '#b197fc', '#ffd43b', '#69db7c', '#ffa94d', '#f783ac', '#63e6be', '#e599f7'].find((x) => !used.has(x)) || '#cccccc'; rows.push({ id: db.uid(), color: c, label: '' }); draw(); d.querySelector('.lg-row:last-child input[type=text]')?.focus(); return; }
      if (e.target.closest('[data-reset]')) { rows = newCodes(); draw(); return; }
      if (e.target.closest('[data-save]')) {
        rows = rows.map((r, i) => ({ ...r, label: (r.label || '').trim() || `Code ${i + 1}` }));
        const keep = new Set(rows.map((r) => r.id));
        for (const m of L.marks.filter((x) => x.bookId === b.id && x.code && !keep.has(x.code))) { // removed code: keep the highlight in its last colour
          const old = b.legend.find((c) => c.id === m.code); m.color = old ? old.color : m.color; delete m.code; await db.marks.put(m);
        }
        b.legend = rows; b.annot = 'codes'; await saveBook(b);
        L.bookMarks = L.readerId === b.id ? await db.marks.byBook(b.id) : L.bookMarks; L.marks = await db.marks.all();
        closeDialog(); refreshAnnotations(); resolve(true);
      } else if (e.target.closest('[data-x]')) { closeDialog(); resolve(false); }
    };
    });
}
function refreshAnnotations() {
  renderHighlights(); if (L.hl) drawHlBar(); if (!$('drawer').hidden) renderDrawer(); if (L.sheetId) renderSheet(); if (L.route.name === 'notes') renderNotes();
}
function renderHighlights() {
  const R = window.FlipReader; if (!L.readerId) return;
  const byPage = new Map();
  L.bookMarks.filter((m) => m.type === 'highlight' && m.rect).forEach((m) => (byPage.get(m.page) || byPage.set(m.page, []).get(m.page)).push(m));
  for (let i = 0; i < R.n; i++) {
    const pg = R.pageEl(i); if (!pg) continue;
    let layer = pg.querySelector(':scope > .hl-layer');
    const list = byPage.get(i);
    if (!list) { layer && layer.remove(); continue; }
    if (!layer) { layer = document.createElement('div'); layer.className = 'hl-layer'; pg.appendChild(layer); }
    layer.innerHTML = list.map((m) => `<div class="hl${m.text ? ' has-c' : ''}" data-mid="${m.id}" style="left:${m.rect.x * 100}%;top:${m.rect.y * 100}%;width:${m.rect.w * 100}%;height:${m.rect.h * 100}%;--c:${markColor(bookOf(L.readerId), m)}" title="${esc([markLabel(bookOf(L.readerId), m), m.text].filter(Boolean).join(': ') || 'Highlight')}"></div>`).join('');
  }
}
window.addEventListener('flip:built', () => { renderHighlights(); });

function drawHlBar() {
  const bar = $('hlbar'); if (!bar) return; const b = bookOf(L.readerId);
  if (useCodes(b)) {
    if (!b.legend.some((c) => c.id === L.hlCode)) L.hlCode = b.legend[0] && b.legend[0].id;
    bar.innerHTML = `<div class="hl-codes">${b.legend.map((c) => `<button class="code${c.id === L.hlCode ? ' on' : ''}" data-code="${c.id}" style="--c:${esc(c.color)}"><i></i>${esc(c.label)}</button>`).join('')}</div>
      <div class="hl-act"><button class="btn" data-edit-codes>Edit codes</button><button class="btn" data-plain>Plain</button><button class="btn primary" data-done>Done</button></div>`;
  } else {
    bar.innerHTML = `<div class="hl-codes"><span>Drag on the page</span>` + HL_COLORS.map((c) => `<button class="sw${c === L.hlColor ? ' on' : ''}" data-c="${c}" style="--c:${c}" aria-label="Colour"></button>`).join('') + `</div><div class="hl-act"><button class="btn" data-codes>Use colour codes</button><button class="btn primary" data-done>Done</button></div>`;
  }
}
async function setHighlightMode(on) {
  if (!on) { L.hl = false; document.body.classList.remove('hl-on'); $('btnHighlight').classList.remove('on'); window.FlipReader.refresh(); const x = $('hlbar'); if (x) x.hidden = true; return; }
  const b = bookOf(L.readerId); if (!b) return;
  if (!b.annot) { if (!(await askAnnotate(b))) return; }
  L.hl = true; document.body.classList.add('hl-on'); $('btnHighlight').classList.add('on');
  let bar = $('hlbar');
  if (!bar) { bar = document.createElement('div'); bar.id = 'hlbar'; bar.className = 'hlbar'; document.body.appendChild(bar); }
  document.body.style.setProperty('--barh', $('bar').offsetHeight + 'px'); bar.hidden = false;
  drawHlBar(); renderHighlights();
}
$('btnHighlight').onclick = () => setHighlightMode(!L.hl);
document.addEventListener('click', (e) => {
  const bar = e.target.closest('#hlbar'); if (!bar) return;
  const c = e.target.closest('[data-c]'); if (c) { L.hlColor = c.dataset.c; store.set('hlColor', L.hlColor); bar.querySelectorAll('.sw').forEach((x) => x.classList.toggle('on', x === c)); }
  const code = e.target.closest('[data-code]'); if (code) { L.hlCode = code.dataset.code; bar.querySelectorAll('.code').forEach((x) => x.classList.toggle('on', x === code)); }
  const b = bookOf(L.readerId);
  if (e.target.closest('[data-edit-codes]') && b) editLegend(b);
  if (e.target.closest('[data-codes]') && b) { (async () => { if (!Array.isArray(b.legend) || !b.legend.length) { b.legend = newCodes(); } b.annot = 'codes'; await saveBook(b); refreshAnnotations(); })(); }
  if (e.target.closest('[data-plain]') && b) { (async () => { b.annot = 'plain'; await saveBook(b); refreshAnnotations(); })(); }
  if (e.target.closest('[data-done]')) setHighlightMode(false);
});

async function editMark(m) {
  return new Promise((resolve) => {
    const isHl = m.type === 'highlight';
    const d = openDialog(`<h3>${isHl ? 'Highlight' : m.type === 'note' ? 'Note' : 'Bookmark'} · page ${m.page + 1}</h3>
      <label class="fld">${isHl ? 'Comment (optional)' : 'Text'}<textarea id="mkText" rows="4" maxlength="600">${esc(m.text || '')}</textarea></label>
      ${isHl ? (useCodes(bookOf(m.bookId))
        ? `<div class="hl-codes pick">${bookOf(m.bookId).legend.map((c) => `<button class="code${c.id === m.code ? ' on' : ''}" data-pc="${c.id}" style="--c:${esc(c.color)}"><i></i>${esc(c.label)}</button>`).join('')}</div>`
        : `<div class="hl-cols">${HL_COLORS.map((c) => `<button class="sw${c === (m.color || HL_COLORS[0]) ? ' on' : ''}" data-c="${c}" style="--c:${c}" aria-label="Colour"></button>`).join('')}</div>`) : ''}
      <div class="dlg-btns"><button class="btn danger" id="mkDel">Delete</button><button class="btn" data-x>Cancel</button><button class="btn primary" id="mkOk">Save</button></div>`);
    let color = m.color, code = m.code; $('mkText').focus();
    d.onclick = async (e) => {
      const pc = e.target.closest('[data-pc]');
      if (pc) { code = pc.dataset.pc; d.querySelectorAll('.code').forEach((x) => x.classList.toggle('on', x === pc)); return; }
      const c = e.target.closest('[data-c]');
      if (c) { color = c.dataset.c; d.querySelectorAll('.sw').forEach((x) => x.classList.toggle('on', x === c)); return; }
      if (e.target.closest('#mkOk')) { m.text = $('mkText').value.trim(); if (isHl) { const cd = useCodes(bookOf(m.bookId)) && code ? bookOf(m.bookId).legend.find((x) => x.id === code) : null; if (cd) { m.code = cd.id; m.color = cd.color; } else m.color = color || m.color; } await db.marks.put(m); closeDialog(); afterMarkChange(); resolve(); }
      else if (e.target.closest('#mkDel')) { await db.marks.del(m.id); L.bookMarks = L.bookMarks.filter((x) => x.id !== m.id); closeDialog(); afterMarkChange(); resolve(); }
      else if (e.target.closest('[data-x]')) { closeDialog(); resolve(); }
    };
  });
}
async function afterMarkChange() {
  L.marks = await db.marks.all(); updateBookmarkBtn(); renderHighlights(); if (!$('drawer').hidden) renderDrawer();
}

// drawing a box
let drag = null;
$('stage').addEventListener('pointerdown', (e) => {
  if (!L.hl) return;
  const hl = e.target.closest('.hl');
  if (hl) { e.preventDefault(); const m = L.bookMarks.find((x) => x.id === hl.dataset.mid); if (m) editMark(m); return; }
  const pg = e.target.closest('.page'); if (!pg) return;
  e.preventDefault(); const r = pg.getBoundingClientRect();
  const box = document.createElement('div'); box.className = 'hl draft'; { const bk = bookOf(L.readerId); const cd = useCodes(bk) ? bk.legend.find((c) => c.id === L.hlCode) : null; box.style.setProperty('--c', cd ? cd.color : L.hlColor); }
  let layer = pg.querySelector(':scope > .hl-layer'); if (!layer) { layer = document.createElement('div'); layer.className = 'hl-layer'; pg.appendChild(layer); }
  layer.appendChild(box);
  drag = { pg, r, box, x0: (e.clientX - r.left) / r.width, y0: (e.clientY - r.top) / r.height, id: e.pointerId };
  drag.x1 = drag.x0; drag.y1 = drag.y0;
  try { $('stage').setPointerCapture(e.pointerId); } catch {}
}, true);
$('stage').addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  drag.x1 = Math.min(1, Math.max(0, (e.clientX - drag.r.left) / drag.r.width)); drag.y1 = Math.min(1, Math.max(0, (e.clientY - drag.r.top) / drag.r.height));
  const x = Math.min(drag.x0, drag.x1), y = Math.min(drag.y0, drag.y1);
  Object.assign(drag.box.style, { left: x * 100 + '%', top: y * 100 + '%', width: Math.abs(drag.x1 - drag.x0) * 100 + '%', height: Math.abs(drag.y1 - drag.y0) * 100 + '%' });
});
async function endDrag(e) {
  if (!drag || (e && e.pointerId !== drag.id)) return;
  const d = drag; drag = null; d.box.remove();
  const rect = { x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0) };
  if (rect.w < 0.02 || rect.h < 0.01) return;               // ignore taps
  const idx = Number(d.pg.dataset.n) - 1;
  const bk = bookOf(L.readerId); const cd = useCodes(bk) ? bk.legend.find((c) => c.id === L.hlCode) : null;
  const m = { id: db.uid(), bookId: L.readerId, page: idx, type: 'highlight', rect, color: cd ? cd.color : L.hlColor, code: cd ? cd.id : undefined, text: '', createdAt: Date.now() };
  await db.marks.put(m); L.bookMarks.push(m); await afterMarkChange();
  toast(cd ? `${cd.label} — tap the highlight to add a comment` : 'Highlighted — tap it to add a comment', 2200);
}
$('stage').addEventListener('pointerup', endDrag);
$('stage').addEventListener('pointercancel', endDrag);
$('stage').addEventListener('click', (e) => { if (L.hl && !e.target.closest('button')) { e.stopPropagation(); e.preventDefault(); } }, true);

function renderDrawer() {
  const b = bookOf(L.readerId); const codes = useCodes(b);
  if (!codes) L.drawerCode = null;
  let items = [...L.bookMarks].sort((a, c) => a.page - c.page);
  if (codes && L.drawerCode) items = items.filter((m) => m.type === 'highlight' && m.code === L.drawerCode);
  const counts = codes ? (() => { const n = new Map(); L.bookMarks.filter((m) => m.type === 'highlight' && m.code).forEach((m) => n.set(m.code, (n.get(m.code) || 0) + 1)); return n; })() : null;
  $('drawer').innerHTML = `
    <div class="dr-head"><h3>Bookmarks, notes &amp; highlights</h3><button class="mini" data-dr="close" aria-label="Close">✕</button></div>
    ${codes ? `<div class="hl-codes legend-filter"><button class="code${!L.drawerCode ? ' on' : ''}" data-dr="fcode" data-id="" style="--c:#999"><i></i>All</button>${b.legend.map((c) => `<button class="code${L.drawerCode === c.id ? ' on' : ''}" data-dr="fcode" data-id="${c.id}" style="--c:${esc(c.color)}"><i></i>${esc(c.label)} <small>${counts.get(c.id) || 0}</small></button>`).join('')}</div><button class="mini" data-dr="editcodes">✎ Edit colour codes</button>` : ''}
    <form class="dr-form" id="noteForm"><textarea name="text" rows="3" maxlength="600" placeholder="Write a note for page ${L.page + 1}…"></textarea>
      <button class="btn primary">Save note</button></form>
    <div class="dr-list">${items.length ? items.map((m) => { const lab = b ? markLabel(b, m) : ''; return `
      <div class="mark" data-dr="go" data-page="${m.page}"><span class="m-ico">${m.type === 'note' ? '✎' : m.type === 'highlight' ? `<i class="dot" style="--c:${markColor(b, m)}"></i>` : '🔖'}</span><span class="m-pg">Page ${m.page + 1}</span>
        <span class="m-tx">${lab ? `<b class="m-code" style="--c:${markColor(b, m)}">${esc(lab)}</b> ` : ''}${esc(m.text || (m.type === 'highlight' ? (lab ? '' : 'Highlight') : 'Bookmark'))}</span>${m.type !== 'bookmark' ? `<button class="mini" data-dr="edit" data-mid="${m.id}" aria-label="Edit">✎</button>` : ''}<button class="mini danger" data-dr="del" data-mid="${m.id}" aria-label="Delete">✕</button></div>`; }).join('')
      : '<div class="side-hint">Nothing here yet. Use the bookmark button, highlight (H), or write a note above.</div>'}</div>`;
}
function toggleDrawer(force) {
  const open = force ?? $('drawer').hidden;
  $('drawer').hidden = !open; if (open) { renderDrawer(); $('drawer').querySelector('textarea')?.focus(); }
}
$('btnNotes').onclick = () => toggleDrawer();
$('drawer').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-dr]'); if (!t) return;
  const k = t.dataset.dr;
  if (k === 'close') toggleDrawer(false);
  else if (k === 'fcode') { L.drawerCode = t.dataset.id || null; renderDrawer(); }
  else if (k === 'editcodes') { const b = bookOf(L.readerId); if (b) editLegend(b); }
  else if (k === 'del') {
    e.stopPropagation(); await db.marks.del(t.dataset.mid);
    L.bookMarks = L.bookMarks.filter((m) => m.id !== t.dataset.mid); await afterMarkChange();
  } else if (k === 'edit') { e.stopPropagation(); const m = L.bookMarks.find((x) => x.id === t.dataset.mid); if (m) editMark(m); } else if (k === 'go') { window.FlipReader.goto(Number(t.dataset.page)); if (innerWidth < 720) toggleDrawer(false); }
});
$('drawer').addEventListener('submit', async (e) => {
  if (e.target.id !== 'noteForm') return; e.preventDefault();
  const text = new FormData(e.target).get('text').toString().trim(); if (!text || !L.readerId) return;
  const m = { id: db.uid(), bookId: L.readerId, page: L.page, type: 'note', text, createdAt: Date.now() };
  await db.marks.put(m); L.bookMarks.push(m); L.marks = await db.marks.all(); renderDrawer(); toast('Note saved', 1400);
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (document.body.classList.contains('menu-open')) { toggleMenu(false); $('btnMenu').focus(); return; }
    if (!$('dialog').hidden) { $('dialog').querySelector('[data-x]')?.click(); return; }
    if (!$('sheet').hidden) { closeSheet(); return; }
    if (!$('drawer').hidden) { toggleDrawer(false); return; }
    if (L.selecting) { setSelecting(false); return; }
    if (document.body.classList.contains('view-reader')) location.hash = '#/library';
    return;
  }
  if (e.target.closest('input,textarea,select') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!document.body.classList.contains('view-reader') || !L.readerId) return;
  if (e.key === 'b' || e.key === 'B') toggleBookmark();
  else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); toggleDrawer(); }
  else if (e.key === 'h' || e.key === 'H') setHighlightMode(!L.hl);
});

/* ---------------- reader overflow menu ---------------- */
$('btnMore').onclick = (e) => { e.stopPropagation(); $('moreMenu').hidden = !$('moreMenu').hidden; };
$('moreMenu').addEventListener('click', (e) => {
  const t = e.target.closest('[data-proxy]'); $('moreMenu').hidden = true;
  if (t) $(t.dataset.proxy).click();
});
document.addEventListener('click', (e) => { if (!e.target.closest('#moreMenu,#btnMore')) $('moreMenu').hidden = true; });
window.addEventListener('hashchange', () => { $('moreMenu').hidden = true; });

/* ---------------- routing ---------------- */
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, ''); const [path, query = ''] = raw.split('?');
  const [a = 'library', b] = path.split('/');
  const q = new URLSearchParams(query);
  if (a === 'read' && b) return { name: 'read', key: b, page: q.get('p') ? Math.max(0, Number(q.get('p')) - 1) : null };
  if (a === 'shelf' && b) return { name: 'shelf', key: b };
  if (a === 'cat' && b) return { name: 'cat', key: decodeURIComponent(b) };
  if (PAGES.includes(a)) return { name: a, key: b ? decodeURIComponent(b) : '', com: true };
  if (a === 'wishlist') return { name: 'wishlist', key: '' };
  if (a === 'notes') return { name: 'notes', key: '' };
  return { name: 'library', key: FILTERS[b] ? b : 'all' };
}
function setView(v) {
  document.body.classList.toggle('view-reader', v === 'reader');
  document.body.classList.toggle('view-library', v !== 'reader'); document.body.classList.toggle('view-com', v === 'com');
  if (v !== 'com' && com) { com.leave(); document.body.classList.remove('com-deep'); }
}
async function route() {
  const r = parseHash();
  if (r.name !== 'read' && document.body.classList.contains('view-reader')) await flushProgress();
  closeSheet(); toggleDrawer(false); if (L.hl && r.name !== 'read') setHighlightMode(false);
  if (r.name === 'read') { await enterReader(r.key, r.page); return; }
  if (r.com) { if (L.selecting) { L.selecting = false; L.selected.clear(); updateSelBar(); } L.route = r; setView('com'); $('title').textContent = ''; renderSide(); com.show(r); return; }
  if (r.name === 'shelf' && !L.shelves.some((s) => s.id === r.key)) { location.replace('#/library'); return; }
  if (L.selecting && (r.name !== L.route.name || r.key !== L.route.key)) { L.selecting = false; L.selected.clear(); }
  L.route = r; L.tag = null;
  setView('library'); document.title = 'Flip PDF';
  $('title').textContent = '';
  render();
}
async function enterReader(id, page) {
  const b = L.books.get(id);
  if (!b) { toast('That book is no longer in your library'); location.replace('#/library'); return; }
  if (b.noFile) { toast('This book’s PDF is missing. Open its details and attach the file.', 5000); location.replace('#/library'); openSheet(id); return; }
  if (window.FlipReader.bookId === id) {
    setView('reader'); window.FlipReader.activate();
    if (page != null) window.FlipReader.goto(page);
    $('title').textContent = b.title; return;
  }
  const rec = await db.files.get(id);
  if (!rec) { b.noFile = true; await saveBook(b); toast('This book’s PDF file is missing from storage.', 5000); location.replace('#/library'); return; }
  setView('reader');
  const file = new File([rec.blob], b.fileName || 'book.pdf', { type: 'application/pdf' });
  const ok = await window.FlipReader.loadFile(file, { bookId: id, title: b.title, startPage: page != null ? page : (b.progress || 0) });
  if (!ok) location.replace('#/library');
}
window.addEventListener('hashchange', route);
$('btnUp').onclick = () => { const r = L.route; const up = { work: '#/discover', author: '#/discover', rules: '#/discover', edit: '#/studio', new: '#/studio', check: '#/queue' }[r.name]; if (history.length > 1) history.back(); else location.hash = up || '#/discover'; };

/* ---------------- sharing a book ---------------- */
async function shareBook(b) {
  const rec = b.noFile ? null : await db.files.get(b.id), file = rec && new File([rec.blob], b.fileName || `${b.title}.pdf`, { type: 'application/pdf' });
  const can = file && navigator.canShare?.({ files: [file] }), size = file ? fmtBytes(file.size) : '';
  const d = openDialog(`<h3>Share “${esc(b.title)}”</h3><div class="dlg-list">
      ${file ? `<button class="dlg-opt" data-s="pdf">${can ? 'Send the PDF' : 'Save a copy of the PDF'}<small>${can ? `WhatsApp, email, Drive or nearby phones. ${size}` : `${size}. Then attach it wherever you like`}</small></button><button class="dlg-opt" data-s="flip">Send as a flipbook<small>One file that opens in any browser, with the page curl. Takes a moment to make</small></button>` : ''}
      <button class="dlg-opt" data-s="tip">Recommend it<small>A short message with the title and author, no file</small></button>
      ${file ? '<button class="dlg-opt" data-s="pub">Publish it on Flip PDF<small>Only if you wrote or drew it. Readers and critics can respond</small></button>' : ''}</div>
      <p class="dlg-note">Only send files you’re allowed to share.</p><div class="dlg-btns"><button class="btn" data-x>Close</button></div>`);
  d.onclick = async (e) => {
    if (e.target.closest('[data-x]')) { closeDialog(); return; } const k = e.target.closest('[data-s]')?.dataset.s; if (!k) return; closeDialog();
    if (k === 'pdf') {
      if (can) { try { await navigator.share({ files: [file], title: b.title }); return; } catch (x) { if (x.name === 'AbortError') return; } }
      const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); toast('PDF saved to your downloads');
    } else if (k === 'flip') {
      const go = () => setTimeout(() => window.FlipReader.exportBook(), 400);
      if (window.FlipReader.bookId === b.id) go(); else window.addEventListener('flip:open', go, { once: true });
      if (!document.body.classList.contains('view-reader')) { closeSheet(); location.hash = '#/read/' + b.id; }
    } else if (k === 'tip') com.share({ title: b.title, text: `I’m reading “${b.title}”${b.author ? ` by ${b.author}` : ''}${b.rating ? ` and I’d give it ${b.rating} out of 5` : ''}.`, url: location.origin + '/' });
    else com.publishFrom({ file, title: b.title, kind: /comic|manga/i.test(b.category || '') ? 'comic' : 'story' });
  };
}
$('btnShare').onclick = () => { const b = L.books.get(L.readerId); if (b) shareBook(b); };

/* ---------------- boot ---------------- */
com = initCommunity({ $, esc, toast, busy, unbusy, openDialog, closeDialog, confirmBox, icon, pdfjsLib, pdfParams, menu: () => renderSide() });
(async function init() {
  try {
    await db.open();
    await loadAll();
  } catch (e) {
    console.error(e);
    $('libBody').innerHTML = `<div class="empty"><h3>Library storage isn’t available</h3><p>This browser mode doesn’t allow saving books (private/incognito windows often block it). Open Flip PDF in a normal window.</p></div>`;
    return;
  }
  await route();
  openSharedPdf();
  scanAll();
})();

// small hook for automated tests
window.__lib = { L, importFiles, db };
