/* mnzr service worker: realtime relay + Google sign-in / cloud saves.
   Rooms: one Durable Object per room name. Each player holds one WebSocket to its room.
   The room keeps every peer's latest presence and forwards emits to the other peers; it has no game logic.
   Wire format (JSON text frames):
      client -> relay  {k:'p', p:{...}}            replace my presence
                       {k:'e', t:'state', d:{...}}  emit on a topic
      relay -> client  {k:'hi', you, peers:[{peer,p}]}   sent once on connect
                       {k:'p', peer, p}                  a peer's presence changed (or it joined)
                       {k:'x', peer}                     a peer left
                       {k:'e', t, peer, d}               an emit from another peer
   Accounts: /auth/google starts a PKCE flow, /auth/callback finishes it and redirects to the game with a
   bearer token in the URL fragment. /auth/me, /auth/logout and /api/save use that token. PUT /api/save with `base`
   (the `at` the client last saw) is refused with 409 if another device saved since. Saves are opaque
   JSON snapshots keyed by Google `sub`; the worker never reads or validates game progression. */
const MAX_MSG = 4096 + 64;          /* the game keeps payloads under 4 KiB, same as the claude.ai room */
const MAX_PEERS = 16;
const RATE = 60;                    /* frames a second per socket before the relay starts dropping */
/* Only the game's own pages. Vercel previews are limited to this project's deployments (mnzr-<hash>-c0nques7s-projects,
   mnzr-git-<branch>-c0nques7s-projects): any *.vercel.app would let anyone's Vercel site receive a player's sign-in token. */
const ORIGINS = [/^https:\/\/(www\.)?mnzr\.lol$/, /^https:\/\/mnzr(-[a-z0-9-]+)?-c0nques7s-projects\.vercel\.app$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const NAME = /^[a-z0-9-]{1,64}$/;
const PEER = /^[a-z0-9]{4,24}$/;
const SESSION_TTL = 30 * 86400;     /* 30 days, refreshed by signing in again */
const OAUTH_TTL = 600;              /* state/challenge records expire in 10 minutes */
const MAX_SAVE = 512 * 1024;        /* a progression snapshot should be a few KB */
/* Accounts that see the developer tools (Sandbox, Unlock everything) on mnzr.lol: SHA-256 of the lowercased
   Google email, so the address itself is not in the public repo. A DEV_EMAILS var/secret (comma separated) adds more. */
const DEV_HASHES = ['f39a817aa29567b9439707ecfd40db8ad2555ff8faf1963876b0945e7e5fc0a0'];
async function isDev(env, s) {
  const email = String(s.email || '').trim().toLowerCase();
  if (!email || s.ev === false) return false;
  if (String(env.DEV_EMAILS || '').toLowerCase().split(',').map(x => x.trim()).includes(email)) return true;
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email)))].map(b => b.toString(16).padStart(2, '0')).join('');
  return DEV_HASHES.includes(h);
}

const b64u = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const token = n => b64u(crypto.getRandomValues(new Uint8Array(n)));
const originOK = o => ORIGINS.some(r => r.test(o || ''));
function headers(req, extra) {
  const o = req.headers.get('Origin') || '';
  return Object.assign({
    'access-control-allow-origin': originOK(o) ? o : 'null',
    'access-control-allow-headers': 'authorization,content-type',
    'access-control-allow-methods': 'GET,POST,PUT,OPTIONS',
    vary: 'Origin'
  }, extra || {});
}
const json = (req, body, status) => new Response(JSON.stringify(body), { status: status || 200, headers: headers(req, { 'content-type': 'application/json' }) });
const fail = (req, msg, status) => json(req, { error: msg }, status || 400);

function configured(env, req) {
  if (!env.SESSIONS || !env.SAVES || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET)
    return fail(req, 'cloud saves are not configured on this worker', 503);
  return null;
}
async function session(req, env) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,80})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  const raw = await env.SESSIONS.get('s:' + m[1]);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    if (!(s.exp > Date.now())) { await env.SESSIONS.delete('s:' + m[1]); return null; }
    return { bearer: m[1], sub: s.sub, email: s.email, name: s.name, pic: s.pic, ev: s.ev };
  } catch (e) { return null; }
}

/* Google OAuth 2.0 with PKCE. This confidential client generates the verifier and keeps it in KV with the
   random state; Google only ever sees the SHA-256 challenge. The state is deleted on first use. */
async function accounts(req, env, url) {
  const p = url.pathname, method = req.method;
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: headers(req, { 'access-control-max-age': '86400' }) });
  const notReady = configured(env, req);
  if (notReady) return notReady;

  if (p === '/auth/google' && method === 'GET') {
    const app = url.searchParams.get('app') || env.APP_ORIGIN || '';
    const state = url.searchParams.get('state') || '';
    if (!originOK(app)) return fail(req, 'app origin not allowed', 403);
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(state)) return fail(req, 'bad oauth request');
    const verifier = token(32);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = b64u(digest);
    await env.SESSIONS.put('o:' + state, JSON.stringify({ app: app.replace(/\/$/, ''), verifier, at: Date.now() }), { expirationTtl: OAUTH_TTL });
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: url.origin + '/auth/callback',
      scope: 'openid email profile',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      access_type: 'online',
      prompt: 'select_account'
    });
    return new Response(null, { status: 302, headers: { location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q.toString() } });
  }

  if (p === '/auth/callback' && method === 'GET') {
    const state = url.searchParams.get('state') || '', code = url.searchParams.get('code') || '';
    const raw = state && await env.SESSIONS.get('o:' + state);
    if (!raw) return fail(req, 'unknown or expired sign-in', 400);
    const o = JSON.parse(raw);
    await env.SESSIONS.delete('o:' + state);
    if (!code) return fail(req, 'sign-in was cancelled', 400);
    try {
      const tr = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
          redirect_uri: url.origin + '/auth/callback', grant_type: 'authorization_code',
          code_verifier: o.verifier
        }).toString()
      });
      if (!tr.ok) return fail(req, 'Google rejected the sign-in code', 502);
      const tok = await tr.json();
      const ir = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(tok.id_token || ''));
      if (!ir.ok) return fail(req, 'Google identity check failed', 502);
      const info = await ir.json();
      if (info.aud !== env.GOOGLE_CLIENT_ID || !/^https:\/\/accounts\.google\.com$/.test(info.iss || '')) return fail(req, 'wrong token audience', 401);
      if (!info.sub) return fail(req, 'no Google account in token', 401);
      const bearer = token(32);
      const profile = {
        sub: info.sub, email: info.email || '', ev: info.email_verified === true || info.email_verified === 'true',
        name: info.name || info.email || 'Player',
        pic: info.picture || '', iat: Date.now(), exp: Date.now() + SESSION_TTL * 1000
      };
      await env.SESSIONS.put('s:' + bearer, JSON.stringify(profile), { expirationTtl: SESSION_TTL });
      return new Response(null, { status: 302, headers: { location: o.app + '/#auth=' + bearer + '&state=' + encodeURIComponent(state) } });
    } catch (e) { return fail(req, 'sign-in failed: ' + (e && e.message || 'unknown'), 502); }
  }

  /* leaderboards: anyone can read a board (a signed-in reader also gets their own rank and the Friends tab);
     posting needs a session. The Social hub stores them, because it owns friend codes, names and friends lists. */
  if (p === '/api/lb' && method === 'GET') {
    const b = url.searchParams.get('b') || '', s0 = await session(req, env);
    return hubLb(req, env, 'get', { b, sub: s0 ? s0.sub : '' });
  }
  const s = await session(req, env);
  if (!s) return fail(req, 'sign in required', 401);
  if (p === '/api/lb' && method === 'POST') {
    let body; try { body = await req.json(); } catch (e) { return fail(req, 'bad json'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(req, 'bad score');
    return hubLb(req, env, 'post', Object.assign({}, body, { sub: s.sub }));
  }

  if (p === '/auth/me' && method === 'GET')
    return json(req, { sub: s.sub, email: s.email, name: s.name, pic: s.pic, dev: await isDev(env, s) });
  if (p === '/auth/logout' && method === 'POST') {
    await env.SESSIONS.delete('s:' + s.bearer);
    return json(req, { ok: true });
  }
  if (p === '/api/save' && method === 'GET') {
    const raw = await env.SAVES.get('u:' + s.sub);
    return json(req, raw ? JSON.parse(raw) : { v: 1, at: null, save: null });
  }
  if (p === '/api/save' && method === 'PUT') {
    let body;
    try { body = await req.json(); } catch (e) { return fail(req, 'bad json'); }
    if (!body || body.v !== 1 || !body.save || typeof body.save !== 'object' || Array.isArray(body.save))
      return fail(req, 'bad save');
    if (JSON.stringify(body.save).length > MAX_SAVE) return fail(req, 'save too large', 413);
    /* optimistic concurrency: a client sends base = the `at` of the cloud save it last saw (null if it saw none).
       If another device uploaded since, refuse with 409 and the current save so the client can ask which to keep. */
    if ('base' in body) {
      const raw = await env.SAVES.get('u:' + s.sub), cur = raw ? JSON.parse(raw) : null, curAt = cur && cur.at || null;
      if (curAt !== (body.base || null)) return json(req, { error: 'cloud save changed on another device', conflict: true, at: curAt, save: cur && cur.save || null }, 409);
    }
    const out = { v: 1, at: new Date().toISOString(), save: body.save };
    await env.SAVES.put('u:' + s.sub, JSON.stringify(out));
    return json(req, { ok: true, at: out.at });
  }
  return fail(req, 'not found', 404);
}

async function hubLb(req, env, op, body) {
  if (!env.SOCIAL) return fail(req, 'leaderboards are not configured on this worker', 503);
  const r = await env.SOCIAL.get(env.SOCIAL.idFromName('hub')).fetch(new Request('https://hub/lb/' + op, { method: 'POST', body: JSON.stringify(body) }));
  const d = await r.json().catch(() => ({ error: 'hub error' }));
  return json(req, d, r.status);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/health') return new Response('mnzr relay ok\n', { headers: { 'content-type': 'text/plain' } });
    if (url.pathname.startsWith('/auth/') || url.pathname.startsWith('/api/')) return accounts(req, env, url);
    if (url.pathname === '/social') {
      if (!originOK(req.headers.get('Origin'))) return new Response('origin not allowed', { status: 403 });
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
      if (!env.SOCIAL) return new Response('social hub not configured', { status: 503 });
      return env.SOCIAL.get(env.SOCIAL.idFromName('hub')).fetch(req);
    }
    const m = url.pathname.match(/^\/room\/([^/]+)$/);
    if (!m) return new Response('not found', { status: 404 });
    const origin = req.headers.get('Origin') || '';
    if (!ORIGINS.some(r => r.test(origin))) return new Response('origin not allowed', { status: 403 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const name = decodeURIComponent(m[1]).toLowerCase();
    const peer = url.searchParams.get('peer') || '';
    if (!NAME.test(name) || !PEER.test(peer)) return new Response('bad room or peer', { status: 400 });
    const stub = env.ROOMS.get(env.ROOMS.idFromName(name));
    return stub.fetch(req);
  }
};

export class Room {
  constructor(state) { this.state = state; this.rate = new Map(); }

  async fetch(req) {
    const peer = new URL(req.url).searchParams.get('peer');
    const live = this.state.getWebSockets();
    /* the same peer reconnecting replaces its old socket and keeps its presence */
    let presence = {};
    for (const ws of live) { const a = ws.deserializeAttachment(); if (a && a.peer === peer) { presence = a.p || {}; a.gone = 1; ws.serializeAttachment(a); try { ws.close(4000, 'replaced'); } catch (e) {} } }
    if (live.filter(ws => { const a = ws.deserializeAttachment(); return a && !a.gone; }).length >= MAX_PEERS) return new Response('room full', { status: 429 });
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ peer, p: presence });
    const peers = [];
    for (const ws of this.state.getWebSockets()) { if (ws === server) continue; const a = ws.deserializeAttachment(); if (a && !a.gone) peers.push({ peer: a.peer, p: a.p || {} }); }
    server.send(JSON.stringify({ k: 'hi', you: peer, peers }));
    this.broadcast({ k: 'p', peer, p: presence }, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(msg, except) {
    const s = typeof msg === 'string' ? msg : JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) { if (ws === except) continue; const a = ws.deserializeAttachment(); if (!a || a.gone) continue; try { ws.send(s); } catch (e) {} }
  }

  allow(ws) {
    const now = Date.now(); let r = this.rate.get(ws);
    if (!r || now - r.t >= 1000) { r = { t: now, n: 0 }; this.rate.set(ws, r); }
    return ++r.n <= RATE;
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_MSG) return;
    if (!this.allow(ws)) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const a = ws.deserializeAttachment(); if (!a || a.gone) return;
    if (m.k === 'p' && m.p && typeof m.p === 'object') { a.p = m.p; ws.serializeAttachment(a); this.broadcast({ k: 'p', peer: a.peer, p: m.p }, ws); }
    else if (m.k === 'e' && typeof m.t === 'string' && m.t.length <= 32) this.broadcast({ k: 'e', t: m.t, peer: a.peer, d: m.d }, ws);
  }

  gone(ws) {
    this.rate.delete(ws);
    const a = ws.deserializeAttachment(); if (!a) return;
    const replaced = a.gone; a.gone = 1; try { ws.serializeAttachment(a); } catch (e) {}
    if (!replaced) this.broadcast({ k: 'x', peer: a.peer }, ws);
  }
  async webSocketClose(ws) { this.gone(ws); try { ws.close(1000, 'bye'); } catch (e) {} }
  async webSocketError(ws) { this.gone(ws); }
}

/* ---------- Social hub: who is online, friends, visibility, match invites ----------
   One Durable Object ("hub") holds a WebSocket from every open game page. A page says hello with its sign-in token
   (signed-in player, has a friend code and a friends list kept in this object's storage) or as a guest (no friends,
   gone when the page closes). Players are named to each other only by their public id: the friend code for accounts,
   a per-connection "g…" id for guests. Google ids and emails never leave the server.
   Visibility (per account, a guest picks public or private): pub = anyone online sees you and can invite you or join
   your lobby; fr = only friends; priv = nobody (you show as offline and can't be invited, but you can still invite).
   Wire format (JSON text):
     client -> hub  {k:'hello', t?:token, n:name, v?:vis(guest)}   first message
                    {k:'st', st:'menu'|'solo'|'lobby'|'match', m:mode, c:matchCode, p:players}
                    {k:'name', n} {k:'vis', v} {k:'freq', to:codeOrId} {k:'facc'|'fdec'|'fcan'|'frem', id}
                    {k:'inv', to:id, c, m} {k:'invd', to:id}
     hub -> client  {k:'me', id, code, guest, vis, n}
                    {k:'list', on:[row], fr:[row], in:[{id,n}], out:[{id,n}]}   row = {id,n,st,m,c,p,g,f,on}
                    {k:'inv', from:{id,n}, c, m}  {k:'note', t, e?}  {k:'freq', from:{id,n}} */
const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const VIS = ['pub', 'fr', 'priv'];
const STS = ['menu', 'solo', 'lobby', 'match'];
const MAX_FRIENDS = 200, MAX_PENDING = 50, MAX_LIST = 60, SOC_RATE = 20;
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const STRANK = { match: 3, lobby: 2, solo: 1, menu: 0 };

/* ---------- Leaderboards (kept in the Social hub's SQLite storage) ----------
   Boards: end0..end3 Endless best stage per Rumble difficulty (Easy..Brutal; w = waves cleared breaks ties), kh_<layout>
   fastest kill house time in seconds (lower is better), lvl total XP. One row per account per board, keyed by friend code;
   only a better score replaces it. The game is client-authoritative, so these are sanity checks, not proof: impossible
   values are refused, XP can't grow faster than play allows, and each account can post a few times a minute. */
const LB_KH = { shoot: 35, cells: 42, hall: 45, pit: 48, maze: 44 }; /* gold times, same as KH_LAYOUTS in index.html */
const LB_TOP = 50, LB_KH_MIN = 0.22 /* of gold: well under a scripted perfect clear */, LB_XP_RATE = 40 /* XP a second */, LB_XP_BURST = 20000;
function lbSpec(b) {
  if (/^end[0-3]$/.test(b)) return { k: 'end', asc: false };
  const m = /^kh_([a-z]{2,12})$/.exec(b);
  if (m && LB_KH[m[1]]) return { k: 'kh', asc: true, g: LB_KH[m[1]] };
  if (b === 'lvl') return { k: 'lvl', asc: false };
  return null;
}
const lbErr = (e, status) => new Response(JSON.stringify({ error: e }), { status: status || 400, headers: { 'content-type': 'application/json' } });
const lbOk = o => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });

export class Social {
  constructor(state, env) {
    this.state = state; this.env = env; this.rate = new Map(); this.inv = new Map(); this.timer = 0; this.lbRate = new Map();
    this.sql = state.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS lb (b TEXT NOT NULL, id TEXT NOT NULL, v REAL NOT NULL, w REAL NOT NULL DEFAULT 0, n TEXT NOT NULL, x TEXT NOT NULL DEFAULT \'{}\', at INTEGER NOT NULL, PRIMARY KEY (b, id))');
    this.sql.exec('CREATE INDEX IF NOT EXISTS lb_bv ON lb (b, v)');
  }

  /* the friend code for a Google account, made on first use (the same record a hello creates) */
  async codeFor(sub, n) {
    let code = await this.state.storage.get('s:' + sub), u = code && await this.user(code);
    if (!u) { code = await this.newCode(); u = { n: clean(n, 16) || 'Player', vis: 'pub', fr: [], in: [], out: [] }; await this.state.storage.put('s:' + sub, code); await this.putUser(code, u); }
    return { code, u };
  }
  lbRows(b, sp, where, args) {
    const ord = sp.asc ? 'v ASC' : 'v DESC';
    return this.sql.exec(`SELECT id, n, v, w, x, at FROM lb WHERE b = ? ${where || ''} ORDER BY ${ord}, w DESC, at ASC LIMIT ${LB_TOP + 1}`, b, ...(args || [])).toArray();
  }
  lbRank(b, sp, row) {
    const better = sp.asc ? 'v < ?' : 'v > ?';
    const c = this.sql.exec(`SELECT COUNT(*) AS c FROM lb WHERE b = ? AND (${better} OR (v = ? AND (w > ? OR (w = ? AND at < ?))))`, b, row.v, row.v, row.w, row.w, row.at).one();
    return (c.c | 0) + 1;
  }
  lbOut(r, rank, me, fr) {
    let x = {}; try { x = JSON.parse(r.x || '{}'); } catch (e) {}
    const o = { r: rank, n: r.n, v: r.v, w: r.w, x, at: r.at };
    if (r.id === me) o.me = 1; else if (fr && fr.includes(r.id)) o.f = 1;
    return o;
  }

  async lbGet(q) {
    const b = String(q.b || ''), sp = lbSpec(b);
    if (!sp) return lbErr('unknown board');
    let me = '', fr = [];
    if (q.sub) { me = (await this.state.storage.get('s:' + q.sub)) || ''; const u = me && await this.user(me); fr = (u && u.fr) || []; }
    const top = this.lbRows(b, sp).slice(0, LB_TOP).map((r, i) => this.lbOut(r, i + 1, me, fr));
    const total = this.sql.exec('SELECT COUNT(*) AS c FROM lb WHERE b = ?', b).one().c | 0;
    let mine = null, friends = null;
    if (me) {
      const r = this.sql.exec('SELECT id, n, v, w, x, at FROM lb WHERE b = ? AND id = ?', b, me).toArray()[0];
      if (r) mine = this.lbOut(r, this.lbRank(b, sp, r), me, fr);
      const ids = JSON.stringify([me, ...fr]);
      friends = this.lbRows(b, sp, 'AND id IN (SELECT value FROM json_each(?))', [ids]).slice(0, LB_TOP).map(r => this.lbOut(r, this.lbRank(b, sp, r), me, fr));
    }
    return lbOk({ b, total, top, me: mine, fr: friends, signed: !!me });
  }

  async lbPost(q) {
    const b = String(q.b || ''), sp = lbSpec(b);
    if (!sp || !q.sub) return lbErr('unknown board');
    const now = Date.now(), rl = this.lbRate.get(q.sub) || { t: now, n: 0, last: {} };
    if (now - rl.t > 60000) { rl.t = now; rl.n = 0; }
    if (++rl.n > 30 || now - (rl.last[b] || 0) < 2000) { this.lbRate.set(q.sub, rl); return lbErr('too many scores, slow down', 429); }
    rl.last[b] = now; this.lbRate.set(q.sub, rl); if (this.lbRate.size > 5000) this.lbRate.clear();
    const v = +q.v, w = Math.max(0, Math.floor(+q.w || 0)), d = +q.d || 0;
    if (!Number.isFinite(v)) return lbErr('bad score');
    let x = {};
    if (sp.k === 'kh') {
      if (v < sp.g * LB_KH_MIN || v > 900) return lbErr('time out of range');
      if (d && d + 1 < v - 60) return lbErr('time out of range'); /* penalties add at most a minute or so on top of the clock */
      const g = clean(q.x && q.x.w, 12).replace(/[^a-z0-9]/g, ''), ns = Math.max(0, Math.min(99, (q.x && q.x.ns) | 0));
      x = { w: g, ns };
    } else if (sp.k === 'end') {
      if (!Number.isInteger(v) || v < 1 || v > 500 || w > v * 4 + 4) return lbErr('stage out of range');
      if (d < (v - 1) * 40) return lbErr('run too short for that stage');
      x = { k: Math.max(0, Math.min(1e5, (q.x && q.x.k) | 0)), p: Math.max(1, Math.min(4, (q.x && q.x.p) | 0 || 1)) };
    } else {
      if (!Number.isInteger(v) || v < 0 || v > 5e7) return lbErr('bad XP');
    }
    const { code, u } = await this.codeFor(q.sub, q.n);
    const n = clean(q.n, 16) || u.n || 'Player';
    if (u.n !== n) { u.n = n; await this.putUser(code, u); }
    this.sql.exec('UPDATE lb SET n = ? WHERE id = ?', n, code);
    const old = this.sql.exec('SELECT v, w, at FROM lb WHERE b = ? AND id = ?', b, code).toArray()[0];
    if (sp.k === 'lvl' && (old ? v - old.v > LB_XP_BURST + LB_XP_RATE * (now - old.at) / 1000 : v > 3e6)) return lbErr('XP grew faster than play allows');
    const better = !old || (sp.asc ? v < old.v : v > old.v) || (v === old.v && w > old.w);
    if (better) this.sql.exec('INSERT OR REPLACE INTO lb (b, id, v, w, n, x, at) VALUES (?, ?, ?, ?, ?, ?, ?)', b, code, v, w, n, JSON.stringify(x), now);
    else if (sp.k === 'lvl') this.sql.exec('UPDATE lb SET at = ? WHERE b = ? AND id = ?', now, b, code); /* XP rate is measured from the last post */
    const r = this.sql.exec('SELECT id, n, v, w, x, at FROM lb WHERE b = ? AND id = ?', b, code).toArray()[0];
    return lbOk({ ok: true, best: better, me: this.lbOut(r, this.lbRank(b, sp, r), code, u.fr) });
  }

  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/lb/get' || path === '/lb/post') {
      let q; try { q = await req.json(); } catch (e) { return lbErr('bad json'); }
      return path === '/lb/get' ? this.lbGet(q || {}) : this.lbPost(q || {});
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ id: '' });
    return new Response(null, { status: 101, webSocket: client });
  }

  async user(code) { return code ? (await this.state.storage.get('u:' + code)) || null : null; }
  async putUser(code, u) { await this.state.storage.put('u:' + code, u); }
  async newCode() {
    for (;;) {
      const b = crypto.getRandomValues(new Uint8Array(6));
      const c = [...b].map(x => CODE_ABC[x % CODE_ABC.length]).join('');
      if (!(await this.state.storage.get('u:' + c))) return c;
    }
  }
  sockets() {
    const out = [];
    for (const ws of this.state.getWebSockets()) { const a = ws.deserializeAttachment(); if (a && a.id) out.push([ws, a]); }
    return out;
  }
  /* one entry per player: the page with the busiest status wins when a player has several tabs open */
  online() {
    const m = new Map();
    for (const [, a] of this.sockets()) { const o = m.get(a.id); if (!o || (STRANK[a.st] || 0) > (STRANK[o.st] || 0)) m.set(a.id, a); }
    return m;
  }
  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch (e) {} }
  sendTo(id, o) { for (const [ws, a] of this.sockets()) if (a.id === id) this.send(ws, o); }
  /* can viewer v (id, friends list) see / invite / join target a? */
  sees(v, vf, a, af) {
    if (!a || a.id === v) return false;
    if (a.vis === 'pub') return true;
    if (a.vis === 'fr') return !!(af && af.includes(v)) && !!(vf && vf.includes(a.id));
    return false;
  }
  dirty() { if (!this.timer) this.timer = setTimeout(() => { this.timer = 0; this.pushAll().catch(() => {}); }, 250); }

  async pushAll() {
    const on = this.online(), recs = new Map();
    for (const id of on.keys()) if (!on.get(id).g) recs.set(id, await this.user(id));
    const fr = id => (recs.get(id) || {}).fr || [];
    const row = (a, f) => {
      const r = { id: a.id, n: a.n, st: a.st || 'menu', m: a.m || '', g: a.g ? 1 : 0, f: f ? 1 : 0, on: 1 };
      if ((a.st === 'lobby' || a.st === 'match') && a.c) { r.c = a.c; r.p = a.p | 0; }
      return r;
    };
    for (const [ws, me] of this.sockets()) {
      const mf = me.g ? [] : fr(me.id), list = [], fl = [];
      for (const [id, a] of on) {
        if (id === me.id || !this.sees(me.id, mf, a, a.g ? [] : fr(id))) continue;
        list.push(row(a, mf.includes(id)));
      }
      list.sort((x, y) => (y.f - x.f) || (STRANK[y.st] - STRANK[x.st]) || x.n.localeCompare(y.n));
      let rec = null, ins = [], outs = [];
      if (!me.g) {
        rec = recs.get(me.id) || await this.user(me.id);
        for (const id of (rec && rec.fr) || []) {
          const a = on.get(id), u = a ? null : await this.user(id);
          if (a && this.sees(me.id, mf, a, fr(id))) fl.push(row(a, 1));
          else fl.push({ id, n: a ? a.n : (u && u.n) || 'Player', f: 1, on: 0 });
        }
        fl.sort((x, y) => (y.on - x.on) || x.n.localeCompare(y.n));
        const nm = async id => { const a = on.get(id); if (a) return a.n; const u = await this.user(id); return (u && u.n) || 'Player'; };
        for (const id of (rec && rec.in) || []) ins.push({ id, n: await nm(id) });
        for (const id of (rec && rec.out) || []) outs.push({ id, n: await nm(id) });
      }
      this.send(ws, { k: 'list', on: list.slice(0, MAX_LIST), total: list.length, fr: fl, in: ins, out: outs });
    }
  }

  allow(ws) {
    const now = Date.now(); let r = this.rate.get(ws);
    if (!r || now - r.t >= 1000) { r = { t: now, n: 0 }; this.rate.set(ws, r); }
    return ++r.n <= SOC_RATE;
  }
  /* write a field onto every socket of a player (vis, name) so the online list stays consistent */
  setAll(id, o) { for (const [ws, a] of this.sockets()) if (a.id === id) { Object.assign(a, o); ws.serializeAttachment(a); } }

  async hello(ws, m) {
    const n = clean(m.n, 16) || 'Player';
    const t = typeof m.t === 'string' && /^[A-Za-z0-9_-]{20,80}$/.test(m.t) ? m.t : '';
    let s = null;
    if (t && this.env.SESSIONS) {
      try { const raw = await this.env.SESSIONS.get('s:' + t); if (raw) { const o = JSON.parse(raw); if (o.exp > Date.now() && o.sub) s = o; } } catch (e) {}
    }
    if (t && !s) this.send(ws, { k: 'note', t: 'Your sign-in expired. Playing as a guest.', e: 'auth' });
    let a;
    if (s) {
      let code = await this.state.storage.get('s:' + s.sub);
      let u = code && await this.user(code);
      if (!u) { code = await this.newCode(); u = { n, vis: 'pub', fr: [], in: [], out: [] }; await this.state.storage.put('s:' + s.sub, code); }
      if (u.n !== n) { u.n = n; this.sql.exec('UPDATE lb SET n = ? WHERE id = ?', n, code); }
      await this.putUser(code, u);
      a = { id: code, g: 0, n, vis: VIS.includes(u.vis) ? u.vis : 'pub', st: 'menu' };
    } else {
      const b = crypto.getRandomValues(new Uint8Array(6));
      a = { id: 'g' + [...b].map(x => CODE_ABC[x % CODE_ABC.length]).join('').toLowerCase(), g: 1, n, vis: m.v === 'priv' ? 'priv' : 'pub', st: 'menu' };
    }
    ws.serializeAttachment(a);
    this.setAll(a.id, { n: a.n, vis: a.vis });
    this.send(ws, { k: 'me', id: a.id, code: a.g ? '' : a.id, guest: !!a.g, vis: a.vis, n: a.n });
    this.dirty();
  }

  /* resolve what a client typed or clicked: a friend code (any case, spaces/dashes ignored) */
  async target(raw) { const c = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); if (!/^[A-Z0-9]{6}$/.test(c)) return null; return (await this.user(c)) ? c : null; }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 2048 || !this.allow(ws)) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.k !== 'string') return;
    const a = ws.deserializeAttachment() || {};
    if (m.k === 'hello') { if (!a.id) await this.hello(ws, m); return; }
    if (!a.id) return;
    const note = (t, e) => this.send(ws, { k: 'note', t, e });
    if (m.k === 'st') {
      a.st = STS.includes(m.st) ? m.st : 'menu';
      a.m = clean(m.m, 8).replace(/[^a-z0-9]/g, '');
      a.c = (a.st === 'lobby' || a.st === 'match') ? clean(m.c, 40).toLowerCase().replace(/[^a-z0-9]/g, '') : '';
      a.p = Math.max(0, Math.min(16, m.p | 0));
      ws.serializeAttachment(a); this.dirty(); return;
    }
    if (m.k === 'name') {
      const n = clean(m.n, 16) || 'Player'; this.setAll(a.id, { n });
      if (!a.g) { const u = await this.user(a.id); if (u) { u.n = n; await this.putUser(a.id, u); } this.sql.exec('UPDATE lb SET n = ? WHERE id = ?', n, a.id); }
      this.dirty(); return;
    }
    if (m.k === 'vis') {
      let v = VIS.includes(m.v) ? m.v : 'pub'; if (a.g && v === 'fr') v = 'priv';
      this.setAll(a.id, { vis: v });
      if (!a.g) { const u = await this.user(a.id); if (u) { u.vis = v; await this.putUser(a.id, u); } }
      this.send(ws, { k: 'me', id: a.id, code: a.g ? '' : a.id, guest: !!a.g, vis: v, n: a.n });
      this.dirty(); return;
    }
    if (m.k === 'inv' || m.k === 'invd') {
      const to = clean(m.to, 8); const on = this.online(), b = on.get(to);
      if (m.k === 'invd') { if (b) this.sendTo(to, { k: 'note', t: a.n + ' declined your invite.' }); return; }
      const mf = a.g ? [] : ((await this.user(a.id)) || {}).fr || [];
      const bf = !b || b.g ? [] : ((await this.user(to)) || {}).fr || [];
      if (!b || !this.sees(a.id, mf, b, bf)) { note("That player can't be invited right now.", 'inv'); return; }
      const c = clean(m.c, 40).toLowerCase().replace(/[^a-z0-9]/g, ''), md = clean(m.m, 8).replace(/[^a-z0-9]/g, '');
      if (!c) return;
      const key = a.id + '>' + to, last = this.inv.get(key) || 0;
      if (Date.now() - last < 4000) { note('Invite already sent.'); return; }
      this.inv.set(key, Date.now()); if (this.inv.size > 2000) this.inv.clear();
      this.sendTo(to, { k: 'inv', from: { id: a.id, n: a.n }, c, m: md });
      note('Invite sent to ' + b.n + '.'); return;
    }
    /* friends: accounts only */
    if (!/^f(req|acc|dec|can|rem)$/.test(m.k)) return;
    if (a.g) { note('Sign in with Google to add friends.', 'guest'); return; }
    const me = await this.user(a.id); if (!me) return;
    if (m.k === 'freq') {
      const to = await this.target(m.to);
      if (!to) { note('No player has that friend code.', 'code'); return; }
      if (to === a.id) { note("That's your own friend code."); return; }
      const u = await this.user(to);
      if (me.fr.includes(to)) { note('You are already friends with ' + u.n + '.'); return; }
      if (me.in.includes(to)) { m = { k: 'facc', id: to }; }
      else {
        if (me.fr.length >= MAX_FRIENDS) { note('Your friends list is full.'); return; }
        if (u.in.length >= MAX_PENDING) { note(u.n + " can't take more friend requests right now."); return; }
        if (!me.out.includes(to)) me.out.push(to);
        if (!u.in.includes(a.id)) u.in.push(a.id);
        await this.putUser(a.id, me); await this.putUser(to, u);
        this.sendTo(to, { k: 'freq', from: { id: a.id, n: a.n } });
        note('Friend request sent to ' + u.n + '.'); this.dirty(); return;
      }
    }
    const id = clean(m.id, 8).toUpperCase(), u = await this.user(id);
    if (!u) return;
    const drop = (arr, x) => { const i = arr.indexOf(x); if (i >= 0) arr.splice(i, 1); };
    if (m.k === 'facc') {
      if (!me.in.includes(id)) return;
      drop(me.in, id); drop(u.out, a.id); drop(me.out, id); drop(u.in, a.id);
      if (!me.fr.includes(id)) me.fr.push(id);
      if (!u.fr.includes(a.id)) u.fr.push(a.id);
      this.sendTo(id, { k: 'note', t: a.n + ' accepted your friend request.' });
      note('You and ' + u.n + ' are now friends.');
    } else if (m.k === 'fdec') { drop(me.in, id); drop(u.out, a.id); }
    else if (m.k === 'fcan') { drop(me.out, id); drop(u.in, a.id); }
    else if (m.k === 'frem') { drop(me.fr, id); drop(u.fr, a.id); note('Removed ' + u.n + ' from your friends.'); }
    await this.putUser(a.id, me); await this.putUser(id, u);
    this.dirty();
  }

  gone(ws) { this.rate.delete(ws); try { const a = ws.deserializeAttachment(); if (a) { a.id = ''; ws.serializeAttachment(a); } } catch (e) {} this.dirty(); }
  async webSocketClose(ws) { this.gone(ws); try { ws.close(1000, 'bye'); } catch (e) {} }
  async webSocketError(ws) { this.gone(ws); }
}
