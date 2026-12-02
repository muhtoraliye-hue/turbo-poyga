// Turbo Poyga — online server (Node.js 18+, tashqi kutubxonasiz)
// Xonalar: 4 tagacha o'yinchi. Server o'yinchilar holati va voqealarini bir-biriga uzatadi.
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 4;
const BOT_NAMES = ['Jasur', 'Malika', 'Timur', 'Dilnoza', 'Sardor'];
const CAR_COUNT = 10;
const rooms = new Map();
const clients = new Set();
let nextId = 1, lastKey = '', countTimer = null;
function onlineCount() { const ids = new Set(); for (const c of clients) if (!c.closed) ids.add(c.uid || 'c' + c.id); return ids.size; }
function playingCount() { let n = 0; for (const r of rooms.values()) if (r.state === 'play') n += r.members.size; return n; }
// --- jami / bugungi foydalanuvchilar (Upstash Redis, ixtiyoriy) ---
const KV_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, ''), KV_TOK = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const stats = { ok: false, today: 0, total: 0, day: '' }, seenToday = new Set();
const dayKey = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
async function kv(cmds) {
  if (!KV_URL || !KV_TOK) return null;
  try {
    const r = await fetch(KV_URL + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + KV_TOK, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds) });
    if (!r.ok) { console.log('KV xato', r.status); return null; }
    const j = await r.json(); return Array.isArray(j) ? j : null;
  } catch (e) { console.log('KV xato', e.message); return null; }
}
function setStats(total, today) { stats.ok = true; stats.total = +total || 0; stats.today = +today || 0; lastKey = ''; pushCount(); }
async function track(uid) {
  const d = dayKey(); if (stats.day !== d) { stats.day = d; seenToday.clear(); }
  const h = crypto.createHash('sha256').update('turbo:' + uid).digest('hex').slice(0, 24);
  if (seenToday.has(h)) return; seenToday.add(h);
  const res = await kv([['SADD', 'tp:users', h], ['SADD', 'tp:day:' + d, h], ['EXPIRE', 'tp:day:' + d, '259200'], ['SCARD', 'tp:users'], ['SCARD', 'tp:day:' + d]]);
  if (res && res[3] && res[4]) setStats(res[3].result, res[4].result);
}
(async () => { const d = dayKey(); stats.day = d; const res = await kv([['SCARD', 'tp:users'], ['SCARD', 'tp:day:' + d]]); if (res && res[0] && res[1]) setStats(res[0].result, res[1].result); })();
function countMsg() { const m = { t: 'n', on: onlineCount(), pl: playingCount() }; if (stats.ok) { m.td = stats.today; m.all = stats.total; } return m; }
function pushCount() {
  if (countTimer) return;
  countTimer = setTimeout(() => {
    countTimer = null; const m = countMsg(), key = m.on + ':' + m.pl;
    if (key + ':' + (m.td || 0) + ':' + (m.all || 0) === lastKey) return; lastKey = key + ':' + (m.td || 0) + ':' + (m.all || 0);
    const f = frame(JSON.stringify(m)); for (const c of clients) rawSend(c, f);
  }, 400);
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  res.end('Turbo Poyga server ishlayapti. Hozir o\'yinda: ' + onlineCount() + ' kishi, online jangda: ' + playingCount() + ', xonalar: ' + rooms.size +
    (stats.ok ? '. Bugun kirganlar: ' + stats.today + ', jami: ' + stats.total : '. Jami sanagich ulanmagan'));
});

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  const cl = { id: String(nextId++), sock, buf: Buffer.alloc(0), room: null, name: 'Mehmon', car: 0, paint: '#ff7a1a', alive: true, closed: false };
  sock.on('data', d => onData(cl, d));
  sock.on('close', () => drop(cl));
  sock.on('error', () => drop(cl));
  clients.add(cl);
  send(cl, { t: 'hello', id: cl.id });
  pushCount();
});

function frame(str, op = 1) {
  const p = Buffer.from(str);
  let h;
  if (p.length < 126) h = Buffer.from([0x80 | op, p.length]);
  else if (p.length < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(p.length, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
  return Buffer.concat([h, p]);
}
function rawSend(cl, buf) { if (!cl.closed) { try { cl.sock.write(buf); } catch (_) {} } }
function send(cl, obj) { rawSend(cl, frame(JSON.stringify(obj))); }

function onData(cl, d) {
  cl.buf = cl.buf.length ? Buffer.concat([cl.buf, d]) : d;
  while (cl.buf.length >= 2) {
    const b0 = cl.buf[0], b1 = cl.buf[1], op = b0 & 15, masked = (b1 & 128) !== 0;
    let len = b1 & 127, off = 2;
    if (len === 126) { if (cl.buf.length < 4) return; len = cl.buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (cl.buf.length < 10) return; len = Number(cl.buf.readBigUInt64BE(2)); off = 10; }
    if (len > 65536) { cl.sock.destroy(); return; }
    const need = off + (masked ? 4 : 0) + len;
    if (cl.buf.length < need) return;
    let payload = Buffer.from(cl.buf.subarray(off + (masked ? 4 : 0), need));
    if (masked) { const m = cl.buf.subarray(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3]; }
    cl.buf = cl.buf.subarray(need);
    cl.alive = true;
    if (op === 8) { cl.sock.end(); return; }
    if (op === 9) { rawSend(cl, frame(payload.toString(), 10)); continue; }
    if (op === 1) onMsg(cl, payload.toString());
  }
}

const clean = (s, n) => String(s == null ? '' : s).replace(/[<>]/g, '').slice(0, n);
function lobbyOf(r) {
  return { t: 'lobby', room: r.code, host: r.host, state: r.state, cfg: r.cfg,
    players: [...r.members.values()].map(c => ({ id: c.id, name: c.name, car: c.car, paint: c.paint })) };
}
function broadcast(r, obj, except) { const buf = frame(JSON.stringify(obj)); for (const c of r.members.values()) if (c !== except) rawSend(c, buf); }
function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) { let s = ''; for (let i = 0; i < 4; i++) s += A[(Math.random() * A.length) | 0]; if (!rooms.has(s)) return s; }
}
function setMe(cl, m) {
  if (m.name != null) cl.name = clean(m.name, 16) || 'Mehmon';
  if (Number.isInteger(m.car) && m.car >= 0 && m.car < CAR_COUNT) cl.car = m.car;
  if (typeof m.paint === 'string' && /^#[0-9a-fA-F]{6}$/.test(m.paint)) cl.paint = m.paint;
}
function join(cl, r, m) {
  setMe(cl, m); cl.room = r; r.members.set(cl.id, cl);
  send(cl, { t: 'joined', id: cl.id, room: r.code });
  broadcast(r, lobbyOf(r));
}
function leave(cl) {
  const r = cl.room; if (!r) return;
  r.members.delete(cl.id); cl.room = null;
  if (!r.members.size) { rooms.delete(r.code); return; }
  if (r.host === cl.id) r.host = r.members.keys().next().value;
  broadcast(r, { t: 'left', id: cl.id, host: r.host });
  broadcast(r, lobbyOf(r));
}
function drop(cl) { if (cl.closed) return; cl.closed = true; leave(cl); clients.delete(cl); try { cl.sock.destroy(); } catch (_) {} pushCount(); }

function onMsg(cl, s) {
  if (s.length > 8000) return;
  let m; try { m = JSON.parse(s); } catch (_) { return; }
  const r = cl.room;
  switch (m.t) {
    case 'ping': send(cl, { t: 'pong', at: m.at }); break;
    case 'hi': cl.uid = String(m.uid || '').slice(0, 40); send(cl, countMsg()); pushCount(); if (cl.uid) track(cl.uid); break;
    case 'create': {
      leave(cl);
      const room = { code: newCode(), host: cl.id, members: new Map(), state: 'lobby',
        cfg: { mode: 'race', map: 0, laps: 3, gad: 1, dur: 180, diff: 1, bots: 1 } };
      rooms.set(room.code, room); join(cl, room, m); break;
    }
    case 'join': {
      const room = rooms.get(clean(m.room, 8).toUpperCase());
      if (!room) return send(cl, { t: 'err', m: 'Bunday xona topilmadi' });
      if (room === r) return;
      if (room.members.size >= MAX_PLAYERS) return send(cl, { t: 'err', m: "Xona to'la (4 kishi)" });
      if (room.state === 'play') return send(cl, { t: 'err', m: "Bu xonada o'yin allaqachon boshlangan" });
      leave(cl); join(cl, room, m); break;
    }
    case 'me': if (r) { setMe(cl, m); broadcast(r, lobbyOf(r)); } break;
    case 'cfg': if (r && r.host === cl.id && r.state === 'lobby' && m.cfg) {
      const c = m.cfg, o = r.cfg;
      if (c.mode === 'race' || c.mode === 'mash') o.mode = c.mode;
      if (Number.isInteger(c.map) && c.map >= 0 && c.map < 16) o.map = c.map;
      if (Number.isInteger(c.laps) && c.laps >= 1 && c.laps <= 6) o.laps = c.laps;
      if (c.gad === 0 || c.gad === 1) o.gad = c.gad;
      if ([120, 180, 300].includes(c.dur)) o.dur = c.dur;
      if ([0, 1, 2].includes(c.diff)) o.diff = c.diff;
      if (c.bots === 0 || c.bots === 1) o.bots = c.bots;
      broadcast(r, lobbyOf(r));
    } break;
    case 'start': if (r && r.host === cl.id && r.state === 'lobby') {
      const humans = [...r.members.values()];
      if (r.cfg.bots === 0 && r.cfg.mode === 'mash' && humans.length < 2) return send(cl, { t: 'err', m: "Botsiz Motormash uchun kamida 2 o'yinchi kerak" });
      r.state = 'play';
      const roster = humans.map(c => ({ id: c.id, name: c.name, car: c.car, paint: c.paint, bot: 0 }));
      const total = r.cfg.bots === 0 ? humans.length : (r.cfg.mode === 'mash' ? 5 : 4);
      const used = new Set(humans.map(c => c.car));
      const free = [...Array(CAR_COUNT).keys()].filter(i => !used.has(i)).sort(() => Math.random() - .5);
      for (let k = 0; roster.length < total; k++) roster.push({ id: 'b' + k, name: BOT_NAMES[k], car: free[k % free.length], paint: null, bot: 1 });
      broadcast(r, { t: 'start', seed: (Math.random() * 1e9) | 0, cfg: r.cfg, roster, host: r.host });
      pushCount();
    } break;
    case 'back': if (r && r.host === cl.id) { r.state = 'lobby'; broadcast(r, { t: 'back' }); broadcast(r, lobbyOf(r)); pushCount(); } break;
    case 'leave': leave(cl); send(cl, { t: 'out' }); pushCount(); break;
    case 's': case 'e': if (r && r.state === 'play') broadcast(r, m.t === 's' ? { t: 's', c: m.c } : Object.assign(m, { from: cl.id }), cl); break;
  }
}

setInterval(() => {
  for (const c of [...clients]) {
    if (!c.alive) { drop(c); continue; }
    c.alive = false; rawSend(c, frame('', 9));
  }
}, 25000);

server.listen(PORT, () => console.log('Turbo Poyga server port ' + PORT));
