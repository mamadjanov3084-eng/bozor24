// Bozor24 server: listings shared between all users.
// Cloudflare Worker + D1 database (binding: DB). Secret: BOT_TOKEN.

const CATS = ['food','clothes','tech','transport','realty','home','animals','kids','services','edu','jobs','free','swap'];
const MAX_PHOTO = 450_000;          // bytes of base64 data URL
const MAX_POSTS_PER_DAY = 30;
const AUTH_MAX_AGE = 7 * 24 * 3600;  // seconds

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS items (
     id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, user_name TEXT, type TEXT NOT NULL,
     title TEXT NOT NULL, price INTEGER NOT NULL DEFAULT 0, neg INTEGER NOT NULL DEFAULT 0,
     cat TEXT NOT NULL, sub TEXT NOT NULL DEFAULT '', attrs TEXT NOT NULL DEFAULT '{}', descr TEXT NOT NULL DEFAULT '',
     lat REAL, lng REAL, has_photo INTEGER NOT NULL DEFAULT 0, sold INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS items_geo ON items(lat, lng)`,
  `CREATE INDEX IF NOT EXISTS items_user ON items(user_id, ts)`,
  `CREATE INDEX IF NOT EXISTS items_ts ON items(ts)`,
  `CREATE TABLE IF NOT EXISTS photos (item_id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map(q => env.DB.prepare(q)));
  schemaReady = true;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,X-Init-Data',
  'Access-Control-Max-Age': '86400',
};
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra } });
const fail = (status, error) => json({ ok: false, error }, status);

// ---- Telegram Mini App sign-in check (initData signed with the bot token) ----
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? new TextEncoder().encode(key) : key,
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
}
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
async function telegramUser(request, env) {
  const initData = request.headers.get('X-Init-Data') || '';
  if (!initData || !env.BOT_TOKEN) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash'); if (!hash) return null;
  p.delete('hash');
  const check = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac('WebAppData', env.BOT_TOKEN);
  if (hex(await hmac(secret, check)) !== hash) return null;
  const age = Date.now() / 1000 - Number(p.get('auth_date') || 0);
  if (!(age < AUTH_MAX_AGE)) return null;
  try { const u = JSON.parse(p.get('user') || 'null'); return u && u.id ? u : null; } catch { return null; }
}

// ---- helpers ----
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
const round3 = x => Math.round(Number(x) * 1000) / 1000;
const okCoord = (la, lo) => Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180;
function publicItem(r) {
  let attrs = {}; try { attrs = JSON.parse(r.attrs || '{}'); } catch {}
  return { id: r.id, type: r.type, title: r.title, price: r.price, neg: !!r.neg, cat: r.cat, sub: r.sub, attrs,
           desc: r.descr, lat: r.lat, lng: r.lng, photo: r.has_photo ? `/api/photo/${r.id}` : null,
           seller: r.user_name || '', sold: !!r.sold, ts: r.ts };
}
function newId() {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return Date.now().toString(36) + hex(b);
}

// ---- handlers ----
async function listItems(url, env) {
  const lat = parseFloat(url.searchParams.get('lat')), lng = parseFloat(url.searchParams.get('lng'));
  const cat = url.searchParams.get('cat');
  const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') || '300', 10)));
  const where = ['sold = 0'], args = [];
  if (okCoord(lat, lng)) {               // about 110 km around the user
    where.push('lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?');
    args.push(lat - 1, lat + 1, lng - 1.3, lng + 1.3);
  }
  if (cat && CATS.includes(cat)) { where.push('cat = ?'); args.push(cat); }
  const { results } = await env.DB.prepare(
    `SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY ts DESC LIMIT ${limit}`).bind(...args).all();
  return json({ ok: true, items: results.map(publicItem) }, 200, { 'Cache-Control': 'public, max-age=15' });
}

async function createItem(request, env, user) {
  let b; try { b = await request.json(); } catch { return fail(400, 'bad_json'); }
  const type = b.type === 'buy' ? 'buy' : 'sell';
  const title = str(b.title, 120);
  const cat = String(b.cat || '');
  const sub = str(b.sub, 30).replace(/[^a-z]/g, '');
  if (!title) return fail(400, 'need_title');
  if (!CATS.includes(cat)) return fail(400, 'bad_cat');
  const price = Math.max(0, Math.min(1e13, Math.round(Number(b.price) || 0)));
  const neg = b.neg ? 1 : 0;
  if (type === 'sell' && price <= 0 && !neg && cat !== 'free' && cat !== 'swap') return fail(400, 'need_price');
  const attrs = {};
  if (b.attrs && typeof b.attrs === 'object') for (const [k, v] of Object.entries(b.attrs).slice(0, 12))
    if (/^[a-z_]{1,20}$/.test(k)) { const s = str(v, 40); if (s) attrs[k] = s; }
  const descr = str(b.desc, 1000);
  const lat = round3(b.lat), lng = round3(b.lng);
  const hasLoc = okCoord(lat, lng);
  let photo = null;
  if (type === 'sell' && typeof b.photo === 'string' && b.photo) {
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.photo)) return fail(400, 'bad_photo');
    if (b.photo.length > MAX_PHOTO) return fail(413, 'photo_too_big');
    photo = b.photo;
  }
  const since = Date.now() - 24 * 3600 * 1000;
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS n FROM items WHERE user_id = ? AND ts > ?').bind(user.id, since).first('n');
  if (cnt >= MAX_POSTS_PER_DAY) return fail(429, 'too_many');

  const id = newId(), ts = Date.now();
  const name = str([user.first_name, user.last_name].filter(Boolean).join(' '), 60);
  const stmts = [env.DB.prepare(
    `INSERT INTO items (id,user_id,user_name,type,title,price,neg,cat,sub,attrs,descr,lat,lng,has_photo,sold,ts)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)`).bind(
      id, user.id, name, type, title, price, neg, cat, sub, JSON.stringify(attrs), descr,
      hasLoc ? lat : null, hasLoc ? lng : null, photo ? 1 : 0, ts)];
  if (photo) stmts.push(env.DB.prepare('INSERT INTO photos (item_id, data) VALUES (?, ?)').bind(id, photo));
  await env.DB.batch(stmts);
  const row = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first();
  return json({ ok: true, item: publicItem(row) }, 201);
}

async function getPhoto(id, env) {
  const r = await env.DB.prepare('SELECT data FROM photos WHERE item_id = ?').bind(id).first();
  if (!r) return new Response('not found', { status: 404, headers: CORS });
  const m = /^data:(image\/[a-z]+);base64,(.*)$/.exec(r.data);
  if (!m) return new Response('bad', { status: 500, headers: CORS });
  const bytes = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
  return new Response(bytes, { headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=604800, immutable', ...CORS } });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    try {
      await ensureSchema(env);
      if (path === '' || path === '/api' || path === '/api/health')
        return json({ ok: true, service: 'bozor24-api', auth: !!env.BOT_TOKEN });

      if (request.method === 'GET' && path === '/api/items') return listItems(url, env);

      let m;
      if (request.method === 'GET' && (m = /^\/api\/photo\/([a-z0-9]+)$/.exec(path))) return getPhoto(m[1], env);
      if (request.method === 'GET' && (m = /^\/api\/items\/([a-z0-9]+)$/.exec(path))) {
        const r = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(m[1]).first();
        return r ? json({ ok: true, item: publicItem(r) }) : fail(404, 'not_found');
      }

      // Everything below needs a signed-in Telegram user.
      const user = await telegramUser(request, env);
      if (!user) return fail(401, env.BOT_TOKEN ? 'not_signed_in' : 'server_not_ready');

      if (request.method === 'GET' && path === '/api/mine') {
        const { results } = await env.DB.prepare('SELECT * FROM items WHERE user_id = ? ORDER BY ts DESC LIMIT 200').bind(user.id).all();
        return json({ ok: true, items: results.map(publicItem) });
      }
      if (request.method === 'POST' && path === '/api/items') return createItem(request, env, user);

      if ((m = /^\/api\/items\/([a-z0-9]+)$/.exec(path)) && (request.method === 'PATCH' || request.method === 'DELETE')) {
        const owner = await env.DB.prepare('SELECT user_id FROM items WHERE id = ?').bind(m[1]).first('user_id');
        if (owner == null) return fail(404, 'not_found');
        if (owner !== user.id) return fail(403, 'not_yours');
        if (request.method === 'DELETE') {
          await env.DB.batch([env.DB.prepare('DELETE FROM items WHERE id = ?').bind(m[1]),
                              env.DB.prepare('DELETE FROM photos WHERE item_id = ?').bind(m[1])]);
          return json({ ok: true });
        }
        let b = {}; try { b = await request.json(); } catch {}
        await env.DB.prepare('UPDATE items SET sold = ? WHERE id = ?').bind(b.sold ? 1 : 0, m[1]).run();
        return json({ ok: true });
      }
      return fail(404, 'not_found');
    } catch (e) {
      console.error(e);
      return fail(500, 'server_error');
    }
  },
};
