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
// --- Telegram bildirishnomalari (faqat o'yin egasiga) ---
// Render'da TG_BOT_TOKEN muhit o'zgaruvchisi bo'lishi kerak (BotFather bergan token). Token kodda saqlanmaydi.
const BOT_TOKEN = process.env.TG_BOT_TOKEN || '', TG_API = process.env.TG_API || 'https://api.telegram.org';
const GAME_URL = process.env.GAME_URL || 'https://muhtoraliye-hue.github.io/turbo-poyga/';
const OWNER_H = 'ea20726445e8e924';
const OLV = [1, 3, 5, 10, 20, 50];
const note = { chat: null, lvl: 0, lvT: 0, lastT: 0, news: [], newT: null };
function ownH(u) { let a = 0x811c9dc5, b = 5381; for (const ch of Buffer.from(u, 'utf8')) { a = Math.imul(a ^ ch, 0x01000193) >>> 0; b = (Math.imul(b, 33) ^ ch) >>> 0; } return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0'); }
function checkInit(initData) {
  if (!BOT_TOKEN || !initData || typeof initData !== 'string' || initData.length > 4000) return null;
  try {
    const p = new URLSearchParams(initData), hash = p.get('hash'); if (!hash) return null; p.delete('hash');
    const dcs = [...p.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([k, v]) => k + '=' + v).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
    if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
    return JSON.parse(p.get('user') || 'null');
  } catch (_) { return null; }
}
async function tgSend(text, button) {
  if (!BOT_TOKEN || !note.chat) return false;
  const body = { chat_id: note.chat, text, disable_web_page_preview: true };
  if (button) body.reply_markup = { inline_keyboard: [[{ text: "🏎 O'yinga kirish", web_app: { url: GAME_URL } }]] };
  try {
    const r = await fetch(TG_API + '/bot' + BOT_TOKEN + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) console.log('TG xato', r.status); return r.ok;
  } catch (e) { console.log('TG xato', e.message); return false; }
}
function ownerOnline() { for (const c of clients) if (c.isOwner && !c.closed) return true; return false; }
function othersOnline() { const ids = new Set(); for (const c of clients) if (!c.closed && !c.isOwner) ids.add(c.uid || 'c' + c.id); return ids.size; }
function onlineNotify() {
  if (!note.chat || ownerOnline()) return;
  const n = othersOnline(), lv = OLV.filter(x => n >= x).pop() || 0, now = Date.now();
  if (now - note.lvT > 3600e3) note.lvl = 0;
  if (lv > note.lvl && now - note.lastT > 10 * 60e3) {
    note.lvl = lv; note.lvT = now; note.lastT = now;
    tgSend(`🔥 Hozir Turbo Poyga'da ${n} kishi o'ynayapti! Sen ham kir 👇`, true);
  }
}
function newPlayerNote(name, cl) {
  if (!note.chat) return;
  note.news.push(String(name || 'Mehmon').replace(/[<>]/g, '').slice(0, 16) + (cl && cl.tgId ? (cl.tgUser ? ' @' + cl.tgUser : '') + ' /ban_' + cl.tgId : ''));
  if (note.newT) return;
  note.newT = setTimeout(() => {
    const L = note.news.splice(0), more = L.length > 8 ? ` va yana ${L.length - 8} kishi` : '';
    note.newT = null; if (!L.length) return;
    tgSend(`🆕 Yangi o'yinchilar (+${L.length}):\n${L.slice(0, 8).join('\n')}${more}.` + (stats.ok ? ` Jami: ${stats.total} kishi.` : ''), false);
  }, 15 * 60e3);
}
async function dailySummary(d) {
  if (!note.chat) return;
  const y = new Date(Date.parse(d + 'T00:00:00Z') - 86400e3).toISOString().slice(0, 10);
  const res = await kv([['SET', 'tp:sum:' + y, '1', 'NX', 'EX', '259200'], ['SCARD', 'tp:day:' + y], ['SCARD', 'tp:users']]);
  if (!res || res[0].result !== 'OK') return;
  tgSend(`📊 Kecha (${y}) Turbo Poyga'da ${+res[1].result || 0} kishi o'ynadi. Jami o'yinchilar: ${+res[2].result || 0}.`, true);
}
(async () => { const r = await kv([['GET', 'tp:owner']]); if (r && r[0] && r[0].result) note.chat = +r[0].result || null; })();
function ownerCheck(cl, initData) {
  const u = checkInit(initData); if (!u || !u.id) return;
  cl.tgId = u.id; cl.tgUser = u.username ? String(u.username).slice(0, 32) : ''; cl.tgName = String(u.first_name || '').slice(0, 24);
  tgRemember(cl);
  if (u.username && ownH(String(u.username).toLowerCase()) === OWNER_H) {
    cl.isOwner = true;
    if (note.chat !== u.id) { note.chat = u.id; kv([['SET', 'tp:owner', String(u.id)]]); tgSend("✅ Turbo Poyga bildirishnomalari yoqildi. O'yinda odamlar ko'paysa, shu yerga xabar keladi.", false); }
  }
}
// --- bloklash: egasi botga /ban yozadi, bloklangan odam o'yinga kira olmaydi ---
const bans = new Set(), banU = new Set(), banN = new Set(), seenTg = new Set();
(async () => { const r = await kv([['SMEMBERS', 'tp:ban'], ['SMEMBERS', 'tp:banu'], ['SMEMBERS', 'tp:bann']]); if (r) { for (const x of r[0].result || []) bans.add(String(x)); for (const x of (r[1] && r[1].result) || []) banU.add(String(x)); for (const x of (r[2] && r[2].result) || []) banN.add(String(x)); } })();
const uidH = uid => crypto.createHash('sha256').update('ban:' + uid).digest('hex').slice(0, 20);
function isBanned(cl) {
  if (cl.isOwner) return false;
  if (cl.tgId && cl.tgUser && banN.has(cl.tgUser.toLowerCase()) && !bans.has(String(cl.tgId))) { bans.add(String(cl.tgId)); const c = [['SADD', 'tp:ban', String(cl.tgId)]]; if (cl.uid) { banU.add(uidH(cl.uid)); c.push(['SADD', 'tp:banu', uidH(cl.uid)]); } kv(c); }
  return (cl.tgId && bans.has(String(cl.tgId))) || (cl.uid && banU.has(uidH(cl.uid))) || (cl.tgUser && banN.has(cl.tgUser.toLowerCase()));
}
function banKick(cl) { send(cl, { t: 'ban' }); setTimeout(() => drop(cl), 400); }
function tgLabel(id, nm, un) { return (nm || 'Nomsiz') + (un ? ' @' + un : '') + ' (' + id + ')'; }
function tgRemember(cl) {
  const id = String(cl.tgId), k = id + '|' + (cl.tgUser || '') + '|' + (cl.uid || ''); if (seenTg.has(k)) return; seenTg.add(k);
  const cmds = [['HSET', 'tp:tgn', id, JSON.stringify({ n: cl.nm || cl.tgName || '', u: cl.tgUser || '', d: cl.uid ? uidH(cl.uid) : '' })]];
  if (cl.tgUser) cmds.push(['HSET', 'tp:tgu', cl.tgUser.toLowerCase(), id]);
  kv(cmds);
}
async function tgFind(arg) {
  arg = String(arg || '').trim().replace(/^@/, '');
  let id = /^\d{3,15}$/.test(arg) ? arg : null;
  if (!id && /^[A-Za-z0-9_]{3,32}$/.test(arg)) { const r = await kv([['HGET', 'tp:tgu', arg.toLowerCase()]]); id = r && r[0] && r[0].result ? String(r[0].result) : null; }
  if (!id) return null;
  const r = await kv([['HGET', 'tp:tgn', id]]); let info = {}; try { info = JSON.parse((r && r[0] && r[0].result) || '{}') || {}; } catch (_) {}
  return { id, n: info.n || '', u: info.u || '', d: info.d || '' };
}
async function doBan(arg) {
  const t = await tgFind(arg), un = String(arg || '').trim().replace(/^@/, '').toLowerCase();
  if (!t) {
    if (!/^[a-z0-9_]{4,32}$/.test(un)) return "❓ Username noto'g'ri. Masalan: /ban @username";
    if (ownH(un) === OWNER_H) return "🙂 O'zingizni bloklay olmaysiz.";
    banN.add(un); await kv([['SADD', 'tp:bann', un]]);
    let n = 0; for (const c of clients) if (!c.closed && isBanned(c)) { banKick(c); n++; }
    return `🚫 Bloklandi: @${un}` + (n ? " — hozir o'yindan chiqarildi." : " — o'yinni ochishi bilan \"Siz bloklangansiz\" chiqadi.") + `\nBlokdan chiqarish: /unban ${un}`;
  }
  if (String(t.id) === String(note.chat)) return "🙂 O'zingizni bloklay olmaysiz.";
  bans.add(t.id); if (t.d) banU.add(t.d);
  const cmds = [['SADD', 'tp:ban', t.id]]; if (t.d) cmds.push(['SADD', 'tp:banu', t.d]); await kv(cmds);
  let n = 0; for (const c of clients) if (!c.closed && isBanned(c)) { banKick(c); n++; }
  return `🚫 Bloklandi: ${tgLabel(t.id, t.n, t.u)}` + (n ? ` — hozir o'yindan chiqarildi.` : '') + `\nBlokdan chiqarish: /unban_${t.id}`;
}
async function doUnban(arg) {
  const t = await tgFind(arg), un = String(arg || '').trim().replace(/^@/, '').toLowerCase();
  const hadN = banN.delete(un) || (t && t.u && banN.delete(t.u.toLowerCase()));
  if (hadN) await kv([['SREM', 'tp:bann', un], ['SREM', 'tp:bann', t && t.u ? t.u.toLowerCase() : un]]);
  if (!t || !bans.has(t.id)) return hadN ? `✅ Blokdan chiqarildi: @${t && t.u ? t.u : un}` : "❓ Bu odam bloklanganlar ro'yxatida yo'q. Ro'yxat: /bans";
  bans.delete(t.id); if (t.d) banU.delete(t.d);
  const cmds = [['SREM', 'tp:ban', t.id]]; if (t.d) cmds.push(['SREM', 'tp:banu', t.d]); await kv(cmds);
  return `✅ Blokdan chiqarildi: ${tgLabel(t.id, t.n, t.u)}`;
}
async function listBans() {
  if (!bans.size && !banN.size) return "Bloklangan odam yo'q.";
  if (!bans.size) return `🚫 Bloklanganlar (${banN.size}):\n` + [...banN].slice(0, 40).map(u => `• @${u} — /unban ${u}`).join('\n');
  const ids = [...bans].slice(0, 40), r = await kv([['HMGET', 'tp:tgn', ...ids]]), L = [];
  ids.forEach((id, i) => { let o = {}; try { o = JSON.parse((r && r[0] && r[0].result && r[0].result[i]) || '{}') || {}; } catch (_) {} L.push(`• ${o.n || 'Nomsiz'}${o.u ? ' @' + o.u : ''} — /unban_${id}`); });
  const known = new Set(L.join(' ').toLowerCase().match(/@[a-z0-9_]+/g) || []);
  for (const u of banN) if (!known.has('@' + u)) L.push(`• @${u} — /unban ${u}`);
  return `🚫 Bloklanganlar (${L.length}):\n` + L.join('\n');
}
function listPlayers() {
  const L = [], seen = new Set();
  for (const c of clients) { if (c.closed || c.isOwner || !c.tgId || seen.has(c.tgId)) continue; seen.add(c.tgId); L.push(`• ${c.nm || c.tgName || 'Nomsiz'}${c.tgUser ? ' @' + c.tgUser : ''} — /ban_${c.tgId}`); }
  return L.length ? `🟢 Hozir o'yinda (${L.length}):\n` + L.slice(0, 40).join('\n') : "Hozir o'yinda hech kim yo'q (sizdan boshqa).";
}
const HELP = "🛠 Boshqaruv buyruqlari:\n/players — hozir o'yindagilar\n/ban @username — bloklash\n/unban @username — blokdan chiqarish\n/bans — bloklanganlar ro'yxati\n\nYangi o'yinchilar haqidagi xabarda /ban_... ni bossangiz ham bloklanadi.";
async function botCommand(msg) {
  const t = String(msg.text || '').trim(), m = t.match(/^\/([a-z]+)(?:_(\d+))?(?:@\w+)?\s*(.*)$/i); if (!m) return;
  const cmd = m[1].toLowerCase(), arg = m[2] || m[3];
  let out = null;
  if (cmd === 'ban') out = arg ? await doBan(arg) : 'Kimni? Masalan: /ban @username';
  else if (cmd === 'unban') out = arg ? await doUnban(arg) : 'Kimni? Masalan: /unban @username';
  else if (cmd === 'bans') out = await listBans();
  else if (cmd === 'players') out = listPlayers();
  else if (cmd === 'help' || cmd === 'admin') out = HELP;
  if (out) tgSend(out, false);
}
const BOOT_T = Math.floor(Date.now() / 1000) - 30;
let updOff = 0;
async function pollBot() {
  if (!BOT_TOKEN) return;
  let wait = 1000;
  try {
    const r = await fetch(TG_API + '/bot' + BOT_TOKEN + '/getUpdates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ offset: updOff, timeout: 50, allowed_updates: ['message'] }) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !j.ok) wait = r.status === 409 ? 30000 : 15000;
    else for (const u of j.result || []) {
      updOff = Math.max(updOff, u.update_id + 1);
      const msg = u.message; if (!msg || !msg.from || !msg.text || msg.date < BOOT_T) continue;
      const own = note.chat && msg.chat && msg.chat.id === note.chat && msg.from.username && ownH(String(msg.from.username).toLowerCase()) === OWNER_H;
      if (own) botCommand(msg).catch(e => console.log('bot buyruq xato', e.message));
    }
  } catch (e) { wait = 15000; }
  setTimeout(pollBot, wait);
}
setTimeout(pollBot, 3000);
// --- do'st taklifi ---
async function hello(cl) {
  const h = uh(cl.uid), code = h.slice(0, 12), d = dayKey(); cl.refCode = code;
  let isNew = false, refs = 0, pend = 0;
  if (stats.day !== d) { stats.day = d; seenToday.clear(); }
  if (note.chat && note.sumDay !== d) { note.sumDay = d; dailySummary(d); }
  const res = await kv([['SADD', 'tp:users', h], ['SADD', 'tp:day:' + d, h], ['EXPIRE', 'tp:day:' + d, '259200'], ['SCARD', 'tp:users'], ['SCARD', 'tp:day:' + d],
    ['HGET', 'tp:refcnt', code], ['GET', 'tp:refpend:' + code], ['DEL', 'tp:refpend:' + code]]);
  if (res) { isNew = +res[0].result === 1; setStats(res[3].result, res[4].result); refs = +res[5].result || 0; pend = +res[6].result || 0; }
  cl.isNew = isNew;
  if (isNew && !cl.isOwner) newPlayerNote(cl.nm, cl);
  send(cl, { t: 'me', ref: code, isNew: isNew ? 1 : 0, refs });
  if (pend > 0) send(cl, { t: 'refok', n: pend });
}
async function refUse(cl, m) {
  const from = String(m.from || '');
  if (!cl.isNew || !/^[0-9a-f]{12}$/.test(from) || from === cl.refCode) return;
  cl.isNew = false;
  await kv([['HINCRBY', 'tp:refcnt', from, '1']]);
  let online = null; for (const c of clients) if (c.refCode === from && !c.closed) { online = c; break; }
  if (online) send(online, { t: 'refok', n: 1 }); else await kv([['INCR', 'tp:refpend:' + from], ['EXPIRE', 'tp:refpend:' + from, String(90 * 86400)]]);
}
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
    onlineNotify();
  }, 400);
}

const server = http.createServer((req, res) => {
  if (req.url === '/ping') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); res.end('ok'); return; }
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
  return { t: 'lobby', room: r.code, host: r.host, state: r.state, cfg: r.cfg, pub: r.pub ? 1 : 0, auto: r.pub ? Math.max(0, Math.ceil((r.autoAt - Date.now()) / 1000)) : 0,
    players: [...r.members.values()].map(c => ({ id: c.id, name: c.name, car: c.car, paint: c.paint, fl: c.fl || '', gl: c.gl || '', cs: c.cs || '', lv: c.lv || 1 })) };
}
function broadcast(r, obj, except) { const buf = frame(JSON.stringify(obj)); for (const c of r.members.values()) if (c !== except) rawSend(c, buf); }
function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) { let s = ''; for (let i = 0; i < 4; i++) s += A[(Math.random() * A.length) | 0]; if (!rooms.has(s)) return s; }
}
function startRoom(r) {
  const humans = [...r.members.values()];
  r.state = 'play';
  const roster = humans.map(c => ({ id: c.id, name: c.name, car: c.car, paint: c.paint, fl: c.fl || '', gl: c.gl || '', cs: c.cs || '', lv: c.lv || 1, bot: 0 }));
  const total = r.cfg.bots === 0 ? humans.length : (r.cfg.mode === 'mash' ? 5 : 4);
  const used = new Set(humans.map(c => c.car));
  const free = [...Array(CAR_COUNT).keys()].filter(i => !used.has(i)).sort(() => Math.random() - .5);
  for (let k = 0; roster.length < total; k++) roster.push({ id: 'b' + k, name: BOT_NAMES[k], car: free[k % free.length], paint: null, bot: 1 });
  broadcast(r, { t: 'start', seed: (Math.random() * 1e9) | 0, cfg: r.cfg, roster, host: r.host, pub: r.pub ? 1 : 0 });
  pushCount();
}
// --- tez o'yin: ochiq xonalar ---
const QWAIT = 20000, QFULL = 3000, RACE_MAPS = 5, MASH_MAPS = 5;
function quick(cl, m) {
  const mode = m.mode === 'mash' || m.mode === 'ball' ? m.mode : 'race';
  const cur = cl.room;
  if (cur && cur.pub && cur.state === 'lobby' && cur.cfg.mode === mode) { setMe(cl, m); broadcast(cur, lobbyOf(cur)); return; }
  let r = null;
  for (const x of rooms.values()) if (x.pub && x.state === 'lobby' && x.cfg.mode === mode && x.members.size < MAX_PLAYERS && (!r || x.members.size > r.members.size)) r = x;
  leave(cl);
  if (!r) {
    r = { code: newCode(), host: cl.id, members: new Map(), state: 'lobby', pub: true, autoAt: Date.now() + QWAIT,
      cfg: { mode, map: mode === 'ball' ? 0 : Math.floor(Math.random() * (mode === 'mash' ? MASH_MAPS : RACE_MAPS)), laps: 2, gad: 1, dur: 180, diff: 1, bots: 1, wx: 0, br: 0 } };
    rooms.set(r.code, r);
  }
  join(cl, r, m);
  if (r.members.size >= MAX_PLAYERS) { r.autoAt = Math.min(r.autoAt, Date.now() + QFULL); broadcast(r, lobbyOf(r)); }
}
setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) if (r.pub && r.state === 'lobby' && r.members.size && now >= r.autoAt) startRoom(r);
}, 500);
// --- reyting ---
const uh = uid => crypto.createHash('sha256').update('turbo:' + uid).digest('hex').slice(0, 24);
function weekKey() { const d = new Date(Date.now() + 5 * 3600e3); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); return d.toISOString().slice(0, 10); }
function boardKey(b, map) { return b === 'lap' ? 'tp:lap:m' + map : b === 'kills' ? 'tp:kills:w' + weekKey() : b === 'drift' ? 'tp:drift' : null; }
const lowWins = b => b === 'lap';
const topCache = new Map();
async function rec(cl, m) {
  if (!cl.uid || !KV_URL) return;
  const now = Date.now(); if (!cl.recW || now - cl.recW > 60000) { cl.recW = now; cl.recN = 0; } if (++cl.recN > 20) return;
  const b = m.kind, map = Number.isInteger(m.map) && m.map >= 0 && m.map < 16 ? m.map : 0, v = Math.round(+m.v);
  if (!isFinite(v)) return;
  if (b === 'lap' && (v < 15000 || v > 900000)) return;
  if (b === 'kills' && (v < 1 || v > 60)) return;
  if (b === 'drift' && (v < 100 || v > 5e7)) return;
  const key = boardKey(b, map); if (!key) return;
  const h = uh(cl.uid), name = clean(m.name, 16) || cl.name || 'Mehmon';
  let nb = false;
  if (b === 'kills') {
    const res = await kv([['ZINCRBY', key, String(v), h], ['EXPIRE', key, String(40 * 86400)], ['HSET', 'tp:names', h, name], ['ZREVRANK', key, h]]);
    if (!res) return; nb = true;
    send(cl, { t: 'recok', kind: b, map, rank: (+res[3].result) + 1, best: +res[0].result, nb });
  } else {
    const cur = await kv([['ZSCORE', key, h]]); if (!cur) return;
    const old = cur[0].result == null ? null : +cur[0].result;
    nb = old == null || (lowWins(b) ? v < old : v > old);
    const cmds = [['HSET', 'tp:names', h, name]]; if (nb) cmds.push(['ZADD', key, String(v), h]);
    cmds.push([lowWins(b) ? 'ZRANK' : 'ZREVRANK', key, h]);
    const res = await kv(cmds); if (!res) return;
    send(cl, { t: 'recok', kind: b, map, rank: (+res[res.length - 1].result) + 1, best: nb ? v : old, nb });
  }
  topCache.delete(key);
}
async function top(cl, m) {
  const b = ['lap', 'kills', 'drift'].includes(m.b) ? m.b : 'lap', map = Number.isInteger(m.map) && m.map >= 0 && m.map < 16 ? m.map : 0;
  const out = { t: 'top', b, map, rows: [], me: null };
  if (!KV_URL) { out.off = 1; return send(cl, out); }
  const key = boardKey(b, map); let c = topCache.get(key);
  if (!c || Date.now() - c.at > 20000) {
    const res = await kv([lowWins(b) ? ['ZRANGE', key, '0', '9', 'WITHSCORES'] : ['ZRANGE', key, '0', '9', 'REV', 'WITHSCORES']]);
    if (!res || !Array.isArray(res[0].result)) { out.off = 1; return send(cl, out); }
    const flat = res[0].result, ids = [], sc = [];
    for (let i = 0; i < flat.length; i += 2) { ids.push(flat[i]); sc.push(+flat[i + 1]); }
    let names = [];
    if (ids.length) { const nr = await kv([['HMGET', 'tp:names', ...ids]]); names = nr && Array.isArray(nr[0].result) ? nr[0].result : []; }
    c = { at: Date.now(), rows: ids.map((id, i) => [names[i] || 'Mehmon', sc[i], id]) }; topCache.set(key, c);
  }
  const h = cl.uid ? uh(cl.uid) : null;
  out.rows = c.rows.map(r => [r[0], r[1], r[2] === h ? 1 : 0]);
  if (h) { const res = await kv([['ZSCORE', key, h], [lowWins(b) ? 'ZRANK' : 'ZREVRANK', key, h]]); if (res && res[0].result != null) out.me = { score: +res[0].result, rank: (+res[1].result) + 1 }; }
  if (b === 'kills') out.week = weekKey();
  send(cl, out);
}
function setMe(cl, m) {
  if (m.name != null) cl.name = clean(m.name, 16) || 'Mehmon';
  if (Number.isInteger(m.car) && m.car >= 0 && m.car < CAR_COUNT) cl.car = m.car;
  if (typeof m.paint === 'string' && /^#[0-9a-fA-F]{6}$/.test(m.paint)) cl.paint = m.paint;
  if (typeof m.fl === 'string' && /^[a-z]{0,8}$/.test(m.fl)) cl.fl = m.fl;
  if (typeof m.gl === 'string' && /^[a-z]{0,8}$/.test(m.gl)) cl.gl = m.gl;
  if (typeof m.cs === 'string' && /^[a-z]{0,8}\.[a-z]{0,8}\.[a-z]{0,8}$/.test(m.cs)) cl.cs = m.cs;
  if (Number.isInteger(m.lv) && m.lv >= 1 && (m.lv <= 50 || m.lv === 99)) cl.lv = m.lv;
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
    case 'hi': cl.uid = String(m.uid || '').slice(0, 40); cl.nm = typeof m.nm === 'string' ? m.nm.slice(0, 16) : ''; if (m.id) ownerCheck(cl, m.id); if (isBanned(cl)) { banKick(cl); break; } send(cl, countMsg()); pushCount(); if (cl.uid) hello(cl); break;
    case 'ref': refUse(cl, m); break;
    case 'create': {
      leave(cl);
      const room = { code: newCode(), host: cl.id, members: new Map(), state: 'lobby',
        cfg: { mode: 'race', map: 0, laps: 3, gad: 1, dur: 180, diff: 1, bots: 1, wx: 0, br: 0 } };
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
    case 'cfg': if (r && !r.pub && r.host === cl.id && r.state === 'lobby' && m.cfg) {
      const c = m.cfg, o = r.cfg;
      if (c.mode === 'race' || c.mode === 'mash' || c.mode === 'ball') o.mode = c.mode;
      if (Number.isInteger(c.map) && c.map >= 0 && c.map < 16) o.map = c.map;
      if (Number.isInteger(c.laps) && c.laps >= 1 && c.laps <= 6) o.laps = c.laps;
      if (c.gad === 0 || c.gad === 1) o.gad = c.gad;
      if ([120, 180, 300].includes(c.dur)) o.dur = c.dur;
      if ([0, 1, 2].includes(c.diff)) o.diff = c.diff;
      if (c.bots === 0 || c.bots === 1) o.bots = c.bots;
      if ([0, 1, 2, 3].includes(c.wx)) o.wx = c.wx;
      if (c.br === 0 || c.br === 1 || c.br === 2 || c.br === 3) o.br = c.br;
      broadcast(r, lobbyOf(r));
    } break;
    case 'start': if (r && !r.pub && r.host === cl.id && r.state === 'lobby') {
      if (r.cfg.bots === 0 && r.cfg.mode === 'mash' && r.members.size < 2) return send(cl, { t: 'err', m: "Botsiz Motormash uchun kamida 2 o'yinchi kerak" });
      startRoom(r);
    } break;
    case 'quick': quick(cl, m); break;
    case 'go': if (r && r.pub && r.state === 'lobby') { r.autoAt = Math.min(r.autoAt, Date.now() + 1500); broadcast(r, lobbyOf(r)); } break;
    case 'rec': rec(cl, m); break;
    case 'top': top(cl, m); break;
    case 'back': if (r && !r.pub && r.host === cl.id) { r.state = 'lobby'; broadcast(r, { t: 'back' }); broadcast(r, lobbyOf(r)); pushCount(); } break;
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

/* ---------- uyg'oq turish: Render tekin tarifi 15 daqiqa jimlikdan keyin uxlaydi,
   shuning uchun server har 10 daqiqada o'z manziliga /ping yuboradi. O'chirish: KEEP_AWAKE=0 ---------- */
const SELF_URL = (process.env.RENDER_EXTERNAL_URL || (process.env.RENDER ? 'https://abrorvchch-turbo.onrender.com' : '')).replace(/\/$/, '');
if (SELF_URL && process.env.KEEP_AWAKE !== '0') {
  setInterval(() => { fetch(SELF_URL + '/ping', { cache: 'no-store' }).catch(() => {}); }, 10 * 60 * 1000);
  console.log('Uyg\'oq turish yoqildi: ' + SELF_URL + '/ping');
}
