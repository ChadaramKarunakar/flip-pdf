// Flip PDF community: discover, read, critique, publish. Talks to /api (functions/api) and renders into #comBody.
let X, $, esc, me = null, genres = [], waiting = 0, state = 'unknown', turn = 0, book = null, onKey = null;
const S = { kind: '', genre: '', sort: 'new', critics: false, q: '' };
const STATUS = { draft: 'Draft', pending: 'Waiting for approval', live: 'Published', returned: 'Needs changes', removed: 'Taken down' };
const ls = { get: (k) => { try { return localStorage.getItem('flippdf:' + k); } catch { return null; } }, set: (k, v) => { try { v == null ? localStorage.removeItem('flippdf:' + k) : localStorage.setItem('flippdf:' + k, v); } catch {} } };
const ago = (t) => { const d = (Date.now() - t) / 864e5; return d < 1 / 24 ? 'just now' : d < 1 ? `${Math.floor(d * 24)}h ago` : d < 30 ? `${Math.floor(d)}d ago` : new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); };
const num = (n) => new Intl.NumberFormat(undefined, { notation: 'compact' }).format(n || 0), many = (n, w) => `${num(n)} ${w}${n === 1 ? '' : 's'}`;
const img = (id) => 'api/img/' + encodeURIComponent(id);
const stars = (n) => `<span class="rate" aria-label="${n} out of 5">${'★'.repeat(Math.round(n))}<i>${'★'.repeat(5 - Math.round(n))}</i></span>`;
const face = (u, s = 44) => (u.avatar ? `<img class="face-pic" src="${img(u.avatar)}" width="${s}" height="${s}" alt="">` : `<span class="face-pic" style="width:${s}px;height:${s}px;font-size:${s * 0.42}px" aria-hidden="true">${esc((u.name || '?').trim()[0]?.toUpperCase() || '?')}</span>`);

async function api(method, path, body) {
  let r; try { r = await fetch('api/' + path, { method, credentials: 'same-origin', headers: { 'x-flip': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); }
  catch { const e = new Error('You’re offline. Your own library still works.'); e.offline = 1; throw e; }
  let d = null; try { d = await r.json(); } catch {}
  if (!d) { const e = new Error('Publishing isn’t switched on yet.'); e.setup = 1; throw e; }
  if (!r.ok) { const e = new Error(d.error || 'Something went wrong'); e.setup = d.setup; e.code = r.status; if (r.status === 401) me = null; throw e; }
  return d;
}
async function loadMe() {
  try { const d = await api('GET', 'me'); me = d.me; genres = d.genres; waiting = d.waiting; state = 'on'; } catch (e) { state = e.setup ? 'setup' : 'offline'; }
  X.menu(); return me;
}
// runs an action, showing any problem as a message
const act = async (f, busyText) => { try { if (busyText) X.busy(busyText); return await f(); } catch (e) { X.toast(e.message, 5000); return null; } finally { if (busyText) X.unbusy(); } };

/* ---------- accounts ---------- */
// only a stretched version of the password is ever sent
async function stretch(email, pw) {
  if (pw.length < 8) throw new Error('Passwords have at least 8 characters'); const t = new TextEncoder(), k = await crypto.subtle.importKey('raw', t.encode(pw.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  return [...new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: t.encode('flip-pdf:' + email.trim().toLowerCase()), iterations: 600000 }, k, 256))].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function signIn(why = 'Join to publish, review and follow authors.') {
  return new Promise((done) => {
    let email = '', d; const end = (ok) => { X.closeDialog(); X.menu(); done(ok); };
    const mail = () => `<label class="fld">Email<input name="email" type="email" autocomplete="email" required maxlength="200" value="${esc(email)}"></label>`, pw = (l, a) => `<label class="fld">${l}<input name="pass" type="password" autocomplete="${a}" required minlength="8" maxlength="200"></label>`;
    const step = (html, ok, links, send) => {
      d = X.openDialog(`<form class="dform">${html}<p class="err" role="alert" hidden></p><div class="dlg-btns"><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">${ok}</button></div><div>${links.map(([k, l]) => `<button type="button" class="quiet" data-go="${k}">${l}</button>`).join('')}</div></form>`);
      const f = d.querySelector('form'), b = f.querySelector('.primary'), p = f.querySelector('.err'); f.querySelector('input')?.focus();
      d.onclick = (e) => { const g = e.target.closest('[data-go]'); if (g) { email = f.elements.email.value; go[g.dataset.go](); } else if (e.target.closest('[data-x]')) end(false); };
      f.onsubmit = async (e) => { e.preventDefault(); b.disabled = true; p.hidden = true; try { const x = new FormData(f); email = x.get('email').trim(); await send(x, await stretch(email, x.get('pass'))); await loadMe(); end(true); } catch (x) { p.textContent = x.message; p.hidden = false; b.disabled = false; } };
    };
    const go = {
      join: () => step(`<h3>Create your profile</h3><p class="dlg-note">${esc(why)} Readers see your pen name. Only the site owner sees your email.</p><label class="fld">Pen name<input name="name" required maxlength="40" autocomplete="nickname"></label><label class="fld">Username<input name="handle" required pattern="[A-Za-z0-9_]{3,24}" title="3 to 24 letters, numbers or _" maxlength="24" autocapitalize="none"></label>${mail()}${pw('Password, 8 characters or more', 'new-password')}
        <label class="tick"><input type="checkbox" name="agree" required><span>I’m 18 or older and I accept the <a class="lnk" href="#/rules" target="_blank">community rules</a></span></label>`, 'Join', [['in', 'I already have an account']], (f, pass) => api('POST', 'auth/register', { name: f.get('name'), handle: f.get('handle'), email, pass, agree: true })),
      in: () => step(`<h3>Sign in</h3>${mail()}${pw('Password', 'current-password')}`, 'Sign in', [['join', 'Create a profile'], ['code', 'I have a reset code'], ], (f, pass) => api('POST', 'auth/login', { email, pass })),
      code: () => step(`<h3>Reset your password</h3><p class="dlg-note">Ask the site owner for a reset code.</p>${mail()}<label class="fld">Reset code<input name="code" required maxlength="20" autocomplete="off"></label>${pw('New password', 'new-password')}`, 'Save and sign in', [['in', 'Back to sign in']], (f, pass) => api('POST', 'auth/reset', { email, code: f.get('code'), pass })),
    };
    (ls.get('joined') ? go.in : go.join)();
  }).then((ok) => { if (ok) ls.set('joined', '1'); return ok; });
}
const need = async (why) => (me?.ready ? true : signIn(why));

/* ---------- pieces ---------- */
const cloth = (t) => { let h = 7; for (const c of t) h = (h * 31 + c.codePointAt(0)) >>> 0; return `--h:${h % 360};--s:34%;--l:30%`; };
const coverOf = (w) => (w.cover ? `<img src="${img(w.cover)}" alt="" loading="lazy" draggable="false">` : `<div class="ph" style="${cloth(w.title || '')}"><span>${esc(w.title)}<small>${esc(w.author || '')}</small></span></div>`);
function shelves(list, href = (w) => '#/work/' + w.id) {
  const width = $('comBody').clientWidth || 800, n = width < 560 ? 2 : Math.max(3, Math.min(6, Math.floor(width / 190))), out = [];
  for (let i = 0; i < list.length; i += n) {
    const r = list.slice(i, i + n);
    out.push(`<div class="ledge-row cap"><div class="stand" style="--n:${n}">${r.map((w) => `<a class="book" href="${href(w)}" aria-label="${esc(w.title)} by ${esc(w.author)}"><div class="cover" style="--r:.68">${coverOf(w)}</div></a>`).join('')}</div><div class="ledge"></div>
      <div class="caps" style="--n:${n}">${r.map((w) => `<div><b>${esc(w.title)}</b><span>${esc(w.author)}</span><small>${w.rating ? `★ ${w.rating}, ` : ''}${w.status && w.status !== 'live' ? STATUS[w.status] : many(w.chapters, 'chapter')}</small></div>`).join('')}</div></div>`);
  }
  return `<div class="ledges">${out.join('')}</div>`;
}
const empty = (h, p, b = '') => `<div class="empty"><h3>${h}</h3><p>${p}</p>${b}</div>`;
const back = (href, t) => `<a class="crumb" href="${href}">‹ ${esc(t)}</a>`;

/* ---------- the pages ---------- */
const V = {
  async discover() {
    const kinds = [['', 'All'], ['story', 'Stories'], ['comic', 'Comics']];
    paint(`<div class="lib-tools com"><form class="searchbox" data-form="search">${X.icon('look2', 20)}<input type="search" name="q" value="${esc(S.q)}" placeholder="Search titles, tags or authors" aria-label="Search published works"></form>
      <div class="views">${kinds.map(([k, l]) => `<button data-c="kind" data-v="${k}" class="${S.kind === k ? 'on' : ''}" aria-pressed="${S.kind === k}">${l}</button>`).join('')}</div>
      <select data-ch="sort" aria-label="Sort"><option value="new">Recently updated</option><option value="top">Best rated</option><option value="read">Most read</option></select></div>
      <div class="hscroll"><button class="chip${S.critics ? ' on' : ''}" data-c="critics" aria-pressed="${S.critics}">Wants critics</button>${['', ...genres].map((g) => `<button class="chip${S.genre === g ? ' on' : ''}" data-c="genre" data-v="${esc(g)}" aria-pressed="${S.genre === g}">${esc(g || 'All genres')}</button>`).join('')}</div><div id="found"><div class="spinner mid"></div></div>`);
    $('comBody').querySelector('select').value = S.sort; await this.find(0);
  },
  async find(from) {
    const t = turn, d = await api('GET', 'works?' + new URLSearchParams({ kind: S.kind, genre: S.genre, sort: S.sort, q: S.q, critics: S.critics ? 1 : 0, from })); if (t !== turn || !$('found')) return;
    const filtered = S.kind || S.genre || S.q || S.critics, h = d.works.length ? shelves(d.works) + (d.more ? `<div class="mid"><button class="btn" data-c="more" data-v="${from + 24}">Show more</button></div>` : '')
      : from ? '' : filtered ? empty('Nothing matches', 'Try another genre or a shorter search.') : empty('Be the first to publish', 'Share a story, comic or manga and get real feedback on it.', '<a class="btn primary big" href="#/studio">Start writing</a>');
    if (from) { $('found').querySelector('[data-c=more]')?.parentElement.remove(); $('found').insertAdjacentHTML('beforeend', h); } else $('found').innerHTML = h;
  },
  async work(id) {
    const d = await api('GET', 'works/' + id), w = d.work, live = d.chapters.filter((c) => c.status === 'live'), at = ls.get('at:' + id), go = live.find((c) => c.id === at) || live[0];
    title(w.title);
    const cr = d.reviews.filter((r) => r.kind === 'critique'), rv = d.reviews.filter((r) => r.kind === 'review');
    paint(`<div class="wpage"><div class="wside"><div class="bp-hero"><div class="cover" style="--r:.68">${coverOf(w)}</div></div></div>
      <div class="wmain"><div class="bp-card"><h2>${esc(w.title)}</h2><p>By <a class="lnk" href="#/author/${esc(w.handle)}">${esc(w.author)}</a></p><p>${w.kind === 'comic' ? (w.dir === 'rtl' ? 'Manga, read right to left' : 'Comic') : 'Story'}, ${esc(w.genre)}${w.teen ? ', for teens and up' : ''}. ${w.done ? 'Complete' : 'Ongoing'}.</p>
        <p class="stats">${w.rating ? `${stars(w.rating)} ${w.rating}` : 'No ratings yet'}<span>${many(w.reads, 'read')}</span></p>
        <div class="d-btns">${go ? `<a class="btn primary" href="#/ch/${go.id}">${at && go.id === at ? 'Continue reading' : 'Start reading'}</a>` : ''}<button class="btn icon-only heart${w.saved ? ' on' : ''}" data-c="save" data-v="${id}" aria-label="Save to my list" aria-pressed="${w.saved}">${X.icon('fav', 22)}</button><button class="btn icon-only" data-c="shareWork" data-v="${id}" data-t="${esc(w.title)}" aria-label="Share">${X.icon('share', 22)}</button></div></div>
      ${w.mine ? `<div class="note-card">This is your work. <a class="lnk" href="#/edit/${id}">Open it in your studio</a></div>` : ''}${w.status !== 'live' ? `<div class="note-card">${STATUS[w.status]}. Only you and the site owner can see this page.</div>` : ''}
      ${w.blurb ? `<div class="prose sm">${prose(w.blurb)}</div>` : ''}${w.tags ? `<div class="chips">${w.tags.split(', ').map((t) => `<button class="chip" data-c="tag" data-v="${esc(t)}">#${esc(t)}</button>`).join('')}</div>` : ''}
      <h3>Chapters</h3><div class="clist">${live.map((c) => `<a href="#/ch/${c.id}"><span>${c.n}</span><b>${esc(c.title)}</b><small>${[c.likes && many(c.likes, 'like'), c.comments && many(c.comments, 'comment'), ago(c.published)].filter(Boolean).join(', ')}</small></a>`).join('') || '<p class="s-info">Nothing published yet.</p>'}</div>
      <div class="hrow"><h3>Critics</h3>${w.critics && !w.mine && w.status === 'live' ? `<button class="btn" data-c="critique" data-v="${id}" data-k="${w.kind}">Write a critique</button>` : ''}</div>
      ${w.critics ? `${w.ask ? `<div class="note-card"><b>The author asks:</b> ${esc(w.ask)}</div>` : ''}${cr.map((r) => rev(r, w)).join('') || '<p class="s-info">No critiques yet. A critique says what works and what could be better.</p>'}` : '<p class="s-info">This author isn’t taking critiques right now.</p>'}
      <div class="hrow"><h3>Reviews</h3>${!w.mine && w.status === 'live' ? `<button class="btn" data-c="review" data-v="${id}">Write a review</button>` : ''}</div>${rv.map((r) => rev(r, w)).join('') || '<p class="s-info">No reviews yet.</p>'}
      ${w.mine ? '' : `<button class="quiet" data-c="report" data-k="work" data-v="${id}">Report this work</button>`}${me?.admin && w.status === 'live' ? `<button class="quiet danger" data-c="takedown" data-k="work" data-v="${id}">Take this work down</button>` : ''}</div></div>`);
    V.now = d;
  },
  async ch(id) {
    const d = await api('GET', 'chapters/' + id), c = d.chapter; title(c.title); V.now = d;
    if (c.status === 'live') { ls.set('at:' + c.work, id); api('POST', `chapters/${id}/read`).catch(() => {}); }
    const body = c.kind === 'story' ? `<article class="prose read" style="--fs:${ls.get('fs') || 20}px">${prose(c.body, d.comments)}</article>` : c.dir === 'scroll' ? `<div class="strip">${d.pages.map((p, i) => `<img src="${img(p.id)}" width="${p.w}" height="${p.h}" loading="${i < 3 ? 'eager' : 'lazy'}" alt="Panel ${i + 1}">`).join('')}</div>` : `<div class="cstage"><div class="book-host chost"></div></div><div class="cbar"><button class="btn icon-only" data-c="turnL" aria-label="Turn left">${X.icon('left', 22)}</button><button class="btn" data-c="pageTalk" id="cpos"></button><button class="btn icon-only" data-c="turnR" aria-label="Turn right">${X.icon('right', 22)}</button></div>${c.dir === 'rtl' ? '<p class="s-info mid">Manga: read from right to left.</p>' : ''}`;
    const all = d.comments.filter((x) => x.at == null);
    paint(`<div class="rpage${c.kind === 'comic' ? ' wide' : ''}"><div class="hrow">${back('#/work/' + c.work, c.wtitle)}${c.kind === 'story' ? '<div class="fs"><button class="btn icon-only" data-c="fs" data-v="-2" aria-label="Smaller text">A−</button><button class="btn icon-only" data-c="fs" data-v="2" aria-label="Bigger text">A+</button></div>' : ''}</div>
      ${c.status !== 'live' ? `<div class="note-card">${STATUS[c.status]}. This is a preview.</div>` : ''}${c.next ? '<div class="note-card">Changes to this chapter are waiting for approval. This is the version readers see.</div>' : ''}
      ${c.kind === 'story' ? `<h2 class="chead">${esc(c.title)}</h2>` : ''}${body}
      <div class="cend"><button class="btn heart${c.liked ? ' on' : ''}" data-c="like" data-v="${id}" aria-pressed="${c.liked}">${X.icon('fav', 20)}<span>${num(c.likes)}</span></button>${d.before ? `<a class="btn" href="#/ch/${d.before.id}">Previous</a>` : ''}${d.after ? `<a class="btn primary" href="#/ch/${d.after.id}">Next: ${esc(d.after.title)}</a>` : `<a class="btn primary" href="#/work/${c.work}">Review this work</a>`}</div>
      <h3>Comments</h3><form data-form="say" class="say"><textarea name="body" rows="2" maxlength="1000" required placeholder="What did you think?" aria-label="Comment"></textarea><button class="btn primary">Post</button></form><div id="talk">${all.map(say).join('') || '<p class="s-info">No comments on the whole chapter yet.</p>'}</div></div>`);
    if (c.kind === 'comic' && c.dir !== 'scroll' && d.pages.length) comic(d);
  },
  async author(h) {
    const d = await api('GET', 'authors/' + h), a = d.author; title(a.name);
    paint(`<div class="apage"><div class="ahead">${face(a, 104)}<h2>${esc(a.name)}</h2><p>@${esc(a.handle)}</p>${a.bio ? `<div class="prose sm">${prose(a.bio)}</div>` : ''}
      <div class="facts4"><div><b>${num(a.followers)}</b>followers</div><div><b>${num(a.reads)}</b>reads</div><div><b>${num(a.critiques)}</b>critiques</div><div><b>${num(a.helpful)}</b>helpful votes</div></div>
      <div class="d-btns">${a.mine ? '<button class="btn primary" data-c="profile">Edit profile</button>' : `<button class="btn primary" data-c="follow" data-v="${esc(a.handle)}" aria-pressed="${!!a.following}">${a.following ? 'Following' : 'Follow'}</button>`}<button class="btn" data-c="shareAuthor" data-v="${esc(a.handle)}" data-t="${esc(a.name)}">Share</button></div></div>
      <h3>Published works</h3>${d.works.length ? shelves(d.works) : '<p class="s-info">Nothing published yet.</p>'}${d.critiques.length ? `<h3>As a critic</h3>${d.critiques.map((r) => `<a class="talk" href="#/work/${r.work}"><div><b>${esc(r.title)}</b><span>${ago(r.created)}</span></div><p>${esc((r.good + ' ' + r.better).slice(0, 220))}</p></a>`).join('')}` : ''}</div>`);
  },
  async studio() {
    if (!me?.ready) { paint(empty('Publish your own work', 'Stories, comics and manga. Readers can comment line by line, and critics can tell you what works and what doesn’t.', '<button class="btn primary big" data-c="signin">Sign in to start</button>')); return; }
    V.from = null; const d = await api('GET', 'mine');
    paint(`<div class="hrow start"><a class="btn primary" href="#/new">New work</a><a class="btn" href="#/author/${esc(me.handle)}">My author page</a></div>
      ${d.works.length ? shelves(d.works, (w) => '#/edit/' + w.id) : empty('Your first work starts here', 'Write it here, paste it in, or bring in a PDF or a set of pictures.')}
      ${d.works.filter((w) => w.returned || w.waiting || w.note).map((w) => `<a class="note-card" href="#/edit/${w.id}"><b>${esc(w.title)}</b>: ${w.status === 'removed' ? 'taken down. ' + esc(w.note) : w.returned ? 'the reviewer asked for changes.' : w.waiting ? 'waiting for approval.' : esc(w.note)}</a>`).join('')}
      <h3>Feedback on your work</h3>${d.feedback.map((f) => `<a class="talk" href="#/${f.chapter ? 'ch/' + f.chapter : 'work/' + f.work}"><div><b>${esc(f.name)}</b><span>${{ critique: 'critique', review: 'review', comment: 'comment' }[f.kind]} on ${esc(f.title)}, ${ago(f.created)}</span></div><p>${esc((f.body || '').trim().slice(0, 240))}</p></a>`).join('') || '<p class="s-info">Reviews, critiques and comments will show up here.</p>'}
      ${d.saved.length ? `<h3>Saved to read</h3>${shelves(d.saved)}` : ''}${d.following.length ? `<h3>From authors you follow</h3>${shelves(d.following)}` : ''}
      <p class="s-info">Picture space used: ${(d.used / 1048576).toFixed(1)} of ${Math.round(d.space / 1048576)} MB</p><button class="quiet" data-c="signout">Sign out</button><button class="quiet" data-c="passwd">Change password</button><button class="quiet danger" data-c="delMe">Delete my account</button>`);
  },
  async new() { if (!(await need('Sign in to publish your work.'))) { location.replace('#/discover'); return; } const from = V.from; paint(back('#/studio', 'My works') + workForm({ kind: from?.kind || 'story', title: from?.title || '', critics: 1, dir: 'ltr', genre: 'Other' }, true)); },
  async edit(id) {
    if (!me?.ready) return V.studio(); const d = await api('GET', 'works/' + id), w = d.work; if (!w.mine) { location.replace('#/work/' + id); return; } title(w.title); V.now = d;
    const f = w.next ? { ...w, ...w.next } : w;
    paint(`<div class="rpage"><div class="hrow">${back('#/studio', 'My works')}${w.status === 'live' ? `<a class="lnk" href="#/work/${id}">See the public page</a>` : ''}</div><h2>${esc(w.title)}</h2>
      ${w.note ? `<div class="note-card"><b>Note from the reviewer:</b> ${esc(w.note)}</div>` : ''}${w.next ? '<div class="note-card">Your new details are waiting for approval. Readers still see the old ones.</div>' : ''}
      <h3>Chapters</h3><div class="clist">${d.chapters.map((c) => `<a href="#/write/${c.id}"><span>${c.n}</span><b>${esc(c.title)}</b><small class="st-${c.status}">${STATUS[c.status]}${c.edited ? ', changes waiting' : ''}</small></a>`).join('') || '<p class="s-info">No chapters yet.</p>'}</div>
      <button class="btn primary" data-c="addCh" data-v="${id}">Add a chapter</button>
      <h3>Cover</h3><div class="covrow"><div class="cover" style="--r:.68">${coverOf({ ...f, author: me.name })}</div><button class="btn" data-c="setCover" data-v="${id}">Choose a picture</button></div>
      <h3>Details</h3>${workForm(f, false)}<button class="quiet danger" data-c="delWork" data-v="${id}">Delete this work</button></div>`);
  },
  async write(id) {
    if (!me?.ready) return V.studio(); const d = await api('GET', 'chapters/' + id), c = d.chapter; V.now = d; if (!c.mine) { location.replace('#/ch/' + id); return; } title(c.title);
    const v = c.next || c, lock = c.status === 'pending', local = ls.get('draft:' + id), txt = !lock && local != null && local !== v.body ? local : v.body;
    paint(`<div class="rpage"><div class="hrow">${back('#/edit/' + c.work, c.wtitle)}<span class="st st-${c.status}">${STATUS[c.status]}${c.next ? ', changes waiting' : ''}</span></div>
      ${c.note ? `<div class="note-card"><b>Note from the reviewer:</b> ${esc(c.note)}</div>` : ''}
      <form data-form="chapter" class="wform"><label class="fld">Chapter title<input name="title" maxlength="120" value="${esc(v.title)}" ${lock ? 'disabled' : ''}></label>
      ${c.kind === 'story' ? `<div class="hrow"><span class="s-info" id="count"></span>${lock ? '' : '<button type="button" class="btn" data-c="importText">Bring in a PDF or text file</button>'}</div><textarea name="body" class="paper" maxlength="120000" placeholder="Start writing. Leave an empty line between paragraphs. Use *stars* for italics and *** on its own line for a scene break." aria-label="Chapter text" ${lock ? 'disabled' : ''}>${esc(txt)}</textarea>`
        : `<div class="thumbs">${d.pages.map((p, i) => `<img src="${img(p.id)}" alt="Page ${i + 1}" loading="lazy">`).join('') || '<p class="s-info">No pages yet. Add pictures in reading order, or a PDF.</p>'}</div>${['draft', 'returned'].includes(c.status) ? `<div class="d-btns"><button type="button" class="btn primary" data-c="addPages">Add pictures or a PDF</button>${d.pages.length ? '<button type="button" class="btn" data-c="clearPages">Remove all pages</button>' : ''}</div>` : '<p class="s-info">Pages can’t change once a chapter is sent. To redo them, delete the chapter and add it again.</p>'}`}
      <div class="d-btns foot">${lock ? '<button type="button" class="btn" data-c="withdraw">Take it back to edit</button>' : `<button class="btn">${c.status === 'live' ? 'Send changes for approval' : 'Save draft'}</button>`}<a class="btn" href="#/ch/${id}">Preview</a>${['draft', 'returned'].includes(c.status) ? '<button type="button" class="btn primary" data-c="submit">Publish</button>' : ''}</div></form><button class="quiet danger" data-c="delCh" data-v="${id}">Delete this chapter</button></div>`);
    const ta = $('comBody').querySelector('.paper'); if (!ta || lock) return; let tm;
    const cnt = () => { const n = (ta.value.match(/\S+/g) || []).length; $('count').textContent = `${n.toLocaleString()} words`; }; cnt();
    ta.oninput = () => { cnt(); ls.set('draft:' + id, ta.value); clearTimeout(tm); if (c.status !== 'live') tm = setTimeout(() => { if (ta.isConnected) saveCh(true).catch(() => {}); }, 2500); };
  },
  async queue() {
    if (!me?.admin) { location.replace('#/discover'); return; } const d = await api('GET', 'admin/queue'); V.now = d; waiting = d.chapters.length + d.works.length + d.reports.length; X.menu();
    paint(`<div class="rpage"><div class="hrow start"><a class="btn" href="#/people">People</a></div>${waiting ? '' : empty('All caught up', 'New chapters, edits and reports will wait here for you.')}
      ${d.chapters.length ? `<h3>Chapters to approve</h3>${d.chapters.map((c) => `<a class="talk" href="#/check/${c.id}"><div><b>${esc(c.wtitle)}: ${esc(c.title)}</b><span>${c.edited ? 'edit' : c.wstatus === 'live' ? 'new chapter' : 'new ' + c.kind}</span></div><p>By ${esc(c.name)} (@${esc(c.handle)}), ${esc(c.genre)}</p></a>`).join('')}` : ''}
      ${d.works.length ? `<h3>Changed details</h3>${d.works.map((w, i) => `<div class="talk"><div><b>${esc(w.title)}</b><span>by ${esc(w.name)}</span></div>${w.next.cover ? `<div class="covrow"><div class="cover" style="--r:.68"><img src="${img(w.next.cover)}" alt="New cover"></div></div>` : ''}${['title', 'blurb', 'genre', 'tags', 'ask'].filter((k) => k in w.next && w.next[k] !== w[k]).map((k) => `<p><b>${{ title: 'Title', blurb: 'Description', genre: 'Genre', tags: 'Tags', ask: 'Question for critics' }[k]}:</b> ${esc(w.next[k])}</p>`).join('')}<div class="d-btns"><button class="btn primary" data-c="okWork" data-v="${i}">Approve</button><button class="btn" data-c="noWork" data-v="${i}">Send back</button></div></div>`).join('')}` : ''}
      ${d.reports.length ? `<h3>Reports</h3>${d.reports.map((r) => `<div class="talk"><div><b>${esc(r.reason)}</b><span>${ago(r.created)}, from ${esc(r.name)}</span></div><p>${r.what == null ? 'Already gone' : `${r.kind}: ${esc(r.what.slice(0, 300))}`}</p><div class="d-btns">${r.work ? `<a class="btn" href="#/${r.chapter ? 'ch/' + r.chapter : 'work/' + r.work}">Look</a><button class="btn danger" data-c="takedown" data-k="${r.kind}" data-v="${r.target}">Remove it</button>` : ''}<button class="btn" data-c="dismiss" data-v="${r.id}">Dismiss</button></div></div>`).join('')}` : ''}</div>`);
  },
  async check(id) {
    if (!me?.admin) { location.replace('#/discover'); return; } const d = await api('GET', 'chapters/' + id), c = d.chapter, w = (await api('GET', 'works/' + c.work)).work, v = c.next || c; V.now = d; title('Review');
    paint(`<div class="rpage">${back('#/queue', 'Review queue')}<h2>${esc(c.wtitle)}</h2><p>By <a class="lnk" href="#/author/${esc(w.handle)}">${esc(w.author)}</a>. ${esc(w.genre)}${w.tags ? ', ' + esc(w.tags) : ''}${w.teen ? ', teens and up' : ''}.</p>
      ${w.cover ? `<div class="covrow"><div class="cover" style="--r:.68">${coverOf(w)}</div></div>` : ''}${w.blurb ? `<div class="prose sm">${prose(w.blurb)}</div>` : ''}${w.ask ? `<p><b>Asks critics:</b> ${esc(w.ask)}</p>` : ''}
      <h2 class="chead">${esc(v.title)}</h2>${c.kind === 'story' ? `<article class="prose read">${prose(v.body)}</article>` : `<div class="strip">${d.pages.map((p, i) => `<img src="${img(p.id)}" width="${p.w}" height="${p.h}" loading="lazy" alt="Page ${i + 1}">`).join('')}</div>`}
      <div class="d-btns foot"><button class="btn primary" data-c="okCh">Approve and publish</button><button class="btn" data-c="noCh">Send back with a note</button></div></div>`);
  },
  async people() {
    if (!me?.admin) { location.replace('#/discover'); return; } const d = await api('GET', 'admin/people?q=' + encodeURIComponent(V.pq || '')); V.now = d;
    paint(`<div class="rpage"><div class="hrow">${back('#/queue', 'Review queue')}</div><form class="searchbox" data-form="people">${X.icon('look2', 20)}<input type="search" name="q" value="${esc(V.pq || '')}" placeholder="Search name, username or email" aria-label="Search people"></form><p class="s-info">Emails aren’t verified, so treat them as what the person typed.</p>
      ${d.people.map((p, i) => `<div class="talk"><div><span class="pp">${face(p)}<span><b>${esc(p.name)}</b> ${p.banned ? '(closed)' : `<a class="lnk" href="#/author/${esc(p.handle)}">@${esc(p.handle)}</a>`}<br><small>${esc(p.email)}</small></span></span><span>joined ${ago(p.created)}</span></div><p>${many(p.works, 'work')}, ${many(p.posts, 'review')} and comments</p><div class="d-btns">${p.you ? '<span class="s-info">This is you</span>' : p.banned ? `<button class="btn" data-c="forget" data-v="${i}">Let this email join again</button>` : `<button class="btn" data-c="resetPw" data-v="${i}">Reset password</button><button class="btn danger" data-c="banUser" data-v="${i}">Remove account</button>`}</div></div>`).join('') || '<p class="s-info">Nobody found.</p>'}</div>`);
  },
  async admin() {
    if (me?.admin) { location.replace('#/queue'); return; }
    if (!me) { paint(empty('Site owner', 'Sign in or create your own account first, then enter your admin key.', '<button class="btn primary big" data-c="signin">Sign in</button>')); return; }
    paint(`<div class="rpage"><form data-form="unlock" class="wform"><p>Enter the admin key you set in Cloudflare. You only do this once on your account.</p><label class="fld">Admin key<input name="key" type="password" required maxlength="200" autocomplete="off"></label><div class="d-btns"><button class="btn primary">Unlock admin tools</button></div></form></div>`);
  },
  async rules() {
    title('Community rules');
    paint(`<div class="rpage prose sm"><p>Flip PDF is for sharing work you made and helping each other get better.</p><h3>What you can publish</h3><p>Only publish stories, comics or art that you created or have permission to share. Don’t upload scans, translations or copies of someone else’s book or manga.</p>
      <h3>What isn’t allowed</h3><p>Sexual content of any kind, anything that sexualises minors, hate or harassment, threats, private information about real people, and spam. Mark violence or heavy themes as “teens and up”.</p>
      <h3>How to be a good critic</h3><p>Critique the work, not the person. Say what works, then what could be better, and give an example.</p>
      <h3>Your work stays yours</h3><p>You keep all rights. You let Flip PDF show the work here until you delete it. Deleting a work removes it, its comments and its reviews. You can delete your whole account from My works.</p>
      <h3>Review and reports</h3><p>The site owner reads every chapter before it goes public and can take work down. Use Report on any work, review or comment that breaks these rules, including a copy of your own work.</p><h3>Your data</h3><p>We store your email, your profile and what you post. Only the site owner can see your email. Your password never leaves your device in readable form.</p></div>`);
  },
};
V.home = V.discover;
const TITLES = { people: 'People', admin: 'Admin',  discover: 'Discover', studio: 'My works', new: 'New work', queue: 'Review queue' };
function title(t) { $('libTitle').textContent = t; document.title = `${t} — Flip PDF`; }
function paint(h) { $('comBody').innerHTML = h; }
function tidy() { if (book) { book.destroy(); book = null; } if (onKey) { removeEventListener('keydown', onKey); onKey = null; } }

// *italic*, **bold**, *** scene break; everything else is plain text
function prose(t, notes) {
  const blocks = /\n\s*\n/.test(t) ? t.split(/\n\s*\n+/) : t.split(/\n+/), n = new Map(); (notes || []).forEach((c) => c.at != null && n.set(c.at, (n.get(c.at) || 0) + 1));
  return blocks.map((b, i) => { const s = b.trim(); if (!s) return ''; if (/^(\*\s*\*\s*\*|-{3,}|#)$/.test(s)) return '<hr>';
    const h = esc(s).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*\n]+)\*/g, '<em>$1</em>').replace(/\n/g, '<br>');
    return notes ? `<p>${h}<button class="pin${n.get(i) ? ' has' : ''}" data-c="pin" data-v="${i}" aria-label="Comments on this paragraph">${n.get(i) || '+'}</button></p>` : `<p>${h}</p>`; }).join('');
}
const say = (c) => `<div class="talk"><div><a class="lnk" href="#/author/${esc(c.handle)}">${esc(c.name)}</a><span>${c.by ? 'author, ' : ''}${ago(c.created)}</span></div><p>${esc(c.body)}</p>${c.mine || V.now?.chapter?.mine || me?.admin ? `<button class="quiet" data-c="delSay" data-v="${c.id}">Delete</button>` : ''}${c.mine ? '' : `<button class="quiet" data-c="report" data-k="comment" data-v="${c.id}">Report</button>`}</div>`;
function rev(r, w) {
  const text = r.kind === 'critique' ? `${r.scores && Object.keys(r.scores).length ? `<div class="scores">${Object.entries(r.scores).map(([k, v]) => `<div><span>${esc(k)}</span><div class="pbar"><i style="width:${v * 20}%"></i></div><b>${v}</b></div>`).join('')}</div>` : ''}<p><b>What works.</b> ${esc(r.good)}</p><p><b>What could be better.</b> ${esc(r.better)}</p>${r.body ? `<p>${esc(r.body)}</p>` : ''}` : r.body ? `<p>${esc(r.body)}</p>` : '';
  return `<div class="talk"><div><a class="lnk" href="#/author/${esc(r.handle)}">${esc(r.name)}</a><span>${r.rating ? stars(r.rating) + ' ' : ''}${ago(r.created)}</span></div>${r.spoiler ? `<details><summary>Contains spoilers. Show it</summary>${text}</details>` : text}
    ${r.mine ? `<button class="quiet" data-c="delRev" data-v="${r.id}">Delete</button>` : `<button class="quiet${r.voted ? ' on' : ''}" data-c="helpful" data-v="${r.id}" aria-pressed="${!!r.voted}">Helpful${r.helpful ? ` (${r.helpful})` : ''}</button><button class="quiet" data-c="report" data-k="review" data-v="${r.id}">Report</button>`}</div>`;
}
const workForm = (w, fresh) => `<form data-form="work" class="wform">
  ${fresh ? `<div class="seg pick" role="radiogroup" aria-label="Kind">${[['story', 'Story or novel'], ['comic', 'Comic or manga']].map(([v, l]) => `<label><input type="radio" name="kind" value="${v}" ${w.kind === v ? 'checked' : ''}><span>${l}</span></label>`).join('')}</div>` : ''}
  <label class="fld">Title<input name="title" required maxlength="120" value="${esc(w.title)}"></label><label class="fld">Description<textarea name="blurb" rows="4" maxlength="1500">${esc(w.blurb || '')}</textarea></label>
  <div class="two"><label class="fld">Genre<select name="genre">${genres.map((g) => `<option ${g === w.genre ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select></label><label class="fld only-comic">Reading direction<select name="dir">${[['ltr', 'Left to right'], ['rtl', 'Right to left (manga)'], ['scroll', 'Scroll down (webtoon)']].map(([v, l]) => `<option value="${v}" ${w.dir === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
  <label class="fld">Tags, separated by commas<input name="tags" maxlength="200" value="${esc(w.tags || '')}"></label>
  <label class="tick"><input type="checkbox" name="critics" ${w.critics ? 'checked' : ''}><span>Open to critics</span></label><label class="fld">What do you want critics to look at? (optional)<input name="ask" maxlength="400" value="${esc(w.ask || '')}"></label>
  <label class="tick"><input type="checkbox" name="teen" ${w.teen ? 'checked' : ''}><span>For teens and up: violence or heavy themes</span></label>${fresh ? '' : `<label class="tick"><input type="checkbox" name="done" ${w.done ? 'checked' : ''}><span>This work is complete</span></label>`}
  <div class="d-btns"><button class="btn primary">${fresh ? 'Continue' : 'Save details'}</button></div></form>`;

/* ---------- comic reader: the same paper curl as the PDF reader ---------- */
function comic(d) {
  const st = $('comBody').querySelector('.cstage'), host = st.querySelector('.chost'), rtl = d.chapter.dir === 'rtl', P = d.pages, r = P[0].w / P[0].h; let pos = 0;
  const build = () => {
    if (book) book.destroy(); const spread = st.clientWidth > 720 && r < 1 && P.length > 1, order = P.map((p, i) => i); if (rtl) { if (spread && P.length % 2) order.push(-1); order.reverse(); }
    const els = order.map((i) => { const e = document.createElement('div'); e.className = 'page'; if (i >= 0) { const m = new Image(); m.alt = `Page ${i + 1}`; m.draggable = false; e.appendChild(m); m.onload = () => { e.classList.add('ready'); book?.refresh(); }; } else e.classList.add('ready'); return e; });
    const near = (k) => { for (let j = Math.max(0, k - 5); j <= Math.min(els.length - 1, k + 6); j++) { const m = els[j].firstChild; if (m && !m.src) m.src = img(P[order[j]].id); } };
    const aw = st.clientWidth - (st.clientWidth > 720 ? 40 : 12), ah = st.clientHeight - 34, per = spread ? 2 : 1; let w = aw, h = w / (r * per); if (h > ah) { h = ah; w = h * r * per; } host.style.width = Math.floor(w) + 'px'; host.style.height = Math.floor(h) + 'px';
    const flip = (k) => { near(k); const seen = [order[k], spread && k > 0 ? order[k + 1] : null].filter((x) => x != null && x >= 0); pos = Math.min(...(seen.length ? seen : [P.length - 1])); $('cpos').innerHTML = `${pos + 1}${Math.max(...seen, pos) > pos ? '–' + (Math.max(...seen) + 1) : ''} / ${P.length}${talkN(pos)}`; };
    const start = order.indexOf(pos); near(start);
    book = new CurlBook({ stage: st, host, pages: els, ratio: r, spread, start, onFlip: flip, source: (k) => { const m = els[k].firstChild; return m && m.complete && m.naturalWidth ? { key: order[k], src: m } : null; } }); flip(book.index);
  };
  const talkN = (p) => { const n = V.now.comments.filter((c) => c.at === p).length; return ` <small>${n ? many(n, 'comment') : 'Comment'}</small>`; };
  V.pos = () => pos; build(); let w0 = st.clientWidth; new ResizeObserver(() => { if (st.isConnected && Math.abs(st.clientWidth - w0) > 4) { w0 = st.clientWidth; build(); } }).observe(st);
  onKey = (e) => { if (e.target.closest?.('input,textarea,select') || !$('dialog').hidden) return; if (e.key === 'ArrowRight') book?.next(); else if (e.key === 'ArrowLeft') book?.prev(); }; addEventListener('keydown', onKey);
}
function thread(at, label) {
  const c = V.now.chapter, list = V.now.comments.filter((x) => x.at === at);
  const d = X.openDialog(`<h3>${label}</h3><div class="tl">${list.map(say).join('') || '<p class="dlg-note">No comments here yet.</p>'}</div><form class="say"><textarea name="body" rows="2" required maxlength="1000" placeholder="Add a comment" aria-label="Comment"></textarea><button class="btn primary">Post</button></form><div class="dlg-btns"><button class="btn" data-x>Close</button></div>`);
  d.onclick = (e) => { if (e.target.closest('[data-x]')) X.closeDialog(); else if (e.target.closest('a')) X.closeDialog(); else click(e); };
  d.querySelector('form').onsubmit = (e) => { e.preventDefault(); const body = new FormData(e.target).get('body'); post(c.id, body, at); };
}
async function post(id, body, at) {
  if (!me?.ready && !(await signIn('Sign in to comment.'))) return;
  await act(async () => { await api('POST', `chapters/${id}/comments`, { body, at }); X.closeDialog(); X.toast('Comment posted'); const y = $('viewCom').scrollTop, p = V.pos?.(); await talkAgain(); $('viewCom').scrollTop = y; });
}
async function talkAgain() { // refresh the comments without disturbing the page being read
  const d = await api('GET', 'chapters/' + V.now.chapter.id); V.now = d; if ($('talk')) $('talk').innerHTML = d.comments.filter((x) => x.at == null).map(say).join('') || '<p class="s-info">No comments on the whole chapter yet.</p>';
  $('comBody').querySelectorAll('.pin').forEach((b) => { const n = d.comments.filter((c) => c.at === Number(b.dataset.v)).length; b.textContent = n || '+'; b.classList.toggle('has', !!n); });
  if (book && $('cpos')) { const p = V.pos(), n = d.comments.filter((c) => c.at === p).length; $('cpos').querySelector('small').textContent = n ? many(n, 'comment') : 'Comment'; }
}

/* ---------- pictures and files ---------- */
const pick = (accept, multiple) => new Promise((ok) => { const i = document.createElement('input'); i.type = 'file'; i.accept = accept; i.multiple = !!multiple; i.onchange = () => ok([...i.files]); i.oncancel = () => ok([]); i.click(); });
const b64 = (b) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result.split(',')[1]); r.onerror = no; r.readAsDataURL(b); });
// shrink a canvas to a small WebP (or JPG where the browser can't make WebP)
async function squeeze(src, w, h, maxW, target = 230000) {
  let k = Math.min(1, maxW / w), q = 0.8;
  for (let t = 0; t < 7; t++) {
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k)); const x = c.getContext('2d', { alpha: false }); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, c.width, c.height);
    let b = await new Promise((r) => c.toBlob(r, 'image/webp', q)); if (b?.type !== 'image/webp') b = await new Promise((r) => c.toBlob(r, 'image/jpeg', q));
    const o = { w: c.width, h: c.height }; c.width = c.height = 0; if (!b) throw new Error('That picture can’t be read');
    if (b.size <= target || t === 6) return { ...o, data: await b64(b) }; if (q > 0.6) q -= 0.12; else k *= 0.85;
  }
}
async function pages(files, tall, each) { // every picture or PDF page becomes one comic page; long webtoon strips are cut into pieces
  for (const f of files) {
    if (/pdf$/i.test(f.type) || /\.pdf$/i.test(f.name)) {
      const pdf = await X.pdfjsLib.getDocument(X.pdfParams(new Uint8Array(await f.arrayBuffer()))).promise;
      try { if (pdf.numPages > 60) throw new Error(`That PDF has ${pdf.numPages} pages. A chapter can have 60, so split it into chapters.`);
        for (let i = 1; i <= pdf.numPages; i++) { const p = await pdf.getPage(i), v = p.getViewport({ scale: 1100 / p.getViewport({ scale: 1 }).width }), c = document.createElement('canvas'); c.width = Math.round(v.width); c.height = Math.round(v.height); await p.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: v }).promise; await each(await squeeze(c, c.width, c.height, 1100), i, pdf.numPages); c.width = c.height = 0; p.cleanup(); }
      } finally { pdf.loadingTask.destroy(); }
    } else {
      let m; try { m = await createImageBitmap(f); } catch { throw new Error(`${f.name} isn’t a picture I can read`); } const cut = tall ? Math.round(m.width * 2) : Infinity, n = m.height > cut * 1.3 ? Math.ceil(m.height / cut) : 1, h = Math.ceil(m.height / n);
      for (let j = 0; j < n; j++) { const sh = Math.min(h, m.height - j * h); let s = m; if (n > 1) { s = document.createElement('canvas'); s.width = m.width; s.height = sh; s.getContext('2d').drawImage(m, 0, -j * h); } await each(await squeeze(s, m.width, sh, tall ? 900 : 1100)); }
      m.close?.();
    }
  }
}
async function upload(files) {
  const c = V.now.chapter; if (!files.length) return; let n = 0, first = null;
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  await act(() => pages(files, c.dir === 'scroll', async (p, i, of) => { first ??= p; await api('POST', `chapters/${c.id}/pages`, p); n++; X.busy(`Uploading page ${n}…`, of ? i / of : null); }), 'Preparing pages…');
  if (first && !(await act(() => api('GET', 'works/' + c.work)))?.work.cover) await act(() => api('POST', `works/${c.work}/cover`, first));
  if (n) X.toast(`${many(n, 'page')} added`); show();
}
async function pdfText(f) {
  const pdf = await X.pdfjsLib.getDocument(X.pdfParams(new Uint8Array(await f.arrayBuffer()))).promise; let out = '';
  try { for (let i = 1; i <= Math.min(pdf.numPages, 120); i++) {
    const lines = [], t = await (await pdf.getPage(i)).getTextContent(); let cur = null;
    for (const s of t.items) { if (!s.str && !s.hasEOL) continue; const y = s.transform[5]; if (!cur || Math.abs(y - cur.y) > 3) { cur = { y, s: '', x2: 0, h: s.height || 10 }; lines.push(cur); } cur.s += s.str; cur.x2 = Math.max(cur.x2, s.transform[4] + s.width); }
    const L = lines.filter((l) => l.s.trim() && !/^\s*\d+\s*$/.test(l.s)), max = Math.max(0, ...L.map((l) => l.x2));
    L.forEach((l, k) => { const s = l.s.trim(), nx = L[k + 1], brk = nx ? l.y - nx.y > l.h * 1.9 || (l.x2 < max * 0.82 && /[.!?”"’…]$/.test(s)) : /[.!?”"’…]$/.test(s); out += /[a-z]-$/.test(s) && !brk ? s.slice(0, -1) : s + (brk ? '\n\n' : ' '); });
  } } finally { pdf.loadingTask.destroy(); }
  return out.replace(/ +/g, ' ').trim();
}

/* ---------- actions ---------- */
async function saveCh(quiet) {
  const f = $('comBody').querySelector('[data-form=chapter]'), c = V.now.chapter, b = Object.fromEntries(new FormData(f)), r = await api('PUT', 'chapters/' + c.id, b);
  if (ls.get('draft:' + c.id) === b.body || c.kind === 'comic') ls.set('draft:' + c.id, null); if (!quiet) X.toast(r.waiting ? 'Sent. Readers see the change once it’s approved.' : 'Saved'); return r;
}
const starPick = (name, label) => `<fieldset class="spick"><legend>${label}</legend>${[5, 4, 3, 2, 1].map((n) => `<input type="radio" id="${name}${n}" name="${name}" value="${n}"><label for="${name}${n}" title="${n} of 5">★<span class="vh">${n} of 5</span></label>`).join('')}</fieldset>`;
function form(html, ok, send) {
  const d = X.openDialog(`<form class="dform">${html}<p class="err" role="alert" hidden></p><div class="dlg-btns"><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">${ok}</button></div></form>`), f = d.querySelector('form'), b = f.querySelector('.primary');
  d.onclick = (e) => { if (e.target.closest('[data-x]')) X.closeDialog(); };
  f.onsubmit = async (e) => { e.preventDefault(); b.disabled = true; try { await send(new FormData(f)); X.closeDialog(); } catch (x) { const p = f.querySelector('.err'); p.textContent = x.message; p.hidden = false; b.disabled = false; } };
}
async function share({ title: t, text, url, files }) {
  try { if (navigator.share && (!files || navigator.canShare?.({ files }))) { await navigator.share(files ? { files, title: t } : { title: t, text, url }); return true; } } catch (e) { if (e.name === 'AbortError') return true; }
  if (files) return false; try { await navigator.clipboard.writeText([text, url].filter(Boolean).join('\n')); X.toast('Link copied'); } catch { X.openDialog(`<h3>Copy this link</h3><label class="fld">Link<input value="${esc(url)}" readonly></label><div class="dlg-btns"><button class="btn" data-x>Close</button></div>`).onclick = (e) => { if (e.target.closest('[data-x]')) X.closeDialog(); }; } return true;
}
const toggle = async (b, path, why) => { if (!(await need(why))) return null; return act(() => api('POST', path)); };
const C = {
  kind(b) { S.kind = b.dataset.v; show(); }, genre(b) { S.genre = b.dataset.v; const x = $('comBody').querySelector('.hscroll').scrollLeft; show().then(() => { const h = $('comBody').querySelector('.hscroll'); if (h) h.scrollLeft = x; }); }, critics() { S.critics = !S.critics; show(); }, more(b) { act(() => V.find(Number(b.dataset.v))); },
  tag(b) { Object.assign(S, { q: b.dataset.v, kind: '', genre: '', critics: false }); location.hash = '#/discover'; },
  async signin() { if (await signIn()) show(); },
  async signout() { await act(() => api('POST', 'auth/out')); me = null; waiting = 0; X.menu(); location.hash = '#/discover'; },
  async save(b) { const r = await toggle(b, `works/${b.dataset.v}/save`, 'Sign in to save works to your list.'); if (r) { b.classList.toggle('on', r.on); b.setAttribute('aria-pressed', r.on); X.toast(r.on ? 'Saved. Find it in My works.' : 'Removed from your list'); } },
  async like(b) { const r = await toggle(b, `chapters/${b.dataset.v}/like`, 'Sign in to like chapters.'); if (r) { b.classList.toggle('on', r.on); b.setAttribute('aria-pressed', r.on); const s = b.querySelector('span'), c = V.now.chapter; c.likes += r.on ? 1 : -1; s.textContent = num(c.likes); } },
  async follow(b) { const r = await toggle(b, `authors/${b.dataset.v}/follow`, 'Sign in to follow authors.'); if (r) show(); },
  async helpful(b) { const r = await toggle(b, `reviews/${b.dataset.v}/helpful`, 'Sign in to vote.'); if (r) keep(); },
  shareWork(b) { share({ title: b.dataset.t, text: `Read “${b.dataset.t}” on Flip PDF`, url: `${location.origin}/w/${b.dataset.v}` }); }, shareAuthor(b) { share({ title: b.dataset.t, text: `${b.dataset.t} on Flip PDF`, url: `${location.origin}/#/author/${b.dataset.v}` }); },
  fs(b) { const a = $('comBody').querySelector('.read'), n = Math.min(30, Math.max(16, (Number(ls.get('fs')) || 20) + Number(b.dataset.v))); ls.set('fs', n); a.style.setProperty('--fs', n + 'px'); },
  turnL() { book?.prev(); }, turnR() { book?.next(); }, pin(b) { thread(Number(b.dataset.v), 'On this paragraph'); }, pageTalk() { const p = V.pos(); thread(p, `Page ${p + 1}`); },
  async critique(b) {
    if (!(await need('Sign in to write a critique.'))) return; const parts = b.dataset.k === 'comic' ? ['Story', 'Art', 'Panels', 'Characters', 'Lettering'] : ['Story', 'Characters', 'Pacing', 'Writing', 'World'], ask = V.now?.work?.ask;
    form(`<h3>Write a critique</h3>${ask ? `<p class="dlg-note"><b>The author asks:</b> ${esc(ask)}</p>` : ''}${parts.map((p) => starPick(p, p)).join('')}<label class="fld">What works<textarea name="good" rows="4" required maxlength="3000"></textarea></label><label class="fld">What could be better<textarea name="better" rows="4" required maxlength="3000" placeholder="Point to a scene or a line, and say how you’d change it"></textarea></label><label class="fld">Anything else (optional)<textarea name="body" rows="2" maxlength="5000"></textarea></label><label class="tick"><input type="checkbox" name="spoiler"><span>Contains spoilers</span></label>`, 'Post critique', async (f) => { await api('POST', `works/${b.dataset.v}/reviews`, { kind: 'critique', good: f.get('good'), better: f.get('better'), body: f.get('body'), spoiler: !!f.get('spoiler'), scores: Object.fromEntries(parts.map((p) => [p, f.get(p)])) }); X.toast('Critique posted'); keep(); });
  },
  async review(b) { if (!(await need('Sign in to write a review.'))) return; form(`<h3>Write a review</h3>${starPick('rating', 'Your rating')}<label class="fld">Review (optional)<textarea name="body" rows="4" maxlength="5000"></textarea></label><label class="tick"><input type="checkbox" name="spoiler"><span>Contains spoilers</span></label>`, 'Post review', async (f) => { await api('POST', `works/${b.dataset.v}/reviews`, { kind: 'review', rating: f.get('rating'), body: f.get('body'), spoiler: !!f.get('spoiler') }); X.toast('Review posted'); keep(); }); },
  async report(b) { const k = b.dataset.k, id = b.dataset.v; X.closeDialog(); if (!(await need('Sign in to report something.'))) return; form('<h3>Report this</h3><label class="fld">What’s wrong?<textarea name="reason" rows="3" required maxlength="500" placeholder="For example: copied from another author"></textarea></label>', 'Send report', async (f) => { await api('POST', 'report', { kind: k, id, reason: f.get('reason') }); X.toast('Thanks. The site owner will look at it.'); }); },
  async delRev(b) { if (await X.confirmBox({ title: 'Delete your review?', msg: 'This can’t be undone.', ok: 'Delete', danger: true })) { await act(() => api('DELETE', 'reviews/' + b.dataset.v)); keep(); } },
  async delSay(b) { const id = b.dataset.v; X.closeDialog(); if (await X.confirmBox({ title: 'Delete this comment?', msg: 'This can’t be undone.', ok: 'Delete', danger: true })) await act(async () => { await api('DELETE', 'comments/' + id); await talkAgain(); }); },
  async profile() {
    form(`<h3>Edit profile</h3><label class="fld">Pen name<input name="name" required maxlength="40" value="${esc(me.name)}"></label><label class="fld">Username<input name="handle" required maxlength="24" value="${esc(me.handle)}"></label><label class="fld">About you<textarea name="bio" rows="4" maxlength="600">${esc(me.bio)}</textarea></label><label class="fld">Picture (optional)<input type="file" name="pic" accept="image/*"></label>`, 'Save', async (f) => {
      let avatar; const p = f.get('pic'); if (p?.size) { const m = await createImageBitmap(p), s = Math.min(m.width, m.height), c = document.createElement('canvas'); c.width = c.height = 320; c.getContext('2d').drawImage(m, (m.width - s) / 2, (m.height - s) / 2, s, s, 0, 0, 320, 320); avatar = await squeeze(c, 320, 320, 320, 60000); }
      const h = f.get('handle').trim().toLowerCase(); await api('PUT', 'me', { name: f.get('name'), handle: h, bio: f.get('bio'), avatar }); await loadMe(); if (location.hash === '#/author/' + h) show(); else location.hash = '#/author/' + h; });
  },
  async passwd() {
    form('<h3>Change password</h3><label class="fld">Current password<input name="old" type="password" required autocomplete="current-password"></label><label class="fld">New password<input name="pass" type="password" required minlength="8" maxlength="200" autocomplete="new-password"></label>', 'Change', async (f) => { await api('POST', 'auth/password', { old: await stretch(me.email, f.get('old')), pass: await stretch(me.email, f.get('pass')) }); X.toast('Password changed. Other devices are signed out.'); });
  },
  async resetPw(b) { const p = V.now.people[b.dataset.v]; if (!(await X.confirmBox({ title: `Reset ${p.name}’s password?`, msg: 'You get a one-time code to give them. Make sure you’re really talking to this person, because the code opens their account.', ok: 'Make a code' }))) return;
    const r = await act(() => api('POST', 'admin/person', { id: p.id, do: 'reset' })); if (r) X.openDialog(`<h3>Reset code for ${esc(p.name)}</h3><p class="code-out">${esc(r.code)}</p><p class="dlg-note">They choose Sign in, then “I have a reset code”. It works once, for 2 days.</p><div class="dlg-btns"><button class="btn" data-x>Done</button></div>`).onclick = (e) => { if (e.target.closest('[data-x]')) X.closeDialog(); }; },
  async banUser(b) { const p = V.now.people[b.dataset.v]; if (await X.confirmBox({ title: `Remove ${p.name}?`, msg: 'Their works, reviews and comments are deleted for good, and this email can’t join again.', ok: 'Remove account', danger: true })) { await act(() => api('POST', 'admin/person', { id: p.id, do: 'ban' })); show(); } },
  async forget(b) { await act(() => api('POST', 'admin/person', { id: V.now.people[b.dataset.v].id, do: 'forget' })); show(); },
  async delMe() { if (await X.confirmBox({ title: 'Delete your account?', msg: 'Your profile, works, reviews and comments are removed for good. Books in your own library stay on this device.', ok: 'Delete everything', danger: true })) await act(async () => { await api('DELETE', 'me'); me = null; X.menu(); X.toast('Your account is gone'); location.hash = '#/discover'; }); },
  async addCh(b) { const r = await act(() => api('POST', `works/${b.dataset.v}/chapters`, {})); if (r) location.hash = '#/write/' + r.id; },
  async setCover(b) { const [f] = await pick('image/*'); if (!f) return; const r = await act(async () => { const m = await createImageBitmap(f); return api('POST', `works/${b.dataset.v}/cover`, await squeeze(m, m.width, m.height, 640, 120000)); }, 'Saving cover…'); if (r) { X.toast(r.waiting ? 'Sent. The new cover shows once it’s approved.' : 'Cover saved'); keep(); } },
  async delWork(b) { if (await X.confirmBox({ title: 'Delete this work?', msg: 'All its chapters, reviews and comments go too. This can’t be undone.', ok: 'Delete work', danger: true })) await act(async () => { await api('DELETE', 'works/' + b.dataset.v); location.hash = '#/studio'; }); },
  async delCh(b) { const w = V.now.chapter.work; if (await X.confirmBox({ title: 'Delete this chapter?', msg: 'Its comments go too. This can’t be undone.', ok: 'Delete chapter', danger: true })) await act(async () => { await api('DELETE', 'chapters/' + b.dataset.v); ls.set('draft:' + b.dataset.v, null); location.hash = '#/edit/' + w; }); },
  async addPages() { const f = await pick('image/*,application/pdf', true); if (!f.length) return; await act(() => saveCh(true)); upload(f); },
  async clearPages() { if (await X.confirmBox({ title: 'Remove all pages?', msg: 'You can upload them again.', ok: 'Remove', danger: true })) { await act(() => api('DELETE', `chapters/${V.now.chapter.id}/pages`)); show(); } },
  async importText() { const [f] = await pick('.pdf,.txt,.md,application/pdf,text/plain'); if (f) putText(f); },
  async withdraw() { await act(() => api('POST', `chapters/${V.now.chapter.id}/withdraw`)); show(); },
  async submit() {
    const id = V.now.chapter.id; if (!(await act(() => saveCh(true)))) return;
    form('<h3>Send this for approval?</h3><p class="dlg-note">The site owner reads it first, then it goes public. You can’t edit it while it’s waiting, but you can take it back.</p><label class="tick"><input type="checkbox" name="r" required><span>I made this, or I have the right to publish it, and it follows the <a class="lnk" href="#/rules" target="_blank">rules</a></span></label>', 'Send for approval', async () => { await api('POST', `chapters/${id}/submit`, { rights: true }); X.toast('Sent. You’ll see the result in My works.'); location.hash = '#/edit/' + V.now.chapter.work; });
  },
  async okCh() { const c = V.now.chapter; if (await act(() => api('POST', 'admin/decide', { id: c.id, ok: true, seen: c.rev }))) { X.toast('Published'); location.hash = '#/queue'; } else show(); },
  noCh() { const c = V.now.chapter; form('<h3>Send it back</h3><label class="fld">What should the author change?<textarea name="note" rows="4" required maxlength="1000"></textarea></label>', 'Send back', async (f) => { await api('POST', 'admin/decide', { id: c.id, ok: false, note: f.get('note') }); location.hash = '#/queue'; }); },
  async okWork(b) { const w = V.now.works[b.dataset.v]; await act(() => api('POST', 'admin/decide', { kind: 'work', id: w.id, ok: true, seen: JSON.stringify(w.next) })); show(); },
  noWork(b) { const w = V.now.works[b.dataset.v]; form('<h3>Send it back</h3><label class="fld">Why?<textarea name="note" rows="3" required maxlength="1000"></textarea></label>', 'Send back', async (f) => { await api('POST', 'admin/decide', { kind: 'work', id: w.id, ok: false, seen: JSON.stringify(w.next), note: f.get('note') }); show(); }); },
  takedown(b) { const k = b.dataset.k, id = b.dataset.v; form(`<h3>Remove this ${k}?</h3>${k === 'work' ? '<label class="fld">Reason, shown to the author<textarea name="note" rows="3" required maxlength="1000"></textarea></label><label class="tick"><input type="checkbox" name="ban"><span>Also close this author’s account and delete everything they posted</span></label>' : '<p class="dlg-note">It’s deleted for everyone.</p>'}`, 'Remove', async (f) => { await api('POST', 'admin/remove', { kind: k, id, note: f.get('note'), ban: !!f.get('ban') }); X.toast('Removed'); if (location.hash === '#/queue') show(); else location.hash = '#/queue'; }); },
  async dismiss(b) { await act(() => api('POST', 'admin/dismiss', { id: b.dataset.v })); show(); },
};
async function putText(f) {
  const ta = $('comBody').querySelector('.paper'); if (!ta) return; const t = await act(() => (/pdf$/i.test(f.type) || /\.pdf$/i.test(f.name) ? pdfText(f) : f.text()), 'Reading the text…'); if (t == null) return;
  if (!t.trim()) { X.toast('No text found. It may be a scan, so publish it as a comic instead.', 6000); return; }
  if (t.length + ta.value.length > 120000) X.toast('That’s longer than one chapter can hold, so I kept the first part.', 6000);
  ta.value = ((ta.value.trim() ? ta.value.trimEnd() + '\n\n' : '') + t.trim()).slice(0, 120000); ta.dispatchEvent(new Event('input')); ta.focus();
}
const F = {
  search(f) { S.q = f.get('q').trim(); $('found').innerHTML = '<div class="spinner mid"></div>'; act(() => V.find(0)); },
  say(f, el) { post(V.now.chapter.id, f.get('body'), null).then(() => el.isConnected && el.reset()); },
  people(f) { V.pq = f.get('q').trim(); show(); },
  unlock(f) { act(async () => { await api('POST', 'auth/admin', { key: f.get('key') }); await loadMe(); X.toast('Admin tools are on'); location.hash = '#/queue'; }); },
  chapter() { act(async () => { await saveCh(); keep(); }); },
  async work(f) {
    const b = { ...Object.fromEntries(f), critics: !!f.get('critics'), teen: !!f.get('teen'), done: !!f.get('done') };
    if (V.route.name !== 'new') { const r = await act(() => api('PUT', 'works/' + V.route.key, b)); if (r) { X.toast(r.waiting ? 'Sent. Readers see the change once it’s approved.' : 'Saved'); keep(); } return; }
    const w = await act(async () => { const x = await api('POST', 'works', b); return { ...x, ch: (await api('POST', `works/${x.id}/chapters`, {})).id }; }, 'Setting it up…'); if (!w) return;
    const from = V.from; V.from = null; V.then = from?.file ? async () => { if (b.kind === 'comic') await upload([from.file]); else await putText(from.file); } : null; location.hash = '#/write/' + w.ch;
  },
};
function click(e) { const b = e.target.closest('[data-c]'); if (b && C[b.dataset.c]) { e.preventDefault(); C[b.dataset.c](b); } }
async function keep() { const y = $('viewCom').scrollTop; await show(); $('viewCom').scrollTop = y; }
async function show(r = V.route) {
  V.route = r; const t = ++turn; tidy(); V.pos = null; if (TITLES[r.name]) title(TITLES[r.name]);
  document.body.classList.toggle('com-deep', !['discover', 'studio', 'queue', 'people'].includes(r.name));
  if (!$('comBody').children.length || V.last !== r.name + r.key) { paint('<div class="spinner mid"></div>'); $('viewCom').scrollTop = 0; } V.last = r.name + r.key;
  try { if (state !== 'on') await loadMe(); if (state === 'setup' && r.name !== 'rules') throw Object.assign(new Error(), { setup: 1 }); if (t !== turn) return; await V[r.name](r.key); if (V.then && r.name === 'write') { const f = V.then; V.then = null; await f(); } }
  catch (e) { if (t !== turn) return; paint(e.setup ? empty('Publishing opens soon', 'Your library works as normal. Stories, comics and reviews appear here once the site owner switches them on.') : empty(e.code === 404 ? 'That page isn’t here' : 'Couldn’t load this', esc(e.message), e.code === 404 ? '<a class="btn" href="#/discover">Go to Discover</a>' : '<button class="btn" data-c="retry">Try again</button>')); }
}
C.retry = () => show();

export const PAGES = ['people', 'admin', 'discover', 'work', 'ch', 'author', 'studio', 'new', 'edit', 'write', 'queue', 'check', 'rules'];
export function initCommunity(tools) {
  X = tools; ({ $, esc } = tools); const el = $('viewCom');
  el.addEventListener('click', click);
  el.addEventListener('submit', (e) => { const k = e.target.dataset.form; if (k) { e.preventDefault(); F[k](new FormData(e.target), e.target); } });
  el.addEventListener('change', (e) => { if (e.target.dataset.ch === 'sort') { S.sort = e.target.value; act(() => V.find(0)); } });
  let w = innerWidth; addEventListener('resize', () => { if (Math.abs(innerWidth - w) > 60 && document.body.classList.contains('view-com') && ['discover', 'studio', 'author'].includes(V.route?.name) && $('dialog').hidden) { w = innerWidth; keep(); } });
  loadMe();
  return { show, leave() { turn++; tidy(); paint(''); V.last = ''; }, share, get me() { return me; }, get waiting() { return waiting; }, get state() { return state; }, face, signIn, publishFrom(x) { V.from = x; location.hash = '#/new'; } };
}
