// Share links: /w/<id> shows a proper title, blurb and cover when pasted into WhatsApp, X and so on, then opens the app.
const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export async function onRequestGet({ params, env, request }) {
  const id = /^[0-9a-f]{16}$/.test(params.id) ? params.id : '', o = new URL(request.url).origin; let w = null;
  try { w = id && env.DB ? await env.DB.prepare("SELECT w.title,w.blurb,w.cover,w.kind,u.name FROM works w JOIN users u ON u.id=w.uid WHERE w.id=? AND w.status='live'").bind(id).first() : null; } catch {}
  const to = w ? `${o}/#/work/${id}` : `${o}/#/discover`, t = w ? `${w.title} by ${w.name}` : 'Flip PDF', d = w ? (w.blurb || `Read this ${w.kind} free on Flip PDF`).slice(0, 200) : 'Read and publish stories, comics and manga';
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${e(t)}</title><meta name="description" content="${e(d)}"><meta property="og:type" content="book"><meta property="og:site_name" content="Flip PDF"><meta property="og:title" content="${e(t)}"><meta property="og:description" content="${e(d)}">${w?.cover ? `<meta property="og:image" content="${o}/api/img/${e(w.cover)}">` : ''}<meta name="twitter:card" content="summary"><meta http-equiv="refresh" content="0;url=${e(to)}"></head><body><a href="${e(to)}">Open ${e(t)}</a></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' } });
}
