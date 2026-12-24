// Flip PDF publishing server (Cloudflare Pages Functions + D1). Every /api/* request lands here.
// Needs: D1 binding "DB" and a secret ADMIN_KEY (16+ characters) that unlocks the site owner's tools. See README.
const MB = 1048576;
const LIMIT = { image: 420000, authorBytes: 40 * MB, totalBytes: 430 * MB, pages: 60, text: 120000, works: 30, chapters: 200 };
const GENRES = ['Fantasy', 'Romance', 'Action', 'Adventure', 'Mystery', 'Thriller', 'Horror', 'Sci-fi', 'Drama', 'Comedy', 'Slice of life', 'Historical', 'Poetry', 'Non-fiction', 'Other'];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,handle TEXT UNIQUE,name TEXT,bio TEXT DEFAULT '',avatar TEXT,agreed INTEGER DEFAULT 0,banned INTEGER DEFAULT 0,created INTEGER)
CREATE TABLE IF NOT EXISTS logins(uid TEXT PRIMARY KEY,salt TEXT NOT NULL,hash TEXT NOT NULL,adm TEXT,reset TEXT,rexp INTEGER,tries INTEGER DEFAULT 0)
CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,uid TEXT NOT NULL,exp INTEGER)
CREATE TABLE IF NOT EXISTS hits(k TEXT,t INTEGER)
CREATE TABLE IF NOT EXISTS works(id TEXT PRIMARY KEY,uid TEXT NOT NULL,kind TEXT,title TEXT,blurb TEXT DEFAULT '',genre TEXT,tags TEXT DEFAULT '',teen INTEGER DEFAULT 0,dir TEXT DEFAULT 'ltr',status TEXT DEFAULT 'draft',done INTEGER DEFAULT 0,critics INTEGER DEFAULT 1,ask TEXT DEFAULT '',cover TEXT,next TEXT,note TEXT,reads INTEGER DEFAULT 0,created INTEGER,updated INTEGER,published INTEGER)
CREATE TABLE IF NOT EXISTS chapters(id TEXT PRIMARY KEY,work TEXT NOT NULL,uid TEXT NOT NULL,n INTEGER,title TEXT,body TEXT DEFAULT '',next TEXT,status TEXT DEFAULT 'draft',note TEXT,reads INTEGER DEFAULT 0,created INTEGER,published INTEGER)
CREATE TABLE IF NOT EXISTS images(id TEXT PRIMARY KEY,uid TEXT NOT NULL,work TEXT,chapter TEXT,n INTEGER DEFAULT 0,mime TEXT,w INTEGER,h INTEGER,bytes INTEGER,pub INTEGER DEFAULT 0,data TEXT)
CREATE TABLE IF NOT EXISTS reviews(id TEXT PRIMARY KEY,work TEXT NOT NULL,uid TEXT NOT NULL,kind TEXT,rating INTEGER,scores TEXT,good TEXT DEFAULT '',better TEXT DEFAULT '',body TEXT DEFAULT '',spoiler INTEGER DEFAULT 0,created INTEGER,UNIQUE(work,uid,kind))
CREATE TABLE IF NOT EXISTS comments(id TEXT PRIMARY KEY,work TEXT NOT NULL,chapter TEXT NOT NULL,uid TEXT NOT NULL,at INTEGER,body TEXT,created INTEGER)
CREATE TABLE IF NOT EXISTS marks(kind TEXT,uid TEXT,target TEXT,created INTEGER,PRIMARY KEY(kind,uid,target))
CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY,uid TEXT,kind TEXT,target TEXT,reason TEXT,created INTEGER,UNIQUE(uid,kind,target))
CREATE INDEX IF NOT EXISTS i_works ON works(status,published)
CREATE INDEX IF NOT EXISTS i_worku ON works(uid)
CREATE INDEX IF NOT EXISTS i_chap ON chapters(work,n)
CREATE INDEX IF NOT EXISTS i_chaps ON chapters(status)
CREATE INDEX IF NOT EXISTS i_img ON images(chapter,n)
CREATE INDEX IF NOT EXISTS i_imgu ON images(uid)
CREATE INDEX IF NOT EXISTS i_com ON comments(chapter)
CREATE INDEX IF NOT EXISTS i_comw ON comments(work)
CREATE INDEX IF NOT EXISTS i_mark ON marks(kind,target)
CREATE INDEX IF NOT EXISTS i_hit ON hits(k,t)`.trim().split('\n');

class Oops extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const no = (code, msg) => { throw new Oops(code, msg); };
const now = () => Date.now();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const rid = (n = 12) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const str = (v, max, label, need) => {
  const s = String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (need && !s) no(400, `${label} is missing`);
  if (s.length > max) no(400, `${label} is too long (${max.toLocaleString('en')} characters at most)`);
  return s;
};
const int = (v, a, b, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(Math.max(n, a), b) : d; };
const json = (o, code = 200, h = {}) => new Response(JSON.stringify(o), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...h } });

let ready = false;
async function setup(db) {
  if (ready) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  ready = true;
}

export async function onRequest(ctx) {
  const { request, env } = ctx;
  if (!env.DB) return json({ error: 'Publishing isn’t switched on yet.', setup: true }, 503);
  try {
    await setup(env.DB);
    const url = new URL(request.url), m = request.method;
    if (m !== 'GET') {
      const o = request.headers.get('origin');
      if ((o && o !== url.origin) || request.headers.get('x-flip') !== '1') no(403, 'Request blocked');
    }
    const c = new Api(ctx, url); await c.who();
    return await c.go(m, url.pathname.replace(/^\/api\/?/, '').split('/').map(decodeURIComponent));
  } catch (e) {
    if (e instanceof Oops) return json({ error: e.message }, e.code);
    console.error(e); return json({ error: 'Something went wrong. Try again.' }, 500);
  }
}

class Api {
  constructor(ctx, url) { this.ctx = ctx; this.req = ctx.request; this.env = ctx.env; this.db = ctx.env.DB; this.url = url; this.me = null; }
  q(sql, ...a) { return this.db.prepare(sql).bind(...a); }
  async one(sql, ...a) { return this.q(sql, ...a).first(); }
  async all(sql, ...a) { return (await this.q(sql, ...a).all()).results; }
  async run(sql, ...a) { return this.q(sql, ...a).run(); }
  async body() {
    if (Number(this.req.headers.get('content-length') || 0) > 900000) no(413, 'That is too big');
    try { const b = await this.req.json(); return b && typeof b === 'object' ? b : {}; } catch { no(400, 'Bad request'); }
  }
  async who() {
    const t = (this.req.headers.get('cookie') || '').match(/(?:^|;\s*)flip_s=([0-9a-f]{64})/); if (!t) return;
    this.tok = await sha(t[1]);
    const u = await this.one('SELECT u.*,l.adm FROM sessions s JOIN users u ON u.id=s.uid JOIN logins l ON l.uid=u.id WHERE s.hash=? AND s.exp>?', this.tok, now());
    if (u && !u.banned) { this.me = u; u.admin = !!u.adm && u.adm === await this.keyHash(); delete u.adm; }
  }
  // admin rights are tied to the current key, so changing ADMIN_KEY removes them from everyone at once
  async keyHash() { const k = String(this.env.ADMIN_KEY || '').trim(); return k.length >= 16 ? sha('admin' + k) : null; }
  need() { if (!this.me) no(401, 'Sign in first'); if (!this.me.handle || !this.me.agreed) no(403, 'Finish your profile first'); return this.me; }
  admin() { if (!this.me?.admin) no(404, 'Not found'); }
  async limit(k, max, ms, msg = 'Too many tries. Wait a while, then try again.') {
    const n = await this.one('SELECT COUNT(*) c FROM hits WHERE k=? AND t>?', k, now() - ms); if (n.c >= max) no(429, msg);
    await this.run('INSERT INTO hits VALUES(?,?)', k, now());
    if (Math.random() < 0.03) this.ctx.waitUntil(this.db.batch([this.q('DELETE FROM hits WHERE t<?', now() - 864e5), this.q('DELETE FROM sessions WHERE exp<?', now())]));
  }
  cookie(v, age) { return `flip_s=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${this.url.protocol === 'https:' ? '; Secure' : ''}`; }

  async go(m, p) {
    const [a, id, sub] = p, k = `${m} ${a}${id ? '/:id' : ''}${sub ? '/' + sub : ''}`;
    if (p.length > 3) no(404, 'Not found');
    if (a === 'auth' && m === 'POST') { const f = { register: 'register', login: 'login', reset: 'reset', password: 'password', admin: 'unlock', out: 'out' }; if (Object.hasOwn(f, id) && !sub) return this[f[id]](); no(404, 'Not found'); }
    if (a === 'admin') { this.admin(); if (m === 'GET' && id === 'queue') return this.queue(); if (m === 'GET' && id === 'people') return this.people(); if (m === 'POST' && id === 'person') return this.person(); if (m === 'POST' && id === 'decide') return this.decide(); if (m === 'POST' && id === 'remove') return this.takeDown(); if (m === 'POST' && id === 'dismiss') { await this.run('DELETE FROM reports WHERE id=?', String((await this.body()).id)); return json({ ok: 1 }); } }
    const map = {
      'GET me': 'getMe', 'PUT me': 'putMe', 'DELETE me': 'delMe', 'GET mine': 'mine',
      'GET works': 'list', 'POST works': 'addWork', 'GET works/:id': 'getWork', 'PUT works/:id': 'putWork', 'DELETE works/:id': 'delWork',
      'POST works/:id/cover': 'cover', 'POST works/:id/chapters': 'addChapter', 'POST works/:id/reviews': 'review', 'POST works/:id/save': 'save',
      'GET chapters/:id': 'getChapter', 'PUT chapters/:id': 'putChapter', 'DELETE chapters/:id': 'delChapter', 'POST chapters/:id/pages': 'addPage', 'DELETE chapters/:id/pages': 'clearPages',
      'POST chapters/:id/submit': 'submit', 'POST chapters/:id/withdraw': 'withdraw', 'POST chapters/:id/like': 'like', 'POST chapters/:id/read': 'read', 'POST chapters/:id/comments': 'comment',
      'DELETE comments/:id': 'delComment', 'DELETE reviews/:id': 'delReview', 'POST reviews/:id/helpful': 'helpful',
      'GET authors/:id': 'author', 'POST authors/:id/follow': 'follow', 'POST report': 'report', 'GET img/:id': 'img',
    };
    if (!Object.hasOwn(map, k)) no(404, 'Not found');
    return this[map[k]](id);
  }

  /* ---------- accounts: email and password. Emails are NOT verified, so they never prove who someone is ---------- */
  // the browser stretches the password (PBKDF2, 600,000 rounds) and sends only the result, which is salted and hashed again here
  pass(v) { const s = String(v || ''); if (!/^[0-9a-f]{64}$/.test(s)) no(400, 'Choose a password of at least 8 characters'); return s; }
  mailIn(v) { const e = str(v, 200, 'Email', true).toLowerCase(); if (!/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(e)) no(400, 'That email address doesn’t look right'); return e; }
  async ip() { return (await sha('ip' + (this.req.headers.get('cf-connecting-ip') || 'local'))).slice(0, 24); }
  async session(uid) { const tok = rid(32); await this.run('INSERT INTO sessions VALUES(?,?,?)', await sha(tok), uid, now() + 90 * 864e5); return json({ ok: 1 }, 200, { 'set-cookie': this.cookie(tok, 90 * 86400) }); }
  names(b) {
    const name = str(b.name, 40, 'Pen name', true), handle = str(b.handle, 24, 'Username', true).toLowerCase().replace(/^@/, '');
    if (!/^[a-z0-9_]{3,24}$/.test(handle) || /^(admin|flip_?pdf|support|moderator|official)$/.test(handle)) no(400, 'Pick a username of 3–24 letters, numbers or _');
    return { name, handle };
  }
  async register() {
    const b = await this.body(), { name, handle } = this.names(b), email = this.mailIn(b.email), p = this.pass(b.pass);
    if (b.agree !== true) no(400, 'Please confirm your age and accept the rules');
    await this.limit('reg' + await this.ip(), 20, 864e5, 'Too many new accounts from this connection today.');
    const t = await this.one('SELECT email,handle FROM users WHERE email=? OR handle=?', email, handle);
    if (t) no(409, t.email === email ? 'That email already has an account. Sign in instead.' : 'That username is taken');
    const id = rid(), salt = rid(16);
    try { await this.db.batch([this.q('INSERT INTO users(id,email,handle,name,agreed,created) VALUES(?,?,?,?,1,?)', id, email, handle, name, now()), this.q('INSERT INTO logins(uid,salt,hash) VALUES(?,?,?)', id, salt, await sha(salt + p))]); }
    catch { no(409, 'That email or username is taken'); }
    return this.session(id);
  }
  async login() {
    const b = await this.body(), email = this.mailIn(b.email), p = this.pass(b.pass), ip = await this.ip();
    await this.limit('li' + ip + email, 10, 36e5); await this.limit('le' + email, 60, 36e5); await this.limit('lp' + ip, 100, 36e5);
    const u = await this.one('SELECT u.id,u.banned,l.salt,l.hash FROM users u LEFT JOIN logins l ON l.uid=u.id WHERE u.email=?', email);
    if (u?.banned) no(403, 'This account has been closed');
    if (!u?.salt || (await sha(u.salt + p)) !== u.hash) no(400, 'Wrong email or password');
    return this.session(u.id);
  }
  async setPass(uid, p) { const salt = rid(16); await this.db.batch([this.q('UPDATE logins SET salt=?,hash=?,reset=NULL,rexp=NULL WHERE uid=?', salt, await sha(salt + p), uid), this.q('DELETE FROM sessions WHERE uid=?', uid)]); return this.session(uid); }
  async password() {
    const u = this.need(), b = await this.body(), p = this.pass(b.pass); await this.limit('pw' + u.id, 10, 36e5);
    const l = await this.one('SELECT salt,hash FROM logins WHERE uid=?', u.id); if ((await sha(l.salt + this.pass(b.old))) !== l.hash) no(400, 'Your current password is wrong');
    return this.setPass(u.id, p);
  }
  async reset() { // with a one-time code the site owner hands out
    const b = await this.body(), email = this.mailIn(b.email), p = this.pass(b.pass), code = str(b.code, 20, 'Reset code', true).toUpperCase().replace(/[^0-9A-F]/g, '');
    await this.limit('rs' + await this.ip(), 20, 36e5);
    const l = await this.one('UPDATE logins SET tries=tries+1 WHERE uid=(SELECT id FROM users WHERE email=? AND banned=0) AND reset IS NOT NULL AND rexp>? AND tries<10 RETURNING uid,reset', email, now());
    if (!l || (await sha(l.uid + code)) !== l.reset) no(400, 'That code is wrong or has expired');
    return this.setPass(l.uid, p);
  }
  async unlock() {
    const u = this.need(), k = str((await this.body()).key, 200, 'Admin key', true), real = await this.keyHash(); if (!real) no(503, 'ADMIN_KEY isn’t set, or is shorter than 16 characters');
    await this.limit('ak' + await this.ip(), 8, 36e5); if ((await sha('admin' + k)) !== real) no(403, 'That key is wrong');
    await this.run('UPDATE logins SET adm=? WHERE uid=?', real, u.id); return json({ ok: 1 });
  }
  async out() { if (this.tok) await this.run('DELETE FROM sessions WHERE hash=?', this.tok); return json({ ok: 1 }, 200, { 'set-cookie': this.cookie('', 0) }); }

  /* ---------- me ---------- */
  async getMe() {
    const u = this.me; if (!u) return json({ me: null, genres: GENRES });
    const q = u.admin ? await this.one("SELECT (SELECT COUNT(*) FROM chapters WHERE status='pending' OR next IS NOT NULL)+(SELECT COUNT(*) FROM works WHERE next IS NOT NULL)+(SELECT COUNT(*) FROM reports) c") : null;
    return json({ me: { id: u.id, email: u.email, handle: u.handle, name: u.name, bio: u.bio, avatar: u.avatar, admin: u.admin, ready: !!(u.handle && u.agreed) }, waiting: q?.c || 0, genres: GENRES });
  }
  async putMe() {
    if (!this.me) no(401, 'Sign in first');
    const b = await this.body(), { name, handle } = this.names(b), bio = str(b.bio, 600, 'Bio');
    const t = await this.one('SELECT id FROM users WHERE handle=? AND id<>?', handle, this.me.id); if (t) no(409, 'That username is taken');
    let av = this.me.avatar;
    if (b.avatar) { const old = av; av = await this.store(b.avatar, { pub: 1 }); if (old) await this.run('DELETE FROM images WHERE id=? AND uid=?', old, this.me.id); }
    await this.run('UPDATE users SET name=?,bio=?,handle=?,avatar=?,agreed=1 WHERE id=?', name, bio, handle, av, this.me.id);
    return json({ ok: 1 });
  }
  async delMe() {
    if (!this.me) no(401, 'Sign in first'); const u = this.me.id;
    await this.wipe(u); await this.run('DELETE FROM users WHERE id=?', u);
    return json({ ok: 1 }, 200, { 'set-cookie': this.cookie('', 0) });
  }
  async wipe(u) {
    const mine = 'IN (SELECT id FROM works WHERE uid=?1)', s = (q) => this.q(q, u);
    await this.db.batch([s(`DELETE FROM marks WHERE uid=?1 OR target=?1 OR target ${mine} OR target IN (SELECT id FROM chapters WHERE uid=?1) OR target IN (SELECT id FROM reviews WHERE uid=?1 OR work ${mine})`), s(`DELETE FROM reviews WHERE uid=?1 OR work ${mine}`), s(`DELETE FROM comments WHERE uid=?1 OR work ${mine}`),
      s('DELETE FROM reports WHERE uid=?1'), s('DELETE FROM images WHERE uid=?1'), s('DELETE FROM chapters WHERE uid=?1'), s('DELETE FROM works WHERE uid=?1'), s('DELETE FROM sessions WHERE uid=?1'), s('DELETE FROM logins WHERE uid=?1')]);
  }

  /* ---------- pictures ---------- */
  async store(d, { work = null, chapter = null, n = 0, pub = 0 } = {}) {
    const data = String(d?.data || ''), w = int(d?.w, 1, 6000, 1), h = int(d?.h, 1, 20000, 1);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) no(400, 'That picture can’t be read');
    const mime = data.startsWith('/9j/') ? 'image/jpeg' : data.startsWith('iVBORw0KGgo') ? 'image/png' : /^UklGR.{6}(XRUJQ|V0VCU)/.test(data) ? 'image/webp' : no(400, 'Use a JPG, PNG or WebP picture');
    if (data.length * 0.75 > LIMIT.image) no(413, 'That picture is too big');
    const s = await this.one('SELECT COALESCE(SUM(bytes),0) t, COALESCE(SUM(CASE WHEN uid=? THEN bytes END),0) m FROM images', this.me.id);
    if (s.m + data.length > LIMIT.authorBytes) no(413, 'You’ve used all your picture space (40 MB). Delete an old comic chapter to make room.');
    if (s.t + data.length > LIMIT.totalBytes) no(507, 'Flip PDF’s storage is full right now. Please tell the site owner.');
    const id = rid(16); await this.run('INSERT INTO images VALUES(?,?,?,?,?,?,?,?,?,?,?)', id, this.me.id, work, chapter, n, mime, w, h, data.length, pub, data);
    return id;
  }
  async img(id) {
    const i = await this.one('SELECT uid,mime,pub,data FROM images WHERE id=?', id);
    if (!i || !(i.pub || (this.me && (this.me.id === i.uid || this.me.admin)))) no(404, 'Not found');
    const s = atob(i.data), u = new Uint8Array(s.length); for (let k = 0; k < s.length; k++) u[k] = s.charCodeAt(k);
    return new Response(u, { headers: { 'content-type': i.mime, 'cache-control': i.pub ? 'public, max-age=604800' : 'private, no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" } });
  }

  /* ---------- finding things to read ---------- */
  get card() {
    return `w.id,w.kind,w.title,w.blurb,w.genre,w.tags,w.teen,w.dir,w.done,w.critics,w.cover,w.reads,w.published,u.name author,u.handle,
      (SELECT COUNT(*) FROM chapters c WHERE c.work=w.id AND c.status='live') chapters,(SELECT ROUND(AVG(rating),1) FROM reviews r WHERE r.work=w.id AND rating>0) rating,(SELECT COUNT(*) FROM reviews r WHERE r.work=w.id) reviews`;
  }
  async list() {
    const g = this.url.searchParams, w = ["w.status='live'"], a = [];
    if (['story', 'comic'].includes(g.get('kind'))) { w.push('w.kind=?'); a.push(g.get('kind')); }
    if (GENRES.includes(g.get('genre'))) { w.push('w.genre=?'); a.push(g.get('genre')); }
    if (g.get('critics') === '1') w.push('w.critics=1');
    const s = str(g.get('q'), 60, 'Search'); if (s) { const l = '%' + s.replace(/[\\%_]/g, '\\$&') + '%'; w.push("(w.title LIKE ? ESCAPE '\\' OR w.tags LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')"); a.push(l, l, l); }
    const by = { top: 'rating IS NULL, rating DESC, reviews DESC', read: 'w.reads DESC' }[g.get('sort')] || 'w.updated DESC', off = int(g.get('from'), 0, 5000, 0);
    const r = await this.all(`SELECT ${this.card} FROM works w JOIN users u ON u.id=w.uid WHERE ${w.join(' AND ')} ORDER BY ${by} LIMIT 25 OFFSET ?`, ...a, off);
    return json({ works: r.slice(0, 24), more: r.length > 24 });
  }
  async work(id, own) {
    const w = await this.one('SELECT * FROM works WHERE id=?', id), mine = w && this.me && (w.uid === this.me.id), adm = !!this.me?.admin;
    if (!w || (own ? !mine : !(w.status === 'live' || mine || adm))) no(404, 'That work isn’t here');
    if (own && w.status === 'removed') no(403, 'This work was taken down');
    w.mine = !!mine; return w;
  }
  async getWork(id) {
    const x = await this.work(id), all = x.mine || this.me?.admin, uid = this.me?.id || '';
    const [w, ch, rv, st] = await Promise.all([
      this.one(`SELECT ${this.card},w.status,w.ask,w.note,w.next FROM works w JOIN users u ON u.id=w.uid WHERE w.id=?`, id),
      this.all(`SELECT id,n,title,status,note,next IS NOT NULL edited,reads,published,(SELECT COUNT(*) FROM marks WHERE kind='like' AND target=chapters.id) likes,(SELECT COUNT(*) FROM comments WHERE chapter=chapters.id) comments FROM chapters WHERE work=? ${all ? '' : "AND status='live'"} ORDER BY n`, id),
      this.all(`SELECT r.*,u.name,u.handle,(SELECT COUNT(*) FROM marks WHERE kind='helpful' AND target=r.id) helpful,EXISTS(SELECT 1 FROM marks WHERE kind='helpful' AND target=r.id AND uid=?) voted FROM reviews r JOIN users u ON u.id=r.uid WHERE r.work=? ORDER BY helpful DESC,r.created DESC LIMIT 100`, uid, id),
      this.one("SELECT EXISTS(SELECT 1 FROM marks WHERE kind='save' AND uid=? AND target=?) saved", uid, id)]);
    if (!all) { delete w.note; delete w.next; }
    return json({ work: { ...w, next: w.next ? JSON.parse(w.next) : null, mine: x.mine, saved: !!st.saved }, chapters: ch, reviews: rv.map((r) => ({ ...r, uid: undefined, mine: r.uid === uid, scores: r.scores ? JSON.parse(r.scores) : null })) });
  }
  async author(h) {
    const u = await this.one('SELECT id,name,handle,bio,avatar,created FROM users WHERE handle=? AND banned=0 AND agreed=1', String(h).toLowerCase()); if (!u) no(404, 'No author with that name');
    const [w, n, cr] = await Promise.all([
      this.all(`SELECT ${this.card} FROM works w JOIN users u ON u.id=w.uid WHERE w.uid=? AND w.status='live' ORDER BY w.updated DESC`, u.id),
      this.one(`SELECT (SELECT COUNT(*) FROM marks WHERE kind='follow' AND target=?1) followers,(SELECT COUNT(*) FROM reviews WHERE uid=?1 AND kind='critique') critiques,(SELECT COUNT(*) FROM marks m JOIN reviews r ON r.id=m.target WHERE m.kind='helpful' AND r.uid=?1) helpful,(SELECT COALESCE(SUM(reads),0) FROM works WHERE uid=?1 AND status='live') reads,EXISTS(SELECT 1 FROM marks WHERE kind='follow' AND target=?1 AND uid=?2) following`, u.id, this.me?.id || ''),
      this.all("SELECT r.id,r.good,r.better,r.created,w.title,w.id work FROM reviews r JOIN works w ON w.id=r.work WHERE r.uid=? AND r.kind='critique' AND w.status='live' ORDER BY r.created DESC LIMIT 10", u.id)]);
    const mine = u.id === this.me?.id; delete u.id;
    return json({ author: { ...u, ...n, mine }, works: w, critiques: cr });
  }
  async mine() {
    const u = this.need().id;
    const [w, f, s, fol, sp] = await Promise.all([
      this.all(`SELECT ${this.card},w.status,w.note,(SELECT COUNT(*) FROM chapters c WHERE c.work=w.id AND (c.status='pending' OR c.next IS NOT NULL)) waiting,(SELECT COUNT(*) FROM chapters c WHERE c.work=w.id AND c.status='returned') returned FROM works w JOIN users u ON u.id=w.uid WHERE w.uid=? ORDER BY w.updated DESC`, u),
      this.all(`SELECT * FROM (SELECT r.kind,r.created,r.good||' '||r.better||' '||r.body body,w.title,w.id work,NULL chapter,x.name,x.handle FROM reviews r JOIN works w ON w.id=r.work JOIN users x ON x.id=r.uid WHERE w.uid=?1 AND r.uid<>?1
        UNION ALL SELECT 'comment',c.created,c.body,w.title,w.id,c.chapter,x.name,x.handle FROM comments c JOIN works w ON w.id=c.work JOIN users x ON x.id=c.uid WHERE w.uid=?1 AND c.uid<>?1) ORDER BY created DESC LIMIT 30`, u),
      this.all(`SELECT ${this.card} FROM marks m JOIN works w ON w.id=m.target JOIN users u ON u.id=w.uid WHERE m.kind='save' AND m.uid=? AND w.status='live' ORDER BY m.created DESC LIMIT 100`, u),
      this.all(`SELECT ${this.card} FROM marks m JOIN works w ON w.uid=m.target JOIN users u ON u.id=w.uid WHERE m.kind='follow' AND m.uid=? AND w.status='live' ORDER BY w.updated DESC LIMIT 24`, u),
      this.one('SELECT COALESCE(SUM(bytes),0) b FROM images WHERE uid=?', u)]);
    return json({ works: w, feedback: f, saved: s, following: fol, used: sp.b, space: LIMIT.authorBytes });
  }

  /* ---------- writing ---------- */
  fields(b) {
    return { title: str(b.title, 120, 'Title', true), blurb: str(b.blurb, 1500, 'Description'), genre: GENRES.includes(b.genre) ? b.genre : 'Other',
      tags: [...new Set(str(b.tags, 200, 'Tags').toLowerCase().split(/[,#\n]+/).map((t) => t.trim()).filter(Boolean))].slice(0, 8).join(', '), teen: b.teen ? 1 : 0 };
  }
  async addWork() {
    const u = this.need(), b = await this.body(), f = this.fields(b), id = rid(8);
    const n = await this.one('SELECT COUNT(*) c FROM works WHERE uid=?', u.id); if (n.c >= LIMIT.works) no(400, `You can have ${LIMIT.works} works at most`);
    await this.run('INSERT INTO works(id,uid,kind,title,blurb,genre,tags,teen,dir,critics,ask,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', id, u.id, b.kind === 'comic' ? 'comic' : 'story', f.title, f.blurb, f.genre, f.tags, f.teen, ['rtl', 'scroll'].includes(b.dir) ? b.dir : 'ltr', b.critics === false ? 0 : 1, str(b.ask, 400, 'Question for critics'), now(), now());
    return json({ id });
  }
  async putWork(id) {
    this.need(); const w = await this.work(id, true), b = await this.body(), f = this.fields(b);
    const ask = str(b.ask, 400, 'Question for critics');
    await this.run('UPDATE works SET dir=?,critics=?,done=? WHERE id=?', ['rtl', 'scroll'].includes(b.dir) ? b.dir : 'ltr', b.critics === false ? 0 : 1, b.done ? 1 : 0, id);
    // words readers can see wait for approval once a work is public
    const old = w.next ? JSON.parse(w.next) : {}, same = ['title', 'blurb', 'genre', 'tags', 'teen', 'ask'].every((k) => (k === 'ask' ? ask : f[k]) === w[k]);
    if (w.status !== 'live') await this.run('UPDATE works SET title=?,blurb=?,genre=?,tags=?,teen=?,ask=?,updated=? WHERE id=?', f.title, f.blurb, f.genre, f.tags, f.teen, ask, now(), id);
    else { const nx = same ? (old.cover ? { cover: old.cover } : null) : { ...f, ask, ...(old.cover ? { cover: old.cover } : {}) }; await this.run('UPDATE works SET next=? WHERE id=?', nx ? JSON.stringify(nx) : null, id); if (nx) return json({ ok: 1, waiting: 1 }); }
    return json({ ok: 1 });
  }
  async cover(id) {
    this.need(); const w = await this.work(id, true), img = await this.store(await this.body(), { work: id }), nx = w.next ? JSON.parse(w.next) : {};
    if (w.status === 'live') { if (nx.cover) await this.run('DELETE FROM images WHERE id=?', nx.cover); await this.run('UPDATE works SET next=? WHERE id=?', JSON.stringify({ ...nx, cover: img }), id); return json({ ok: 1, id: img, waiting: 1 }); }
    if (w.cover) await this.run('DELETE FROM images WHERE id=?', w.cover);
    await this.run('UPDATE works SET cover=? WHERE id=?', img, id); return json({ ok: 1, id: img });
  }
  async delWork(id) {
    this.need(); const w = await this.one('SELECT * FROM works WHERE id=? AND uid=?', id, this.me.id); if (!w) no(404, 'Not found'); await this.dropWork(id); return json({ ok: 1 });
  }
  async dropWork(id) {
    const s = (q) => this.q(q, id);
    await this.db.batch([s('DELETE FROM marks WHERE target=?1 OR target IN (SELECT id FROM chapters WHERE work=?1) OR target IN (SELECT id FROM reviews WHERE work=?1)'), s('DELETE FROM reports WHERE target=?1 OR target IN (SELECT id FROM comments WHERE work=?1) OR target IN (SELECT id FROM reviews WHERE work=?1)'),
      s('DELETE FROM reviews WHERE work=?1'), s('DELETE FROM comments WHERE work=?1'), s('DELETE FROM images WHERE work=?1'), s('DELETE FROM chapters WHERE work=?1'), s('DELETE FROM works WHERE id=?1')]);
  }
  async addChapter(id) {
    const u = this.need(), w = await this.work(id, true), b = await this.body();
    const n = await this.one('SELECT COUNT(*) c,COALESCE(MAX(n),0) m FROM chapters WHERE work=?', id); if (n.c >= LIMIT.chapters) no(400, 'This work has the most chapters allowed');
    const c = rid(8); await this.run('INSERT INTO chapters(id,work,uid,n,title,body,created) VALUES(?,?,?,?,?,?,?)', c, id, u.id, n.m + 1, str(b.title, 120, 'Chapter title') || `Chapter ${n.m + 1}`, w.kind === 'story' ? str(b.body, LIMIT.text, 'Chapter') : '', now());
    return json({ id: c });
  }
  async chapter(id, own) {
    const c = await this.one('SELECT c.*,w.kind,w.dir,w.title wtitle,w.status wstatus,w.critics FROM chapters c JOIN works w ON w.id=c.work WHERE c.id=?', id), mine = c && this.me?.id === c.uid;
    if (!c || (own ? !mine : !((c.status === 'live' && c.wstatus === 'live') || mine || this.me?.admin))) no(404, 'That chapter isn’t here');
    if (own && c.wstatus === 'removed') no(403, 'This work was taken down'); c.mine = !!mine; return c;
  }
  async getChapter(id) {
    const c = await this.chapter(id), full = c.mine || this.me?.admin, uid = this.me?.id || '';
    const [pg, cm, near, lk] = await Promise.all([
      c.kind === 'comic' ? this.all('SELECT id,w,h FROM images WHERE chapter=? ORDER BY n', id) : [],
      this.all('SELECT c.id,c.at,c.body,c.created,c.uid,u.name,u.handle FROM comments c JOIN users u ON u.id=c.uid WHERE c.chapter=? ORDER BY c.created LIMIT 300', id),
      this.all("SELECT id,n,title FROM chapters WHERE work=? AND status='live' ORDER BY n", c.work),
      this.one("SELECT COUNT(*) n,COALESCE(SUM(uid=?),0) me FROM marks WHERE kind='like' AND target=?", uid, id)]);
    const i = near.findIndex((x) => x.id === id);
    return json({ chapter: { id, work: c.work, wtitle: c.wtitle, kind: c.kind, dir: c.dir, n: c.n, title: c.title, body: c.body, status: c.status, mine: c.mine, note: full ? c.note : undefined, rev: this.me?.admin ? await this.rev(id) : undefined, next: full && c.next ? JSON.parse(c.next) : undefined, likes: lk.n, liked: !!lk.me },
      pages: pg, comments: cm.map((x) => ({ ...x, uid: undefined, mine: x.uid === uid, by: x.uid === c.uid ? 1 : 0 })), before: i > 0 ? near[i - 1] : null, after: i >= 0 ? near[i + 1] || null : null });
  }
  async putChapter(id) {
    this.need(); const c = await this.chapter(id, true), b = await this.body(), title = str(b.title, 120, 'Chapter title') || `Chapter ${c.n}`, body = c.kind === 'story' ? str(b.body, LIMIT.text, 'Chapter') : '';
    if (c.status === 'pending') no(409, 'This chapter is being reviewed. Take it back first to edit it.');
    if (c.status === 'live') {
      if (title === c.title && body === c.body) { await this.run('UPDATE chapters SET next=NULL WHERE id=?', id); return json({ ok: 1 }); }
      if (!body && c.kind === 'story') no(400, 'The chapter is empty');
      await this.run('UPDATE chapters SET next=? WHERE id=?', JSON.stringify({ title, body }), id); return json({ ok: 1, waiting: 1 });
    }
    await this.run('UPDATE chapters SET title=?,body=? WHERE id=?', title, body, id); return json({ ok: 1 });
  }
  async addPage(id) {
    this.need(); const c = await this.chapter(id, true); if (c.kind !== 'comic') no(400, 'Pictures are for comics');
    if (['live', 'pending'].includes(c.status)) no(409, 'Pages can’t change after a chapter is sent. Delete it and upload it again.');
    const n = await this.one('SELECT COUNT(*) c,COALESCE(MAX(n),0) m FROM images WHERE chapter=?', id); if (n.c >= LIMIT.pages) no(400, `A chapter can have ${LIMIT.pages} pages at most`);
    return json({ id: await this.store(await this.body(), { work: c.work, chapter: id, n: n.m + 1 }) });
  }
  async clearPages(id) { this.need(); const c = await this.chapter(id, true); if (['live', 'pending'].includes(c.status)) no(409, 'Pages can’t change after a chapter is sent'); await this.run('DELETE FROM images WHERE chapter=?', id); return json({ ok: 1 }); }
  async delChapter(id) {
    this.need(); const c = await this.chapter(id, true), s = (q) => this.q(q, id);
    await this.db.batch([s('DELETE FROM marks WHERE target=?'), s('DELETE FROM comments WHERE chapter=?'), s('DELETE FROM images WHERE chapter=?'), s('DELETE FROM chapters WHERE id=?')]);
    if (!(await this.one("SELECT 1 x FROM chapters WHERE work=? AND status='live'", c.work))) await this.run("UPDATE works SET status='draft' WHERE id=? AND status='live'", c.work);
    return json({ ok: 1 });
  }
  async submit(id) {
    this.need(); const c = await this.chapter(id, true), b = await this.body(); if (!['draft', 'returned'].includes(c.status)) no(409, 'This chapter was already sent');
    if (b.rights !== true) no(400, 'Confirm that this is your own work');
    if (c.kind === 'story' ? c.body.length < 50 : !(await this.one('SELECT 1 x FROM images WHERE chapter=?', id))) no(400, c.kind === 'story' ? 'Write a little more first' : 'Add at least one page first');
    await this.limit('sub' + this.me.id, 20, 864e5, 'That’s a lot for one day. Send more tomorrow.');
    await this.run("UPDATE chapters SET status='pending',note=NULL WHERE id=?", id); return json({ ok: 1 });
  }
  async withdraw(id) { this.need(); await this.chapter(id, true); await this.run("UPDATE chapters SET status='draft' WHERE id=? AND status='pending'", id); return json({ ok: 1 }); }

  /* ---------- readers and critics ---------- */
  async toggle(kind, target) {
    const u = this.need().id; await this.limit('m' + u, 200, 36e5);
    const d = await this.run('DELETE FROM marks WHERE kind=? AND uid=? AND target=?', kind, u, target); if (d.meta.changes) return json({ on: false });
    await this.run('INSERT OR IGNORE INTO marks VALUES(?,?,?,?)', kind, u, target, now()); return json({ on: true });
  }
  async save(id) { this.need(); await this.work(id); return this.toggle('save', id); }
  async like(id) { this.need(); await this.chapter(id); return this.toggle('like', id); }
  async follow(h) { this.need(); const u = await this.one('SELECT id FROM users WHERE handle=? AND banned=0', String(h).toLowerCase()); if (!u) no(404, 'Not found'); if (u.id === this.me.id) no(400, 'That’s you'); return this.toggle('follow', u.id); }
  async helpful(id) { this.need(); const r = await this.one("SELECT r.uid,r.work FROM reviews r WHERE r.id=?", id); if (!r) no(404, 'Not found'); await this.work(r.work); if (r.uid === this.me.id) no(400, 'You can’t vote for your own review'); return this.toggle('helpful', id); }
  async read(id) {
    const c = await this.chapter(id); if (c.mine || c.status !== 'live') return json({ ok: 1 });
    const who = (await sha('r' + (this.me?.id || this.req.headers.get('cf-connecting-ip') || 'local'))).slice(0, 20), k = 'rd' + id + who;
    if (await this.one('SELECT 1 x FROM hits WHERE k=? AND t>?', k, now() - 864e5)) return json({ ok: 1 });
    await this.db.batch([this.q('INSERT INTO hits VALUES(?,?)', k, now()), this.q('UPDATE chapters SET reads=reads+1 WHERE id=?', id), this.q('UPDATE works SET reads=reads+1 WHERE id=?', c.work)]);
    return json({ ok: 1 });
  }
  async review(id) {
    const u = this.need(), w = await this.work(id), b = await this.body(); if (w.mine) no(400, 'You can’t review your own work'); if (w.status !== 'live') no(404, 'Not found');
    const crit = b.kind === 'critique', rating = int(b.rating, 1, 5, 0); if (crit && !w.critics) no(403, 'This author isn’t taking critiques'); if (!crit && !rating) no(400, 'Pick a star rating');
    const good = crit ? str(b.good, 3000, 'What works', true) : '', better = crit ? str(b.better, 3000, 'What could be better', true) : '', body = str(b.body, 5000, 'Review');
    if (crit && good.length + better.length < 80) no(400, 'A critique needs a bit more detail to be useful');
    const sc = crit ? JSON.stringify(Object.fromEntries((w.kind === 'comic' ? ['Story', 'Art', 'Panels', 'Characters', 'Lettering'] : ['Story', 'Characters', 'Pacing', 'Writing', 'World']).map((k) => [k, int(b.scores?.[k], 1, 5, 0)]).filter((x) => x[1]))) : null;
    await this.limit('rv' + u.id, 20, 864e5);
    await this.run(`INSERT INTO reviews VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(work,uid,kind) DO UPDATE SET rating=excluded.rating,scores=excluded.scores,good=excluded.good,better=excluded.better,body=excluded.body,spoiler=excluded.spoiler,created=excluded.created`, rid(8), id, u.id, crit ? 'critique' : 'review', rating, sc, good, better, body, b.spoiler ? 1 : 0, now());
    return json({ ok: 1 });
  }
  async delReview(id) { this.need(); const d = await this.run('DELETE FROM reviews WHERE id=? AND (uid=? OR ?)', id, this.me.id, this.me.admin ? 1 : 0); if (!d.meta.changes) no(404, 'Not found'); await this.run('DELETE FROM marks WHERE target=?', id); return json({ ok: 1 }); }
  async comment(id) {
    const u = this.need(), c = await this.chapter(id), b = await this.body(); if (c.status !== 'live') no(400, 'Comments open once the chapter is published');
    await this.limit('cm' + u.id, 40, 36e5); await this.run('INSERT INTO comments VALUES(?,?,?,?,?,?,?)', rid(8), c.work, id, u.id, b.at == null ? null : int(b.at, 0, 5000, null), str(b.body, 1000, 'Comment', true), now()); return json({ ok: 1 });
  }
  async delComment(id) { // the commenter, the author of the work, or the site owner
    this.need(); const d = await this.run('DELETE FROM comments WHERE id=?1 AND (uid=?2 OR ?3 OR work IN (SELECT id FROM works WHERE uid=?2))', id, this.me.id, this.me.admin ? 1 : 0); if (!d.meta.changes) no(404, 'Not found'); return json({ ok: 1 });
  }
  async report() {
    const u = this.need(), b = await this.body(), T = { work: 'works', review: 'reviews', comment: 'comments' }[b.kind]; if (!T) no(400, 'Bad request');
    if (!(await this.one(`SELECT 1 x FROM ${T} WHERE id=?`, String(b.id)))) no(404, 'Not found'); await this.limit('rp' + u.id, 20, 864e5);
    await this.run('INSERT OR IGNORE INTO reports VALUES(?,?,?,?,?,?)', rid(8), u.id, b.kind, String(b.id), str(b.reason, 500, 'Reason', true), now()); return json({ ok: 1 });
  }

  /* ---------- the site owner's review queue ---------- */
  // a fingerprint of everything that would go public, so approval only covers the exact version that was read
  async rev(id) {
    const c = await this.one('SELECT c.title,c.body,c.next,w.title wt,w.blurb,w.genre,w.tags,w.teen,w.ask,w.cover FROM chapters c JOIN works w ON w.id=c.work WHERE c.id=?', id), p = await this.all('SELECT id FROM images WHERE chapter=? ORDER BY n', id);
    return sha(JSON.stringify([c, p]));
  }
  async queue() {
    const [c, w, r] = await Promise.all([
      this.all("SELECT c.id,c.n,c.title,c.status,c.next IS NOT NULL edited,w.id work,w.title wtitle,w.kind,w.cover,w.status wstatus,w.blurb,w.genre,w.tags,w.teen,u.name,u.handle FROM chapters c JOIN works w ON w.id=c.work JOIN users u ON u.id=c.uid WHERE (c.status='pending' OR c.next IS NOT NULL) AND w.status<>'removed' ORDER BY c.created LIMIT 100"),
      this.all("SELECT w.id,w.title,w.blurb,w.genre,w.tags,w.cover,w.next,u.name,u.handle FROM works w JOIN users u ON u.id=w.uid WHERE w.next IS NOT NULL AND w.status='live' LIMIT 100"),
      this.all(`SELECT r.id,r.kind,r.target,r.reason,r.created,u.name,COALESCE(w.title,rv.good||' '||rv.better||' '||rv.body,cm.body) what,COALESCE(w.id,rv.work,cm.work) work,cm.chapter FROM reports r JOIN users u ON u.id=r.uid LEFT JOIN works w ON r.kind='work' AND w.id=r.target LEFT JOIN reviews rv ON r.kind='review' AND rv.id=r.target LEFT JOIN comments cm ON r.kind='comment' AND cm.id=r.target ORDER BY r.created LIMIT 100`)]);
    return json({ chapters: c, works: w.map((x) => ({ ...x, next: JSON.parse(x.next) })), reports: r });
  }
  async decide() {
    const b = await this.body(), id = String(b.id), ok = b.ok === true, note = str(b.note, 1000, 'Note'); if (!ok && !note) no(400, 'Tell the author what to change');
    if (b.kind === 'work') {
      const w = await this.one('SELECT * FROM works WHERE id=? AND next IS NOT NULL', id); if (!w) no(409, 'Already handled'); const n = JSON.parse(w.next);
      if (JSON.stringify(n) !== b.seen) no(409, 'The author changed this since you opened it. Look again.');
      if (!ok) { if (n.cover) await this.run('DELETE FROM images WHERE id=?', n.cover); await this.run('UPDATE works SET next=NULL,note=? WHERE id=?', note, id); return json({ ok: 1 }); }
      const f = { ...w, ...n }; if (n.cover) { await this.run('UPDATE images SET pub=1 WHERE id=?', n.cover); if (w.cover) await this.run('DELETE FROM images WHERE id=?', w.cover); }
      await this.run('UPDATE works SET title=?,blurb=?,genre=?,tags=?,teen=?,ask=?,cover=?,next=NULL,note=NULL WHERE id=?', f.title, f.blurb, f.genre, f.tags, f.teen, f.ask, f.cover, id); return json({ ok: 1 });
    }
    const c = await this.one("SELECT c.*,w.status ws,w.cover FROM chapters c JOIN works w ON w.id=c.work WHERE c.id=? AND w.status<>'removed'", id); if (!c || (c.status !== 'pending' && !c.next)) no(409, 'Already handled');
    if (ok && b.seen !== await this.rev(id)) no(409, 'The author changed this since you opened it. Look again.');
    if (c.status !== 'pending') {
      const n = JSON.parse(c.next); if (ok) await this.run('UPDATE chapters SET title=?,body=?,next=NULL,note=NULL WHERE id=?', n.title, n.body, id); else await this.run('UPDATE chapters SET next=NULL,note=? WHERE id=?', note, id); return json({ ok: 1 });
    }
    if (!ok) { await this.run("UPDATE chapters SET status='returned',note=? WHERE id=?", note, id); return json({ ok: 1 }); }
    const t = now();
    await this.db.batch([this.q("UPDATE chapters SET status='live',note=NULL,published=? WHERE id=?", t, id), this.q('UPDATE images SET pub=1 WHERE chapter=? OR id=?', id, c.cover || ''), this.q("UPDATE works SET status='live',note=NULL,updated=?1,published=COALESCE(published,?1) WHERE id=?2", t, c.work)]);
    return json({ ok: 1 });
  }
  async people() {
    const q = str(this.url.searchParams.get('q'), 60, 'Search'), l = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    return json({ people: await this.all(`SELECT u.id,u.name,u.handle,u.email,u.avatar,u.banned,u.created,(SELECT COUNT(*) FROM works w WHERE w.uid=u.id) works,(SELECT COUNT(*) FROM reviews r WHERE r.uid=u.id)+(SELECT COUNT(*) FROM comments c WHERE c.uid=u.id) posts,u.id=?2 you FROM users u WHERE u.name LIKE ?1 ESCAPE '\\' OR u.handle LIKE ?1 ESCAPE '\\' OR u.email LIKE ?1 ESCAPE '\\' ORDER BY u.created DESC LIMIT 100`, l, this.me.id) });
  }
  async person() {
    const b = await this.body(), u = await this.one('SELECT id,banned FROM users WHERE id=?', String(b.id)); if (!u) no(404, 'Not found');
    if (b.do === 'ban') { await this.ban(u.id); return json({ ok: 1 }); }
    if (b.do === 'forget' && u.banned) { await this.run('DELETE FROM users WHERE id=?', u.id); return json({ ok: 1 }); }
    if (b.do === 'reset' && !u.banned) { const code = rid(5).toUpperCase(); await this.run('UPDATE logins SET reset=?,rexp=?,tries=0 WHERE uid=?', await sha(u.id + code), now() + 2 * 864e5, u.id); return json({ code }); }
    no(400, 'Bad request');
  }
  async takeDown() {
    const b = await this.body(), id = String(b.id);
    if (b.kind === 'work') { const w = await this.one('SELECT * FROM works WHERE id=?', id); if (!w) no(404, 'Not found'); await this.db.batch([this.q("UPDATE works SET status='removed',next=NULL,note=? WHERE id=?", str(b.note, 1000, 'Note', true), id), this.q('UPDATE images SET pub=0 WHERE work=?', id)]); if (b.ban) await this.ban(w.uid); }
    else if (b.kind === 'review' || b.kind === 'comment') await this.run(`DELETE FROM ${b.kind}s WHERE id=?`, id); else no(400, 'Bad request');
    await this.run('DELETE FROM reports WHERE target=?', id); return json({ ok: 1 });
  }
  async ban(uid) { if (uid === this.me.id) no(400, 'That’s your own account'); await this.wipe(uid); await this.run('UPDATE users SET banned=1,avatar=NULL,bio=\'\' WHERE id=?', uid); }
}
