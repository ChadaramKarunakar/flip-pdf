// Flip PDF page-turn engine. Each turning sheet is a mesh rolled around a cylinder and drawn with WebGL,
// so it bends like paper and stays smooth. The pages at rest are ordinary DOM elements.
// A classic script with no imports, because it is also copied into exported flipbooks.
(function () {
'use strict';
const COLS = 72, ROWS = 14, GUTTER = 0.07, GUTTER_A = 0.15;

const LEAF_VS = `
attribute vec2 a; uniform vec2 uRes,uOrg,uMid; uniform float uPW,uH,uX,uR,uTh,uBias; varying vec2 vUV; varying float vS; varying vec2 vP;
void main(){
  vec2 p=vec2(a.x,a.y*uH), n=vec2(cos(uTh),sin(uTh));
  float s=(p.x-uX)*n.x+(p.y-uH*.5)*n.y, off=s, z=0.;
  if(s>0.){ float f=s/uR; if(f<3.14159265){off=uR*sin(f);z=uR*(1.-cos(f));} else {off=3.14159265*uR-s;z=2.*uR;} }
  vec2 q=p+n*(off-s);
  vUV=a; vS=s; vP=p;
  vec2 px=uOrg+q*uPW; px=uMid+(px-uMid)*(1.+z*.13);
  float bias=uBias*(q.x<0.?1.:-1.);
  gl_Position=vec4(px.x/uRes.x*2.-1., 1.-px.y/uRes.y*2., -(z*.8+bias), 1.);
}`;
const COMMON = `
precision highp float; uniform float uH,uX,uR,uTh,uLift;
float overhang(vec2 p){ // soft shadow the rolled part drops on whatever lies flat below it
  vec2 n=vec2(cos(uTh),sin(uTh)); float s=(p.x-uX)*n.x+(p.y-uH*.5)*n.y;
  if(s>0.){ return .34*uLift*exp(-max(s-uR,0.)/(uR*1.1+.012)); }
  vec2 q=p+n*(3.14159265*uR-2.*s); vec2 d=max(max(-q,q-vec2(1.,uH)),0.);
  return .26*uLift*exp(-length(d)/(uR*.7+.012));
}`;
const LEAF_FS = COMMON + `
varying vec2 vUV; varying float vS; varying vec2 vP; uniform sampler2D uF,uB; uniform float uHasF,uHasB,uBlank,uAlpha;
void main(){
  float f=vS<=0.?0.:min(vS/uR,3.14159265); vec3 c; float l;
  if(f<1.5707963){
    c=mix(vec3(1.),texture2D(uF,vUV).rgb,uHasF);
    float k=sin(f); l=1.-.42*k*k; if(vS<=0.) l*=1.-overhang(vP);
    l*=1.-${GUTTER_A}*max(0.,1.-vUV.x/${GUTTER});
  } else {
    vec2 m=vec2(1.-vUV.x,vUV.y);
    c=uBlank>.5? mix(vec3(.982),texture2D(uF,vUV).rgb,.07*uHasF) : mix(vec3(1.),texture2D(uB,m).rgb,uHasB);
    float k=sin(f); l=1.-.30*k*k+.05*exp(-pow((f-2.35)*3.2,2.));
    l*=1.-${GUTTER_A}*max(0.,1.-vUV.x/${GUTTER});
  }
  gl_FragColor=vec4(min(c*l,1.)*uAlpha,uAlpha);
}`;
const SH_VS = `attribute vec2 a; uniform vec2 uRes,uOrg; uniform float uPW; varying vec2 vP;
void main(){ gl_Position=vec4(a*2.-1.,0.,1.); vec2 px=vec2(a.x,1.-a.y)*uRes; vP=(px-uOrg)/uPW; }`;
const SH_FS = COMMON + `varying vec2 vP; uniform vec2 uArea;
void main(){ if(vP.x<uArea.x||vP.x>uArea.y||vP.y<0.||vP.y>uH) discard; gl_FragColor=vec4(0.,0.,0.,overhang(vP)); }`;

const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

class CurlBook {
  // o: { stage, host, pages:[element], ratio, spread, start, source(i)->{key,src}|null, onFlip(i), locked()->bool }
  constructor(o) {
    this.o = o; this.n = o.pages.length; this.H = 1 / o.ratio; this.spread = !!o.spread;
    this.max = this.spread ? Math.ceil((this.n - 1) / 2) : this.n - 1;   // index of the last opening
    this.leaves = []; this.tex = new Map(); this.raf = 0; this.dead = false;
    this.calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.T = this.openingOf(o.start || 0);
    o.host.innerHTML = '';
    this.left = document.createElement('div'); this.left.className = 'slot left';
    this.right = document.createElement('div'); this.right.className = 'slot right';
    o.host.append(this.left, this.right); o.host.classList.toggle('spread', this.spread);
    this.cv = document.createElement('canvas'); this.cv.className = 'curl'; this.cv.style.visibility = 'hidden'; o.stage.appendChild(this.cv);
    this.initGL();
    this.cv.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.gl = null; this.settle(); });
    this.cv.addEventListener('webglcontextrestored', () => { this.tex.clear(); this.initGL(); });
    this.bind(); this.mount(this.T, this.T); this.center(false); this.warm();
  }
  /* ----- openings (what you see at rest) ----- */
  openingOf(i) { i = clamp(i, 0, this.n - 1); return this.spread ? Math.ceil(i / 2) : i; }
  lp(k) { return this.spread && k > 0 ? 2 * k - 1 : -1; }
  rp(k) { const i = this.spread ? 2 * k : k; return i < this.n ? i : -1; }
  get index() { return this.spread ? Math.max(this.lp(this.T), 0) : this.T; }
  put(slot, i) {
    const el = i >= 0 ? this.o.pages[i] : null;
    if (slot.firstChild !== el || slot.childNodes.length > 1) slot.replaceChildren(...(el ? [el] : []));
    slot.classList.toggle('none', !el);
  }
  mount(a, b) {
    this.put(this.left, this.lp(a)); this.put(this.right, this.rp(b)); this.area = [this.lp(a) >= 0 ? -1 : 0, this.rp(b) >= 0 ? 1 : 0];
    const h = this.o.host.style, k = this.max ? this.T / this.max : 0;
    h.setProperty('--ls', Math.round(k * 7) + 'px'); h.setProperty('--rs', Math.round((1 - k) * 7) + 'px');
  }
  // a closed book (front or back cover showing) sits in the middle of the desk
  center(anim = true) {
    if (!this.spread) { this.o.host.style.transform = ''; return; }
    const x = this.T === 0 ? -25 : (this.rp(this.T) < 0 ? 25 : 0);
    this.o.host.style.transition = anim && !this.calm ? '' : 'none';
    this.o.host.style.transform = `translate3d(${x}%,0,0)`;
  }
  /* ----- moving ----- */
  next() { this.step(1); }
  prev() { this.step(-1); }
  step(d, quiet) {
    if (this.dead) return;
    const to = this.T + d; if (to < 0 || to > this.max) return;
    if (this.leaves.some((l) => l.b - l.a > 1)) this.settle();
    const a = d > 0 ? this.T : this.T - 1;
    this.unpeek();
    const l = this.leaf(a, a + 1, d > 0 ? 1 : -1);
    l.to = d > 0 ? -1 : 1; l.held = l.peek = false; this.commit(to);
  }
  go(i) {
    const to = this.openingOf(i); if (to === this.T || this.dead) return;
    if (Math.abs(to - this.T) === 1) { this.step(to - this.T); return; }
    this.settle();
    const fwd = to > this.T, l = this.leaf(Math.min(this.T, to), Math.max(this.T, to), fwd ? 1 : -1);
    l.to = fwd ? -1 : 1; this.commit(to);
  }
  commit(to) {
    this.T = to; this.center();
    if (!this.gl || this.calm) this.settle(); else this.kick();
    this.o.onFlip && this.o.onFlip(this.index);
  }
  // e = where the sheet's outer edge is: 1 = lying on the right, -1 = turned over to the left
  leaf(a, b, e) {
    let l = this.leaves.find((x) => x.a === a && x.b === b);
    if (!l) {
      l = { a, b, e, v: 0, to: e, held: false, ty: 0.45, tyTo: 0.45, stiff: a === 0 || b === this.max };
      this.leaves.push(l); this.leaves.sort((x, y) => x.a - y.a);
    }
    return l;
  }
  settle() { if (this.dead) return; this.leaves = []; cancelAnimationFrame(this.raf); this.raf = 0; this.mount(this.T, this.T); this.cv.style.visibility = 'hidden'; this.warm(); }
  kick() { if (!this.raf && !this.dead) { this.last = performance.now(); this.frame(this.last); } }
  frame(now) {
    this.raf = 0; if (this.dead || !this.leaves.length) return;
    if (!this.gl) { this.settle(); return; }
    let dt = clamp((now - this.last) / 1000, 0, 0.1); this.last = now;
    let moving = false;
    for (const l of this.leaves) {
      l.ty += (l.tyTo - l.ty) * (1 - Math.exp(-dt * 14));
      if (l.held) {
        const p = l.e; l.e += (l.want - l.e) * (1 - Math.exp(-dt * 38));
        if (dt > 0) l.v = l.v * 0.6 + ((l.e - p) / dt) * 0.4;
        moving = true; continue;
      }
      // critically damped spring: carries the speed of your finger, never bounces
      const w = l.peek ? 12 : 9.5, x = l.e - l.to, c = l.v + w * x, ex = Math.exp(-w * dt);
      l.e = l.to + (x + c * dt) * ex; l.v = (l.v - w * c * dt) * ex;
      if (l.e < -1 || l.e > 1) { l.e = clamp(l.e, -1, 1); l.v = 0; }
      if (Math.abs(l.e - l.to) < 0.004 && Math.abs(l.v) < 0.12) { l.e = l.to; l.v = 0; } else moving = true;
    }
    // drop sheets that have landed, from the outside in, so the stack stays continuous
    while (this.leaves.length && !this.leaves[0].held && this.leaves[0].e === -1 && this.leaves[0].to === -1) this.leaves.shift();
    for (let z; (z = this.leaves[this.leaves.length - 1]) && !z.held && z.e === 1 && z.to === 1;) this.leaves.pop();
    if (!this.leaves.length) { this.settle(); return; }
    this.draw();
    if (moving) this.raf = requestAnimationFrame((t) => this.frame(t));
  }
  /* ----- drawing ----- */
  initGL() {
    const gl = this.gl = this.cv.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: true, powerPreference: 'high-performance' });
    if (!gl) return;
    const prog = (vs, fs) => {
      const p = gl.createProgram();
      for (const [t, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(p, s); }
      gl.bindAttribLocation(p, 0, 'a'); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('curl shader: ' + gl.getProgramInfoLog(p));
      const u = {}; for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) { const n = gl.getActiveUniform(p, i).name; u[n] = gl.getUniformLocation(p, n); }
      return { p, u };
    };
    try { this.pl = prog(LEAF_VS, LEAF_FS); this.ps = prog(SH_VS, SH_FS); } catch (e) { console.warn(e); this.gl = null; return; }
    const v = [], ix = [];
    for (let y = 0; y <= ROWS; y++) for (let x = 0; x <= COLS; x++) v.push(x / COLS, y / ROWS);
    for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) { const i = y * (COLS + 1) + x; ix.push(i, i + 1, i + COLS + 1, i + 1, i + COLS + 2, i + COLS + 1); }
    this.count = ix.length;
    this.vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.vb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
    this.qb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.qb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    this.ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(ix), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthFunc(gl.LEQUAL);
    this.blank = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.blank);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  }
  texture(i) {
    const gl = this.gl; if (i < 0) return null;
    const s = this.o.source(i); if (!s) return null;
    let t = this.tex.get(i);
    if (t && t.key === s.key) { this.tex.delete(i); this.tex.set(i, t); return t.id; }
    const src = typeof s.src === 'function' ? s.src() : s.src; if (!src) return null;
    if (t) gl.deleteTexture(t.id);
    const id = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, id);
    for (const [k, v] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, src); } catch (e) { gl.deleteTexture(id); this.tex.delete(i); return null; }
    this.tex.delete(i); this.tex.set(i, { id, key: s.key });
    while (this.tex.size > 10) { const [k, old] = this.tex.entries().next().value; gl.deleteTexture(old.id); this.tex.delete(k); }
    return id;
  }
  // hand the neighbouring pages to the graphics chip while nothing is moving, so a turn starts without a hitch
  warm() {
    clearTimeout(this.wt); if (this.dead || !this.gl) return;
    const T = this.T, want = this.spread ? [this.rp(T), this.lp(T + 1), this.lp(T), this.rp(T - 1)] : [T, T - 1, T + 1];
    const todo = want.filter((i) => i >= 0 && i < this.n);
    const run = () => { if (this.dead || !this.gl) return; if (this.leaves.length) return; const i = todo.shift(); if (i == null) return; this.texture(i); this.wt = setTimeout(run, 30); };
    this.wt = setTimeout(run, 120);
  }
  draw() {
    const gl = this.gl, L = this.leaves, st = this.o.stage.getBoundingClientRect(), hr = this.o.host.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2), W = Math.round(st.width * dpr), Hh = Math.round(st.height * dpr);
    if (this.cv.width !== W || this.cv.height !== Hh) { this.cv.width = W; this.cv.height = Hh; }
    const pw = (this.spread ? hr.width / 2 : hr.width) * dpr, ox = (hr.left - st.left) * dpr + (this.spread ? pw : 0), oy = (hr.top - st.top) * dpr;
    const H = hr.height * dpr / pw;
    const tx = L.map((l) => [this.texture(this.rp(l.a)), this.spread ? this.texture(this.lp(l.b)) : null]);
    gl.viewport(0, 0, W, Hh); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const geo = L.map((l) => {
      const t = (1 - l.e) / 2, sn = Math.max(Math.sin(Math.PI * t), 0);
      const R = Math.max((l.stiff && this.spread ? 0.2 : 0.125) * Math.pow(sn, 0.6), 1e-4);
      const x = (l.e + 1 - Math.PI * R) / 2, lim = Math.atan(Math.max(x, 0) / (H / 2) * 0.9 + 0.02);
      return { t, R, x, th: clamp(l.ty * 0.3 * sn * (l.stiff && this.spread ? 0.35 : 1), -lim, lim), lift: Math.pow(sn, 0.5) };
    });
    const common = (P, g) => { gl.uniform2f(P.u.uRes, W, Hh); gl.uniform2f(P.u.uOrg, ox, oy); gl.uniform1f(P.u.uPW, pw); gl.uniform1f(P.u.uH, H); gl.uniform1f(P.u.uX, g.x); gl.uniform1f(P.u.uR, g.R); gl.uniform1f(P.u.uTh, g.th); gl.uniform1f(P.u.uLift, g.lift); };
    gl.disable(gl.DEPTH_TEST); gl.useProgram(this.ps.p); gl.bindBuffer(gl.ARRAY_BUFFER, this.qb); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const lastL = L[L.length - 1], area = [this.lp(L[0].a) >= 0 ? -1 : 0, this.rp(lastL.b) >= 0 ? 1 : 0];
    geo.forEach((g, i) => { if (i && i < geo.length - 1) return; common(this.ps, g); gl.uniform2f(this.ps.u.uArea, area[0], area[1]); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); });
    gl.enable(gl.DEPTH_TEST); gl.useProgram(this.pl.p); gl.bindBuffer(gl.ARRAY_BUFFER, this.vb); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ib);
    const u = this.pl.u; gl.uniform1i(u.uF, 0); gl.uniform1i(u.uB, 1); gl.uniform2f(u.uMid, ox + (this.spread ? 0 : pw / 2), oy + H * pw / 2);
    // farthest sheets first
    for (let i = L.length - 1; i >= 0; i--) {
      const g = geo[i]; common(this.pl, g);
      gl.uniform1f(u.uBias, (i + 1) * 0.004); gl.uniform1f(u.uBlank, this.spread ? 0 : 1);
      const a = this.spread ? 1 : 1 - clamp((g.t - 0.62) / 0.33, 0, 1); gl.uniform1f(u.uAlpha, a);
      gl.uniform1f(u.uHasF, tx[i][0] ? 1 : 0); gl.uniform1f(u.uHasB, tx[i][1] ? 1 : 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tx[i][1] || this.blank);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tx[i][0] || this.blank);
      gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0);
    }
    this.mount(L[0].a, lastL.b);
    this.cv.style.visibility = 'visible';
  }
  /* ----- touch and mouse ----- */
  bind() {
    const st = this.o.stage; this.off = []; let g = null;
    const on = (t, k, f, opt) => { t.addEventListener(k, f, opt); this.off.push(() => t.removeEventListener(k, f, opt)); };
    const at = (e) => { const r = this.o.host.getBoundingClientRect(), pw = this.spread ? r.width / 2 : r.width; return { x: (e.clientX - r.left) / pw - (this.spread ? 1 : 0), y: clamp((e.clientY - r.top) / r.height, 0, 1), pw }; };
    const inPage = (p) => p.x > (this.spread ? -1 : 0) && p.x < 1;
    on(st, 'pointerdown', (e) => {
      if (g && e.pointerId !== g.id) { g.lx = g.x0; if (g.leaf) release(0, true); g = null; return; }     // second finger: pinch, not a turn
      if (e.button || (this.o.locked && this.o.locked()) || e.target.closest('button,input,select,a')) return;
      const p = at(e); g = { id: e.pointerId, x0: e.clientX, x: e.clientX, y: e.clientY, t: performance.now(), p, trail: [[performance.now(), e.clientX]] };
    });
    on(window, 'pointermove', (e) => {
      if (!g) { if (e.pointerType === 'mouse') this.hover(e, at, inPage); return; }
      if (e.pointerId !== g.id) return;
      const dx = e.clientX - g.x, dy = e.clientY - g.y;
      if (!g.leaf) {
        if (Math.abs(dx) < 5 || Math.abs(dx) < Math.abs(dy) * 0.6) return;
        const d = dx < 0 ? 1 : -1, to = this.T + d;
        if (to < 0 || to > this.max || !this.gl || this.calm) { g.plain = true; return; }
        if (this.leaves.some((l) => l.b - l.a > 1)) this.settle();
        const a = d > 0 ? this.T : this.T - 1, l = this.leaf(a, a + 1, d > 0 ? 1 : -1);
        // start anywhere: the further from the edge you begin, the further the sheet travels per finger movement
        const lo = this.spread ? -1 : 0; const room = d > 0 ? g.p.x - lo : 1 - g.p.x;
        g.gain = clamp(2 / Math.max(room, 0.3), this.spread ? 1 : 1.6, 2.6); g.leaf = l; g.d = d; g.e0 = l.e; g.x = e.clientX; l.held = true; l.peek = false; l.want = l.e;
        try { st.setPointerCapture(e.pointerId); } catch (x) {}
        st.classList.add('turning');
      }
      const l = g.leaf, p = at(e), now = performance.now();
      g.trail.push([now, e.clientX]); while (g.trail.length > 2 && now - g.trail[0][0] > 90) g.trail.shift();
      l.want = clamp(g.e0 + (e.clientX - g.x) / p.pw * g.gain, -1, 1); l.tyTo = clamp((p.y - 0.42) * 1.9, -1, 1);
      this.kick();
    });
    const release = (v, cancel) => {
      const l = g.leaf, moved = Math.abs(l.want - (g.d > 0 ? 1 : -1)) / 2; l.held = false; st.classList.remove('turning');
      const along = -v * g.d;                                              // finger speed in the turning direction, px/ms
      const flick = performance.now() - g.t < 380 && -(g.lx - g.x0) * g.d > 16 && along > -0.12;   // a short quick swipe always counts
      const turn = !cancel && (flick || along > 0.18 || (moved > 0.11 && along > -0.12));
      l.to = (g.d > 0) === turn ? -1 : 1;
      if (turn) this.commit(this.T + g.d); else this.kick();
    };
    on(window, 'pointerup', (e) => {
      if (!g || e.pointerId !== g.id) return;
      const dt = performance.now() - g.t, dx = e.clientX - g.trail[0][1], dy = e.clientY - g.y;
      g.lx = e.clientX;
      if (g.leaf) { const a = g.trail[0], now = performance.now(); release((e.clientX - a[1]) / Math.max(now - a[0], 8)); }
      else if (Math.abs(dx) > 24 && Math.abs(dx) > Math.abs(dy)) this.step(dx < 0 ? 1 : -1);
      else if (Math.abs(dx) < 10 && Math.abs(dy) < 10 && dt < 450) {
        const r = st.getBoundingClientRect(), x = (e.clientX - r.left) / r.width;
        if (x < 0.35) this.prev(); else if (x > 0.65) this.next(); else this.o.onTap && this.o.onTap();
      }
      g = null;
    });
    on(window, 'pointercancel', (e) => { if (g && e.pointerId === g.id) { g.lx = g.x0; if (g.leaf) release(-g.d * 0.05); g = null; } });
    on(st, 'pointerleave', () => { if (!g) this.unpeek(); });
  }
  // mouse only: the edge of the page lifts a little as you come near it
  hover(e, at, inPage) {
    if (!this.gl || this.calm || (this.o.locked && this.o.locked()) || !this.o.stage.contains(e.target)) return;
    const p = at(e), near = inPage(p) && !e.target.closest('button') ? (p.x > 0.84 ? 1 : (this.spread && p.x < -0.84) ? -1 : 0) : 0;
    if (this.leaves.some((l) => !l.peek)) return;
    const a = near > 0 ? this.T : this.T - 1;
    if (!near || a < 0 || a + 1 > this.max) { this.unpeek(); return; }
    const l = this.leaf(a, a + 1, near); if (this.leaves.length > 1) { this.unpeek(); return; }
    l.peek = true; l.to = near * 0.86; l.tyTo = clamp((p.y - 0.42) * 1.9, -1, 1); this.kick();
  }
  unpeek() { let k = 0; for (const l of this.leaves) if (l.peek && !l.held) { l.to = l.a >= this.T ? 1 : -1; k = 1; } if (k) this.kick(); }
  refresh() { if (!this.leaves.length) this.warm(); }
  update() { this.settle(); this.center(false); }
  destroy() {
    this.dead = true; cancelAnimationFrame(this.raf); clearTimeout(this.wt); this.off.forEach((f) => f());
    if (this.gl) { for (const t of this.tex.values()) this.gl.deleteTexture(t.id); this.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
    this.gl = null; this.cv.remove(); this.o.host.innerHTML = ''; this.o.host.style.transform = '';
  }
}
window.CurlBook = CurlBook;
})();
