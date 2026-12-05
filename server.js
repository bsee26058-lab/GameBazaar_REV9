#!/usr/bin/env node
/* GameBazaar local server. No dependencies, Node 18 or newer.
   Serves the site, keeps accounts and the catalogue in data/db.json and stores
   uploaded game and mod files on this computer's drive (data/files). */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = +process.env.PORT || 3000;
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const FILES = path.join(DATA, 'files');
const PUBLIC = path.join(__dirname, 'public');
const DBF = path.join(DATA, 'db.json');
fs.mkdirSync(FILES, { recursive: true });

/* ---------- database (one JSON file, written atomically) ---------- */
/* keep users' work safe: warn when this is a brand-new empty data folder but older data exists next to it; keep rolling backups */
const FRESH = !fs.existsSync(DBF);
let OLD_DATA = [];
if (FRESH) { try { const par = path.resolve(__dirname, '..'); for (const d of fs.readdirSync(par)) { const c = path.join(par, d, 'data'); if (c !== DATA && fs.existsSync(path.join(c, 'db.json'))) OLD_DATA.push(c); } } catch (e) {} }
else { try { const bd = path.join(DATA, 'backups'); fs.mkdirSync(bd, { recursive: true }); fs.copyFileSync(DBF, path.join(bd, 'db-' + new Date().toISOString().slice(0, 10) + '.json')); const all = fs.readdirSync(bd).sort(); all.slice(0, Math.max(0, all.length - 7)).forEach((f) => fs.rmSync(path.join(bd, f), { force: true })); } catch (e) {} }
let db = fs.existsSync(DBF) ? JSON.parse(fs.readFileSync(DBF, 'utf8')) : JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8'));
db.settings = db.settings || {};
let saveTimer = null;
const flush =() => { fs.writeFileSync(DBF + '.tmp', JSON.stringify(db)); fs.renameSync(DBF + '.tmp', DBF); };
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(flush, 80); };
process.on('exit', () => { if (saveTimer) flush(); });
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(0));
if (!fs.existsSync(DBF)) flush();

/* webhook secret: set WEBHOOK_SECRET to the one your payment provider gives you */
const SECRET_FILE = path.join(DATA, 'webhook-secret.txt');
const SECRET = process.env.WEBHOOK_SECRET || (fs.existsSync(SECRET_FILE) ? fs.readFileSync(SECRET_FILE, 'utf8').trim() : (() => { const s = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(SECRET_FILE, s); return s; })());

/* ---------- command line helpers ---------- */
const hashPw = (p) => { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(p, s, 32).toString('hex'); };
const checkPw = (p, stored) => {
  if (!stored) return false;
  const [s, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(p, s, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
if (process.argv[2] === 'passwd') {
  const u = db.users.find((x) => x.handle.toLowerCase() === (process.argv[3] || '').toLowerCase());
  if (!u || !process.argv[4]) { console.log('Usage: node server.js passwd <username> <new password>'); process.exit(1); }
  u.pw = hashPw(process.argv[4]); flush(); console.log('Password changed for ' + u.handle); process.exit(0);
}
if (process.argv[2] === 'rename') {
  const [, , , from, to] = process.argv;
  const u = db.users.find((x) => x.handle.toLowerCase() === (from || '').toLowerCase());
  if (!u || !/^[A-Za-z0-9_.]{3,20}$/.test(to || '') || db.users.some((x) => x.handle.toLowerCase() === to.toLowerCase())) { console.log('Usage: node server.js rename <old username> <new username>  (3-20 letters, numbers, . or _, not taken)'); process.exit(1); }
  const old = u.handle; u.handle = to; u.name = u.name === old ? to : u.name;
  for (const k of ['libs', 'ords']) if (db[k][old]) { db[k][to] = db[k][old]; delete db[k][old]; }
  db.listings.forEach((l) => { if (l.seller === old) l.seller = to; });
  db.orders.forEach((o) => { if (o.handle === old) o.handle = to; });
  db.mods.forEach((m) => { if (m.author === old) m.author = to; });
  db.games.forEach((g) => { if (g.uploader === old) g.uploader = to; });
  for (const k of Object.keys(db.inst)) if (k.startsWith(old + ':')) { db.inst[to + k.slice(old.length)] = db.inst[k]; delete db.inst[k]; }
  flush(); console.log(old + ' is now ' + to); process.exit(0);
}

/* ---------- small helpers ---------- */
const today = () => new Date().toISOString().slice(0, 10);
const json = (res, code, obj, headers = {}) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(b); };
const fail = (res, code, error, extra = {}) => json(res, code, { error, ...extra });
const readRaw = (req, limit = 1e6) => new Promise((ok, no) => {
  const parts = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > limit) { no(new Error('too big')); req.destroy(); } else parts.push(c); });
  req.on('end', () => ok(Buffer.concat(parts))); req.on('error', no);
});
const readJson = async (req) => { const b = await readRaw(req); try { return b.length ? JSON.parse(b) : {}; } catch (e) { return {}; } };
/* storage cap: everything under data/files, including covers and half-finished uploads */
const CAP = Math.round((+process.env.STORAGE_CAP_GB || 100) * 1e9);
const du = (dir) => { let n = 0; if (!fs.existsSync(dir)) return 0; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); n += e.isDirectory() ? du(p) : fs.statSync(p).size; } return n; };
let used = du(FILES);
const fmtSize = (b) => (b >= 1e9 ? +(b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? Math.round(b / 1e6) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB');
const sale = (g) => Math.round((g.price * (1 - g.disc / 100)) / 10) * 10;
const maxResale = (g) => Math.max(100, Math.floor((sale(g) * 0.95) / 50) * 50);
const split = (p) => { const seller = Math.round(p * 0.65), pub = Math.round(p * 0.25); return { seller, pub, plat: p - seller - pub }; };
const addLog = (admin, text) => { db.log.unshift({ t: new Date().toLocaleTimeString('en-GB'), admin, text }); db.log = db.log.slice(0, 300); };
const userOf = (h) => db.users.find((u) => u.handle === h);
const gameOf = (id) => db.games.find((g) => g.id === id);
const owns = (h, gid) => (db.libs[h] || []).some((e) => e.gameId === gid);
const safeRel = (p) => {
  const parts = String(p || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.length > 30 || parts.some((x) => x === '..' || x === '.' || /[<>:"|?*\x00-\x1f]/.test(x))) return null;
  return parts.join('/');
};
const walk = (dir, base = '') => {
  let out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.endsWith('.part')) continue;
    const rel = base ? base + '/' + e.name : e.name;
    if (e.isDirectory()) out = out.concat(walk(path.join(dir, e.name), rel));
    else out.push({ path: rel, size: fs.statSync(path.join(dir, e.name)).size });
  }
  return out;
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };

/* ---------- sessions and login throttling ---------- */
const SESS = path.join(DATA, 'sessions.json');
const sessions = new Map(fs.existsSync(SESS) ? (() => { try { return Object.entries(JSON.parse(fs.readFileSync(SESS, 'utf8'))).filter(([, v]) => v.exp > Date.now()); } catch (e) { return []; } })() : []);
const saveSessions = () => { try { fs.writeFileSync(SESS, JSON.stringify(Object.fromEntries(sessions))); } catch (e) {} };
const fails = new Map();
const parseCookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((x) => x[0]));
const sessionUser = (req) => {
  const t = parseCookies(req).gb; const s = t && sessions.get(t);
  if (!s || s.exp < Date.now()) { if (t) sessions.delete(t); return null; }
  const u = userOf(s.handle);
  return u && !u.banned ? u : null;
};
const startSession = (res, u) => {
  const t = crypto.randomBytes(24).toString('hex');
  sessions.set(t, { handle: u.handle, exp: Date.now() + 7 * 864e5 }); saveSessions();
  return { 'Set-Cookie': `gb=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 86400}` };
};
const pubUser = (u) => ({ handle: u.handle, name: u.name, role: u.role, since: u.since, trades: u.trades, bans: u.bans });

/* ---------- bank transfer (IBAN) payments: the customer pays into the owner's account, an admin confirms by hand ---------- */
const BANK = 'Bank transfer';
const ibanOk = (s) => {
  const v = String(s || '').replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(v)) return null;
  const r = (v.slice(4) + v.slice(0, 4)).replace(/[A-Z]/g, (c) => c.charCodeAt(0) - 55);
  let m = 0; for (const ch of r) m = (m * 10 + +ch) % 97;
  return m === 1 ? v : null;
};
const bankInfo = () => { const b = db.settings.bank; return b && b.iban ? { title: b.title || '', bank: b.bank || '', iban: b.iban, note: b.note || '' } : null; };
const demoOn = () => db.settings.demo !== false;
const bankOrdersOf = (handle) => db.orders.filter((o) => o.method === BANK && o.handle === handle && ['AWAITING', 'REVIEW', 'REJECTED'].includes(o.status))
  .map((o) => ({ id: o.id, ref: o.ref, method: o.method, gameId: o.gameId, amount: o.amount, kind: o.kind, date: o.date, status: o.status, reason: o.reason || '' }));

function stateFor(u) {
  const admin = u.role === 'admin';
  const inst = {};
  for (const [k, v] of Object.entries(db.inst)) if (v && k.startsWith(u.handle + ':')) inst[k.slice(u.handle.length + 1)] = true;
  return {
    me: pubUser(u),
    users: db.users.map((x) => ({ ...pubUser(x), banned: x.banned, reason: admin ? x.reason : '' })),
    games: db.games.filter((g) => admin || !g.draft),
    mods: db.mods,
    listings: db.listings.map(({ lib, ...l }) => l),
    library: db.libs[u.handle] || [],
    orders: [...bankOrdersOf(u.handle), ...(db.ords[u.handle] || [])],
    pay: { demo: demoOn(), bank: bankInfo() },
    bankQueue: admin ? db.orders.filter((o) => o.method === BANK && ['AWAITING', 'REVIEW'].includes(o.status)).map((o) => ({ id: o.id, ref: o.ref, handle: o.handle, gameId: o.gameId, amount: o.amount, kind: o.kind, status: o.status, txn: o.txn || '', date: o.date })) : [],
    installed: inst,
    log: admin ? db.log : [],
    storage: admin ? { used, cap: CAP, sgdb: !!sgdbKey() } : null,
  };
}

/* ---------- payments: webhook handler (the same code the simulator calls) ---------- */
const sign = (raw) => crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
function handleWebhook(method, raw, sig) {
  const lines = [`→ POST /api/webhooks/${method}   from ${method} gateway`];
  const good = Buffer.from(sign(raw)), have = Buffer.from(String(sig || ''));
  if (good.length !== have.length || !crypto.timingSafeEqual(good, have)) { lines.push('✗ HMAC-SHA256 signature invalid, request ignored', '← 401'); return { code: 401, lines, status: 'REJECTED' }; }
  lines.push('✓ HMAC-SHA256 signature valid');
  let p; try { p = JSON.parse(raw); } catch (e) { lines.push('✗ body is not JSON', '← 400'); return { code: 400, lines, status: 'REJECTED' }; }
  const o = db.orders.find((x) => x.ref === p.txn_ref);
  if (!o) { lines.push(`✗ no order for ${p.txn_ref}`, '← 404'); return { code: 404, lines, status: 'REJECTED' }; }
  lines.push(`✓ Order ${o.id} found`);
  if (+p.amount !== o.amount) { lines.push(`✗ amount ${p.amount} does not match PKR ${o.amount}`, '← 400'); return { code: 400, lines, status: 'REJECTED' }; }
  lines.push(`✓ amount PKR ${o.amount.toLocaleString('en-US')} matches`);
  if (o.status !== 'PENDING') { lines.push(`✓ Idempotency check: ${o.ref} already ${o.status}, nothing to do`, '← 200 OK'); return { code: 200, lines, status: o.status }; }
  lines.push(`✓ Idempotency check: first delivery of ${o.ref}`);
  if (p.status !== 'SUCCESS') {
    o.status = 'FAILED'; save();
    lines.push(`✗ Wallet reports ${p.status}`, `UPDATE orders SET status='FAILED' WHERE id='${o.id}'`, '← 200 OK, acknowledged, no license issued');
    return { code: 200, lines, status: 'FAILED' };
  }
  const g = gameOf(o.gameId);
  const listing = o.kind === 'Preloved' ? db.listings.find((l) => l.id === o.listingId) : null;
  if (o.kind === 'Preloved' && !listing) { o.status = 'FAILED'; save(); lines.push('✗ listing is no longer available, order failed (refund due)', '← 200 OK'); return { code: 200, lines, status: 'FAILED' }; }
  o.status = 'PAID'; o.paidAt = new Date().toISOString();
  lines.push(`UPDATE orders SET status='PAID' WHERE id='${o.id}'`);
  const lib = (db.libs[o.handle] = db.libs[o.handle] || []);
  if (!lib.some((e) => e.gameId === o.gameId)) lib.unshift({ gameId: o.gameId, hours: 0, completion: 0, acquired: today(), source: o.kind });
  lines.push(`INSERT INTO licenses (user, game) VALUES ('${o.handle}', '${g.id}')`);
  if (listing) {
    db.listings = db.listings.filter((l) => l.id !== listing.id);
    const s = userOf(listing.seller); if (s) s.trades += 1;
    const sp = split(o.amount);
    lines.push(`Preloved payout: seller @${listing.seller} PKR ${sp.seller}, publisher PKR ${sp.pub}, platform PKR ${sp.plat}`);
  }
  (db.ords[o.handle] = db.ords[o.handle] || []).unshift({ id: o.id, ref: o.ref, method: o.method, gameId: o.gameId, amount: o.amount, kind: o.kind, date: today(), status: 'PAID' });
  lines.push('← 200 OK, license unlocked');
  save();
  return { code: 200, lines, status: 'PAID' };
}

/* ---------- API routes ---------- */
const routes = [];
const route = (method, re, fn, auth = 'user') => routes.push({ method, re, fn, auth });

route('POST', /^\/api\/signup$/, async (req, res) => {
  const b = await readJson(req); const h = String(b.handle || '').trim();
  if (!/^[A-Za-z0-9_.]{3,20}$/.test(h)) return fail(res, 400, 'Username must be 3 to 20 letters, numbers, dots or underscores.');
  if (db.users.some((u) => u.handle.toLowerCase() === h.toLowerCase())) return fail(res, 400, 'That username is taken.');
  if (String(b.password || '').length < 8) return fail(res, 400, 'Use a password with at least 8 characters.');
  const u = { handle: h, name: String(b.name || '').trim().slice(0, 30) || h, role: 'player', since: today(), trades: 0, bans: 0, banned: false, reason: '', pw: hashPw(String(b.password)) };
  db.users.push(u); db.libs[h] = []; db.ords[h] = []; save();
  json(res, 200, { ok: true }, startSession(res, u));
}, 'none');

route('POST', /^\/api\/login$/, async (req, res) => {
  const b = await readJson(req); const h = String(b.handle || '').trim();
  const ip = (req.socket.remoteAddress === '::1' || /^(::ffff:)?127\./.test(req.socket.remoteAddress || '')) && req.headers['cf-connecting-ip'] ? req.headers['cf-connecting-ip'] : req.socket.remoteAddress;
  const key = ip + '|' + h.toLowerCase();
  const f = fails.get(key) || { n: 0, until: 0 };
  if (f.until > Date.now()) return fail(res, 429, 'Too many attempts. Try again in a moment.', { retry: Math.ceil((f.until - Date.now()) / 1000) });
  const u = db.users.find((x) => x.handle.toLowerCase() === h.toLowerCase());
  if (!u || !checkPw(String(b.password || ''), u.pw)) {
    f.n += 1; if (f.n >= 5) { f.until = Date.now() + 30000; f.n = 0; }
    fails.set(key, f);
    return fail(res, 401, f.until > Date.now() ? 'Too many attempts. Try again in 30 seconds.' : 'Wrong username or password.', f.until > Date.now() ? { retry: 30 } : {});
  }
  fails.delete(key);
  if (u.banned) return fail(res, 403, 'This account is banned' + (u.reason ? ': ' + u.reason : '.'));
  json(res, 200, { ok: true }, startSession(res, u));
}, 'none');

route('POST', /^\/api\/logout$/, async (req, res) => { const t = parseCookies(req).gb; if (t) { sessions.delete(t); saveSessions(); } json(res, 200, { ok: true }, { 'Set-Cookie': 'gb=; HttpOnly; Path=/; Max-Age=0' }); }, 'none');
route('GET', /^\/api\/state$/, async (req, res, u) => json(res, 200, stateFor(u)));

/* payments */
const METHODS = { jazzcash: 'JazzCash', nayapay: 'NayaPay' };
route('POST', /^\/api\/orders$/, async (req, res, u) => {
  const b = await readJson(req);
  const isBank = b.method === 'bank';
  if (isBank) { if (!bankInfo()) return fail(res, 400, 'Bank transfer is not set up yet.'); }
  else {
    if (!METHODS[b.method]) return fail(res, 400, 'Pick a payment method.');
    if (!demoOn()) return fail(res, 400, 'JazzCash and NayaPay are not live yet. Pay by bank transfer.');
    if (!/^03\d{2}-?\d{7}$/.test(String(b.phone || '').replace(/\s/g, ''))) return fail(res, 400, 'Enter a valid mobile number like 0300-1234567.');
  }
  const g = gameOf(b.gameId); if (!g) return fail(res, 404, 'Game not found.');
  if (owns(u.handle, g.id)) return fail(res, 400, 'You already own this game.');
  let amount, seller = null, kind = 'Store';
  if (b.kind === 'preloved') {
    const l = db.listings.find((x) => x.id === b.listingId && x.gameId === g.id);
    if (!l) return fail(res, 404, 'That listing is gone.');
    if (l.seller === u.handle) return fail(res, 400, 'You cannot buy your own listing.');
    amount = l.price; seller = l.seller; kind = 'Preloved';
  } else {
    if (!g.listed) return fail(res, 400, 'This game is not for sale.');
    amount = sale(g);
  }
  if (isBank) {
    /* one open bank order per game per player: reuse it so the reference code stays the same */
    const open = db.orders.find((x) => x.method === BANK && x.handle === u.handle && x.gameId === g.id && x.kind === kind && (x.listingId || null) === (b.listingId || null) && ['AWAITING', 'REVIEW'].includes(x.status));
    if (open) { open.amount = amount; save(); return json(res, 200, { order: { id: open.id, ref: open.ref, amount, seller, status: open.status, txn: open.txn || '' }, bank: bankInfo() }); }
    if (db.orders.filter((x) => x.method === BANK && x.handle === u.handle && ['AWAITING', 'REVIEW'].includes(x.status)).length >= 5) return fail(res, 400, 'You already have 5 bank orders waiting. Finish or wait for those first.');
    const o = { id: 'ORD-' + crypto.randomBytes(3).toString('hex').toUpperCase(), ref: 'BK-' + crypto.randomBytes(3).toString('hex').toUpperCase(), method: BANK, handle: u.handle, gameId: g.id, listingId: b.listingId || null, kind, amount, seller, status: 'AWAITING', date: today() };
    db.orders.push(o); save();
    return json(res, 200, { order: { id: o.id, ref: o.ref, amount, seller, status: o.status, txn: '' }, bank: bankInfo() });
  }
  const o = { id: 'ORD-' + crypto.randomBytes(3).toString('hex').toUpperCase(), ref: (b.method === 'jazzcash' ? 'JC-' : 'NP-') + crypto.randomBytes(4).toString('hex').toUpperCase(), method: METHODS[b.method], handle: u.handle, gameId: g.id, listingId: b.listingId || null, kind, amount, seller, status: 'PENDING', date: today() };
  db.orders.push(o); save();
  json(res, 200, { order: { id: o.id, ref: o.ref, amount, seller } });
});

/* the customer says they have paid and gives the transfer reference from their banking app */
route('POST', /^\/api\/orders\/([\w-]+)\/bank-proof$/, async (req, res, u, m) => {
  const b = await readJson(req);
  const o = db.orders.find((x) => x.id === m[1] && x.handle === u.handle && x.method === BANK);
  if (!o) return fail(res, 404, 'Order not found.');
  if (!['AWAITING', 'REVIEW', 'REJECTED'].includes(o.status)) return fail(res, 400, 'This order is already ' + o.status.toLowerCase() + '.');
  const txn = String(b.txn || '').trim().slice(0, 60);
  if (txn.length < 4) return fail(res, 400, 'Enter the transaction ID or reference from your bank app (at least 4 characters).');
  o.txn = txn; o.status = 'REVIEW'; o.reason = ''; o.proofAt = new Date().toISOString(); save();
  json(res, 200, { ok: true, status: o.status });
});

/* admin: confirm that the money arrived (runs the same unlock code as a gateway webhook) */
route('POST', /^\/api\/orders\/([\w-]+)\/bank-approve$/, async (req, res, u, m) => {
  const o = db.orders.find((x) => x.id === m[1] && x.method === BANK);
  if (!o) return fail(res, 404, 'Order not found.');
  if (!['AWAITING', 'REVIEW'].includes(o.status)) return fail(res, 400, 'This order is already ' + o.status.toLowerCase() + '.');
  o.status = 'PENDING';
  const raw = JSON.stringify({ txn_ref: o.ref, amount: o.amount, status: 'SUCCESS' });
  const r = handleWebhook('bank', raw, sign(raw));
  if (r.status !== 'PAID') { addLog(u.handle, `Bank order ${o.id} could not be unlocked (${r.status})`); return fail(res, 409, r.status === 'FAILED' ? 'The game is no longer available, so the order was marked failed. Refund the customer.' : 'Could not confirm this order.'); }
  addLog(u.handle, `Confirmed bank transfer ${o.ref} from @${o.handle}: PKR ${o.amount.toLocaleString('en-US')} for ${(gameOf(o.gameId) || {}).title || o.gameId}`);
  json(res, 200, { ok: true });
}, 'admin');

route('POST', /^\/api\/orders\/([\w-]+)\/bank-reject$/, async (req, res, u, m) => {
  const b = await readJson(req);
  const o = db.orders.find((x) => x.id === m[1] && x.method === BANK);
  if (!o) return fail(res, 404, 'Order not found.');
  if (!['AWAITING', 'REVIEW'].includes(o.status)) return fail(res, 400, 'This order is already ' + o.status.toLowerCase() + '.');
  o.status = 'REJECTED'; o.reason = String(b.reason || '').trim().slice(0, 120) || 'Payment not received.'; save();
  addLog(u.handle, `Rejected bank transfer ${o.ref} from @${o.handle}: ${o.reason}`);
  json(res, 200, { ok: true });
}, 'admin');

/* admin: where customers should send money, and whether the demo wallets are still switched on */
route('POST', /^\/api\/settings\/payments$/, async (req, res, u) => {
  const b = await readJson(req);
  if (b.bank !== undefined) {
    if (b.bank === null || !String(b.bank.iban || '').trim()) { delete db.settings.bank; addLog(u.handle, 'Removed the bank transfer details'); }
    else {
      const iban = ibanOk(b.bank.iban);
      if (!iban) return fail(res, 400, 'That IBAN does not look right. Check it against your bank app (Pakistani IBANs are 24 characters and start with PK).');
      db.settings.bank = { title: String(b.bank.title || '').trim().slice(0, 60), bank: String(b.bank.bank || '').trim().slice(0, 60), iban, note: String(b.bank.note || '').trim().slice(0, 160) };
      addLog(u.handle, 'Updated the bank transfer details (IBAN ending ' + iban.slice(-4) + ')');
    }
  }
  if (typeof b.demo === 'boolean') { db.settings.demo = b.demo; addLog(u.handle, 'Demo JazzCash/NayaPay simulator turned ' + (b.demo ? 'ON' : 'OFF')); }
  save(); json(res, 200, { ok: true });
}, 'admin');

/* Simulator: signs a payload with the server secret and runs it through the real webhook handler. */
route('POST', /^\/api\/dev\/simulate-webhook$/, async (req, res, u) => {
  const b = await readJson(req);
  if (!demoOn()) return fail(res, 403, 'The payment simulator is switched off on this server.');
  const o = db.orders.find((x) => x.id === b.orderId && x.handle === u.handle);
  if (!o) return fail(res, 404, 'Order not found.');
  if (o.method === BANK) return fail(res, 400, 'Bank transfers are confirmed by an admin, not by the simulator.');
  const raw = JSON.stringify({ txn_ref: o.ref, amount: o.amount, status: b.outcome === 'declined' ? 'DECLINED' : 'SUCCESS' });
  const method = o.method.toLowerCase();
  const r = handleWebhook(method, raw, sign(raw));
  json(res, 200, { lines: r.lines, status: r.status });
});

/* The real endpoints a payment provider would call */
route('POST', /^\/api\/webhooks\/(jazzcash|nayapay)$/, async (req, res, u, m) => {
  const raw = (await readRaw(req)).toString('utf8');
  const r = handleWebhook(m[1], raw, req.headers['x-signature']);
  json(res, r.code, { status: r.status });
}, 'none');

/* Preloved */
route('POST', /^\/api\/listings$/, async (req, res, u) => {
  const b = await readJson(req); const g = gameOf(b.gameId);
  const lib = db.libs[u.handle] || []; const e = lib.find((x) => x.gameId === b.gameId);
  if (!g || !e) return fail(res, 400, 'You do not own that game.');
  const price = Math.round(+b.price), top = maxResale(g);
  if (!(price >= Math.min(100, top) && price <= top)) return fail(res, 400, `Price must be between PKR ${Math.min(100, top)} and PKR ${top}.`);
  db.libs[u.handle] = lib.filter((x) => x.gameId !== b.gameId);
  const l = { id: 'pl' + ++db.seq, gameId: g.id, seller: u.handle, completion: e.completion, hours: e.hours, price, listed: 'just now', since: u.since, lib: e };
  db.listings.unshift(l); save();
  json(res, 200, { id: l.id });
});
route('POST', /^\/api\/listings\/([\w-]+)\/withdraw$/, async (req, res, u, m) => {
  const l = db.listings.find((x) => x.id === m[1] && x.seller === u.handle);
  if (!l) return fail(res, 404, 'Listing not found.');
  db.listings = db.listings.filter((x) => x !== l);
  (db.libs[u.handle] = db.libs[u.handle] || []).unshift(l.lib); save();
  json(res, 200, { ok: true });
});

/* mods the player installs */
route('POST', /^\/api\/mods\/([\w-]+)\/install$/, async (req, res, u, m) => {
  const mod = db.mods.find((x) => x.id === m[1]); if (!mod) return fail(res, 404, 'Mod not found.');
  if (!owns(u.handle, mod.gameId)) return fail(res, 403, 'Own the game to install mods.');
  const k = u.handle + ':' + mod.id; db.inst[k] = !db.inst[k]; save();
  json(res, 200, { installed: !!db.inst[k] });
});

/* ---------- admin only ---------- */
route('POST', /^\/api\/games$/, async (req, res, u) => {
  const f = await readJson(req);
  const title = String(f.title || '').trim(), publisher = String(f.publisher || '').trim();
  if (!title || !publisher || !(+f.price > 0)) return fail(res, 400, 'Title, publisher and a price are required.');
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'game';
  const id = base + '-' + ++db.seq;
  const g = { id, title, publisher, developer: publisher, release: /^\d{4}-\d{2}-\d{2}$/.test(f.release) ? f.release : today(), genres: Array.isArray(f.genres) && f.genres.length ? f.genres.slice(0, 6).map(String) : ['Indie'], price: Math.round(+f.price), disc: Math.min(90, Math.max(0, Math.round(+f.disc || 0))), rating: null, art: { h1: +f.hue || 160, h2: ((+f.hue || 160) + 45) % 360, motif: String(f.motif || 'rings') }, image: null, shots: [], build: '', hasBuild: false, uploader: u.handle, listed: !f.draft, draft: !!f.draft, featured: !!f.featured, hero: !!f.hero, lowEnd: !!f.lowEnd, launch: String(f.launch || '').slice(0, 300), installTo: String(f.installTo || '').slice(0, 200), local: false, desc: String(f.desc || '').slice(0, 600) || 'Added by an admin.', tagline: String(f.desc || '').slice(0, 160) || 'New on GameBazaar.', specs: null };
  db.games.unshift(g);
  addLog(u.handle, f.draft ? `Saved draft "${title}"` : `Published game "${title}"`); save();
  json(res, 200, { id });
}, 'admin');

route('POST', /^\/api\/mods$/, async (req, res, u) => {
  const f = await readJson(req); const g = gameOf(f.gameId);
  if (!g || !String(f.name || '').trim()) return fail(res, 400, 'Pick a game and give the mod a name.');
  const m = { id: 'mu' + ++db.seq, gameId: g.id, name: String(f.name).trim().slice(0, 80), author: u.handle, released: today(), verified: !!f.verified, downloads: 0, size: 0, ver: String(f.ver || '1.0').slice(0, 12), desc: String(f.desc || '').slice(0, 300) || 'Uploaded by an admin.', hasFiles: false, fileLabel: '' };
  db.mods.unshift(m);
  addLog(u.handle, `Uploaded mod "${m.name}" for ${g.title}${m.verified ? ' (verified)' : ' (queued for review)'}`); save();
  json(res, 200, { id: m.id });
}, 'admin');

/* Streamed upload: one request per file, body is the raw bytes. Nothing is held in memory. */
route('PUT', /^\/api\/upload\/(game|mod)\/([\w-]+)$/, async (req, res, u, m, url) => {
  const kind = m[1], id = m[2]; const part = url.searchParams.get('part') || 'build';
  const item = kind === 'game' ? gameOf(id) : db.mods.find((x) => x.id === id);
  if (!item) return fail(res, 404, 'Not found.');
  let dest, after;
  const root = path.join(FILES, kind + 's', id);
  if (kind === 'game' && (part === 'cover' || part === 'shot')) {
    const type = String(req.headers['content-type'] || ''); const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
    if (part === 'cover') { dest = path.join(root, 'cover.' + ext); after = () => { item.image = `/media/games/${id}/cover.${ext}?v=${Date.now()}`; }; }
    else { const n = Math.max(0, Math.min(3, +url.searchParams.get('n') || 0)); dest = path.join(root, 'shots', n + '.' + ext); after = () => { item.shots = item.shots || []; item.shots[n] = `/media/games/${id}/shots/${n}.${ext}?v=${Date.now()}`; }; }
  } else {
    const rel = safeRel(url.searchParams.get('path')); if (!rel) return fail(res, 400, 'Bad file path.');
    dest = path.join(root, 'files', rel); after = () => {};
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const before = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
  const full = (need) => `Storage is full. This upload needs ${fmtSize(need)} but only ${fmtSize(Math.max(0, CAP - used + before))} is left of the ${fmtSize(CAP)} limit.`;
  const len = +req.headers['content-length'] || 0;
  if (used - before + len > CAP) { res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' }); return res.end(JSON.stringify({ error: full(len) })); }
  const tmp = dest + '.part'; const ws = fs.createWriteStream(tmp); let n = 0, over = false;
  req.on('data', (c) => {
    n += c.length;
    if (!over && used - before + n > CAP) {
      over = true; req.unpipe(ws); ws.destroy(); try { fs.unlinkSync(tmp); } catch (e) {}
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' }); res.end(JSON.stringify({ error: full(n) }));
    }
  });
  req.pipe(ws);
  ws.on('finish', () => { if (over) return; fs.renameSync(tmp, dest); used += n - before; after(); save(); json(res, 200, { ok: true, size: n }); });
  ws.on('error', () => { if (over) return; try { fs.unlinkSync(tmp); } catch (e) {} fail(res, 500, 'Could not write the file.'); });
  req.on('aborted', () => { ws.destroy(); try { fs.unlinkSync(tmp); } catch (e) {} });
}, 'admin');

/* ---------- real posters + screenshots, found from the uploaded .exe (see artfinder.js) ---------- */
const artfinder = require('./artfinder');
const KEYF = path.join(DATA, 'steamgriddb-key.txt');
const sgdbKey = () => (process.env.STEAMGRIDDB_KEY || (fs.existsSync(KEYF) ? fs.readFileSync(KEYF, 'utf8') : '')).trim();
let artChain = Promise.resolve();
for (const g of db.games || []) if (g.image && g.image.startsWith('/art/')) { delete g.image; delete g.shots; } // drop the old hand-drawn art
const pickExe = (g) => {
  const root = path.join(FILES, 'games', g.id, 'files'); const list = walk(root);
  const exes = list.filter((f) => /\.exe$/i.test(f.path));
  let rel = g.launch && /\.exe$/i.test(g.launch) && list.some((f) => f.path === g.launch) ? g.launch : null;
  if (!rel && exes.length) { const good = exes.filter((f) => !/(unins|setup|redist|dxsetup|crash|helper|dotnet|install)/i.test(f.path)); rel = (good.length ? good : exes).slice().sort((a, b) => b.size - a.size)[0].path; }
  return { rel: rel || '', abs: rel ? path.join(root, ...rel.split('/')) : '', folder: list.length ? list[0].path.split('/')[0] : '' };
};
function fillArt(id, { force = false, query = '' } = {}) {
  const run = async () => {
    const g = gameOf(id); if (!g || (!force && g.image)) return null;
    const ex = pickExe(g);
    const r = await artfinder.findArt({ title: g.title, exeFile: ex.abs, exeRel: ex.rel, folder: ex.folder, query, destDir: path.join(FILES, 'games', id), sgdbKey: sgdbKey() });
    const g2 = gameOf(id); if (!g2) return r;
    g2.artNote = r.note; g2.artStatus = r.status;
    console.log('[art] ' + g2.title + ': ' + r.status + (r.note ? ' - ' + r.note : ''));
    if (r.status === 'ok') {
      const v = Date.now(); if (r.poster) g2.image = `/media/games/${id}/cover.jpg?v=${v}`; else delete g2.image;
      g2.shots = Array.from({ length: r.shots }, (_, n) => `/media/games/${id}/shots/${n}.jpg?v=${v}`); g2.artSource = r.source === 'steamgriddb' ? 'steamgriddb' : 'steam';
      if (r.meta.desc && (!g2.desc || /^added by an admin/i.test(g2.desc))) g2.desc = r.meta.desc;
      if (r.meta.desc && (!g2.tagline || /^new on gamebazaar/i.test(g2.tagline))) g2.tagline = r.meta.desc.split(/(?<=[.!?])\s/)[0].slice(0, 160);
      used = du(FILES);
    }
    save(); return r;
  };
  const p = artChain.then(run, run); artChain = p.catch(() => {}); return p;
}
/* look for images shortly after start, then every 10 minutes (a game with no match is left alone; one that could not reach Steam is tried again) */
const artSweep = () => { for (const g of db.games) if (!g.image && g.artStatus !== 'nomatch') fillArt(g.id).catch(() => {}); };
if (process.env.ART_AUTO !== '0') { setTimeout(artSweep, 2500); setInterval(artSweep, 10 * 60 * 1000).unref(); }
route('POST', /^\/api\/games\/find-art-all$/, async (req, res, u) => {
  const todo = db.games.filter((g) => !g.image);
  for (const g of todo) { g.artStatus = ''; fillArt(g.id).catch(() => {}); }
  addLog(u.handle, 'Started the image search for ' + todo.length + ' games'); save(); json(res, 200, { ok: true, count: todo.length });
}, 'admin');
route('POST', /^\/api\/art-key$/, async (req, res, u) => {
  const b = await readJson(req); const k = String(b.key || '').trim();
  if (k && !/^[\w-]{16,100}$/.test(k)) return fail(res, 400, 'That does not look like a SteamGridDB key.');
  if (k) fs.writeFileSync(KEYF, k, { mode: 0o600 }); else fs.rmSync(KEYF, { force: true });
  for (const g of db.games) if (g.artStatus === 'nomatch' && !g.image) g.artStatus = '';
  addLog(u.handle, k ? 'Saved a SteamGridDB key' : 'Removed the SteamGridDB key'); save(); json(res, 200, { ok: true, sgdb: !!k });
}, 'admin');
route('POST', /^\/api\/games\/([\w-]+)\/find-art$/, async (req, res, u, m) => {
  const g = gameOf(m[1]); if (!g) return fail(res, 404, 'Not found.');
  const b = await readJson(req); const r = await fillArt(g.id, { force: true, query: String(b.q || '').trim().slice(0, 100) });
  addLog(u.handle, `Looked up images for "${g.title}": ${r ? r.status : 'skipped'}`); json(res, 200, { status: r ? r.status : 'skipped', note: r ? r.note : '' });
}, 'admin');
route('POST', /^\/api\/(game|mod)s\/([\w-]+)\/finalize$/, async (req, res, u, m) => {
  const item = m[1] === 'game' ? gameOf(m[2]) : db.mods.find((x) => x.id === m[2]);
  if (!item) return fail(res, 404, 'Not found.');
  const b = await readJson(req);
  const list = walk(path.join(FILES, m[1] + 's', m[2], 'files'));
  const size = list.reduce((n, f) => n + f.size, 0);
  const label = (String(b.name || list[0]?.path || 'upload').slice(0, 80)) + ' · ' + (list.length > 1 ? list.length + ' files · ' : '') + fmtSize(size);
  if (m[1] === 'game') { item.hasBuild = list.length > 0; item.build = label; }
  else { item.hasFiles = list.length > 0; item.fileLabel = label; item.size = Math.max(1, Math.round(size / 1e6)); }
  save(); if (m[1] === 'game' && item.hasBuild && !item.image) fillArt(item.id).catch(() => {});
  json(res, 200, { ok: true, label, count: list.length, size });
}, 'admin');

route('POST', /^\/api\/games\/([\w-]+)\/launch$/, async (req, res, u, m) => {
  const g = gameOf(m[1]); const b = await readJson(req); if (!g) return fail(res, 404, 'Not found.');
  g.launch = String(b.launch || '').trim().slice(0, 300); g.installTo = String(b.installTo || '').trim().slice(0, 200);
  addLog(u.handle, `Set run file for "${g.title}": ${g.launch || '(none)'}`); save(); json(res, 200, { ok: true });
}, 'admin');
route('POST', /^\/api\/games\/([\w-]+)\/approve$/, async (req, res, u, m) => {
  const g = gameOf(m[1]); if (!g) return fail(res, 404, 'Not found.');
  g.draft = false; g.listed = true; addLog(u.handle, `Approved "${g.title}" for the store`); save(); json(res, 200, { ok: true });
}, 'admin');
route('POST', /^\/api\/games\/([\w-]+)\/listed$/, async (req, res, u, m) => {
  const g = gameOf(m[1]); const b = await readJson(req); if (!g) return fail(res, 404, 'Not found.');
  g.listed = !!b.on; addLog(u.handle, `${b.on ? 'Relisted' : 'Delisted'} "${g.title}"`); save(); json(res, 200, { ok: true });
}, 'admin');
route('POST', /^\/api\/games\/([\w-]+)\/delete$/, async (req, res, u, m) => {
  const g = gameOf(m[1]); const b = await readJson(req); if (!g) return fail(res, 404, 'Not found.');
  if (g.listed && !g.draft) return fail(res, 400, 'Delist it first. Only delisted games can be deleted.');
  if (String(b.confirm || '').trim().toLowerCase() !== g.title.toLowerCase()) return fail(res, 400, 'Type the exact game title to confirm.');
  const owners = Object.keys(db.libs).filter((h) => (db.libs[h] || []).some((x) => x.gameId === g.id));
  if (owners.length || db.listings.some((l) => l.gameId === g.id)) return fail(res, 400, `Cannot delete: ${owners.length} player(s) own it or it is on Preloved. Leave it delisted instead.`);
  try { const bd = path.join(DATA, 'backups'); fs.mkdirSync(bd, { recursive: true }); fs.copyFileSync(DBF, path.join(bd, 'before-delete-' + g.id + '.json')); } catch (e) {}
  db.games = db.games.filter((x) => x !== g);
  fs.rmSync(path.join(FILES, 'games', g.id), { recursive: true, force: true }); fs.rmSync(path.join(DATA, 'media', 'games', g.id), { recursive: true, force: true });
  used = du(FILES); addLog(u.handle, `Deleted "${g.title}" for good`); save(); json(res, 200, { ok: true });
}, 'admin');
route('POST', /^\/api\/mods\/([\w-]+)\/review$/, async (req, res, u, m) => {
  const mod = db.mods.find((x) => x.id === m[1]); const b = await readJson(req); if (!mod) return fail(res, 404, 'Not found.');
  if (b.ok) mod.verified = true; else { db.mods = db.mods.filter((x) => x !== mod); fs.rmSync(path.join(FILES, 'mods', mod.id), { recursive: true, force: true }); used = du(FILES); }
  addLog(u.handle, `${b.ok ? 'Approved' : 'Rejected'} mod "${mod.name}"`); save(); json(res, 200, { ok: true });
}, 'admin');
route('POST', /^\/api\/users\/([\w.]+)\/ban$/, async (req, res, u, m) => {
  const t = userOf(m[1]); const b = await readJson(req);
  if (!t || t.role === 'admin') return fail(res, 400, 'That account cannot be banned.');
  const reason = String(b.reason || '').trim().slice(0, 120); if (!reason) return fail(res, 400, 'Give a reason.');
  t.banned = true; t.bans += 1; t.reason = reason;
  const theirs = db.listings.filter((l) => l.seller === t.handle);
  theirs.forEach((l) => { if (l.lib) (db.libs[t.handle] = db.libs[t.handle] || []).unshift(l.lib); });
  db.listings = db.listings.filter((l) => l.seller !== t.handle);
  for (const [k, s] of sessions) if (s.handle === t.handle) sessions.delete(k);
  saveSessions();
  addLog(u.handle, `Banned @${t.handle}: ${reason}${theirs.length ? ` (${theirs.length} listing${theirs.length > 1 ? 's' : ''} removed)` : ''}`); save(); json(res, 200, { ok: true });
}, 'admin');
route('POST', /^\/api\/users\/([\w.]+)\/unban$/, async (req, res, u, m) => {
  const t = userOf(m[1]); if (!t) return fail(res, 404, 'Not found.');
  t.banned = false; t.reason = ''; addLog(u.handle, `Lifted ban on @${t.handle}`); save(); json(res, 200, { ok: true });
}, 'admin');

/* ---------- files: list and download (owners and admins only) ---------- */
const canGet = (u, kind, id) => {
  if (u.role === 'admin') return true;
  const gid = kind === 'game' ? id : (db.mods.find((x) => x.id === id) || {}).gameId;
  return !!gid && owns(u.handle, gid);
};
/* ---------- launcher: install tickets, manifest, launcher file ---------- */
const tickets = new Map(); // token -> { handle, gameId, exp }. A ticket only ever opens one game's files.
const makeTicket = (handle, gameId) => { const t = crypto.randomBytes(24).toString('hex'); tickets.set(t, { handle, gameId, exp: Date.now() + 24 * 36e5 }); for (const [k, v] of tickets) if (v.exp < Date.now()) tickets.delete(k); return t; };
const ticketOf = (req, url) => { const h = /^Bearer (\w+)$/.exec(req.headers.authorization || ''); const t = h ? h[1] : url.searchParams.get('t'); const e = t && tickets.get(t); return e && e.exp > Date.now() ? e : null; };
/* who may fetch this game's files: a valid install ticket for exactly this game, or a signed-in owner/admin */
const whoFor = (req, url, kind, id) => {
  const e = ticketOf(req, url);
  if (e) { const u = userOf(e.handle); return e.gameId === id && kind === 'game' && u && !u.banned && canGet(u, 'game', id) ? u : null; }
  const u = sessionUser(req); return u && canGet(u, kind, id) ? u : null;
};
const b64url = (str) => Buffer.from(str, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
route('POST', /^\/api\/launcher\/ticket$/, async (req, res, u) => {
  const b = await readJson(req);
  if (!gameOf(b.gameId) || !canGet(u, 'game', b.gameId)) return fail(res, 403, 'Own the game to install it.');
  json(res, 200, { token: makeTicket(u.handle, b.gameId) });
});
route('GET', /^\/api\/launcher\/manifest\/([\w-]+)$/, async (req, res, _u, m, url) => {
  const u = whoFor(req, url, 'game', m[1]);
  if (!u) return fail(res, 403, 'This install link has expired, or you do not own the game. Press Install on the website again.');
  const g = gameOf(m[1]); if (!g) return fail(res, 404, 'Game not found.');
  const files = walk(path.join(FILES, 'games', g.id, 'files')).sort((a, b) => (a.path < b.path ? -1 : 1));
  json(res, 200, { id: g.id, title: g.title, launch: g.launch || '', installTo: g.installTo || '', files, total: files.reduce((n, f) => n + f.size, 0) });
}, 'none');
route('GET', /^\/api\/launcher\/download$/, async (req, res, u, m, url) => {
  let src; try { src = fs.readFileSync(path.join(__dirname, 'launcher', 'GameBazaar-Launcher.cmd'), 'utf8'); } catch (e) { return fail(res, 404, 'The launcher file is missing from this server.'); }
  const gid = url.searchParams.get('game') || ''; const origin = url.searchParams.get('o') || '';
  let embed = '';
  if (/^https?:\/\/[\w.:\[\]-]+$/.test(origin)) embed = 'gamebazaar://open/' + b64url(origin) + (gid && gameOf(gid) ? '/' + gid : '');
  const body = src.replace('@@EMBED@@', embed).replace(/\r?\n/g, '\r\n');
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="GameBazaar-Launcher.cmd"', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
});

route('GET', /^\/api\/files\/(game|mod)\/([\w-]+)$/, async (req, res, u, m) => {
  if (!canGet(u, m[1], m[2])) return fail(res, 403, 'Own the game to download its files.');
  json(res, 200, { files: walk(path.join(FILES, m[1] + 's', m[2], 'files')).slice(0, 1000) });
});

/* One-click download of a whole folder as a .zip. Streamed, stored (no compression), ZIP64 so it can pass 4 GB. */
const CRCT = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; } return t; })();
const dosTime = (d) => ({ t: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), d: (((d.getFullYear() - 1980) & 127) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() });
function zipPieces(name) {
  const nb = Buffer.from(name, 'utf8');
  const local = (dt) => { const b = Buffer.alloc(30 + nb.length + 20); b.writeUInt32LE(0x04034b50, 0); b.writeUInt16LE(45, 4); b.writeUInt16LE(0x0808, 6); b.writeUInt16LE(0, 8); b.writeUInt16LE(dt.t, 10); b.writeUInt16LE(dt.d, 12); b.writeUInt32LE(0, 14); b.writeUInt32LE(0xffffffff, 18); b.writeUInt32LE(0xffffffff, 22); b.writeUInt16LE(nb.length, 26); b.writeUInt16LE(20, 28); nb.copy(b, 30); b.writeUInt16LE(1, 30 + nb.length); b.writeUInt16LE(16, 32 + nb.length); return b; };
  const desc = (crc, size) => { const b = Buffer.alloc(24); b.writeUInt32LE(0x08074b50, 0); b.writeUInt32LE(crc, 4); b.writeBigUInt64LE(BigInt(size), 8); b.writeBigUInt64LE(BigInt(size), 16); return b; };
  const central = (dt, crc, size, off) => { const b = Buffer.alloc(46 + nb.length + 28); b.writeUInt32LE(0x02014b50, 0); b.writeUInt16LE(45, 4); b.writeUInt16LE(45, 6); b.writeUInt16LE(0x0808, 8); b.writeUInt16LE(0, 10); b.writeUInt16LE(dt.t, 12); b.writeUInt16LE(dt.d, 14); b.writeUInt32LE(crc, 16); b.writeUInt32LE(0xffffffff, 20); b.writeUInt32LE(0xffffffff, 24); b.writeUInt16LE(nb.length, 28); b.writeUInt16LE(28, 30); b.writeUInt32LE(0xffffffff, 42); nb.copy(b, 46); const x = 46 + nb.length; b.writeUInt16LE(1, x); b.writeUInt16LE(24, x + 2); b.writeBigUInt64LE(BigInt(size), x + 4); b.writeBigUInt64LE(BigInt(size), x + 12); b.writeBigUInt64LE(BigInt(off), x + 20); return b; };
  return { nb, local, desc, central };
}
async function sendZip(res, root, files, zipName) {
  const items = files.map((f) => ({ ...f, p: zipPieces(f.path), dt: dosTime(fs.statSync(path.join(root, f.path)).mtime) }));
  let total = 22 + 20 + 56;
  for (const it of items) total += 30 + it.p.nb.length + 20 + it.size + 24 + 46 + it.p.nb.length + 28;
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': total, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}` });
  let gone = false; res.on('close', () => { gone = true; });
  const out = async (buf) => { if (gone) throw new Error('gone'); if (!res.write(buf)) await new Promise((ok) => res.once('drain', ok)); };
  let off = 0; const cd = [];
  try {
    for (const it of items) {
      const h = it.p.local(it.dt); await out(h); const start = off; off += h.length;
      let c = 0xffffffff, got = 0;
      for await (const chunk of fs.createReadStream(path.join(root, it.path))) { for (let i = 0; i < chunk.length; i++) c = CRCT[(c ^ chunk[i]) & 0xff] ^ (c >>> 8); got += chunk.length; off += chunk.length; await out(chunk); }
      if (got !== it.size) throw new Error('file changed during download');
      const crc = (c ^ 0xffffffff) >>> 0; const d = it.p.desc(crc, got); await out(d); off += d.length;
      cd.push(it.p.central(it.dt, crc, got, start));
    }
    const cdSize = cd.reduce((n, b) => n + b.length, 0);
    for (const b of cd) await out(b);
    const z = Buffer.alloc(56 + 20 + 22);
    z.writeUInt32LE(0x06064b50, 0); z.writeBigUInt64LE(44n, 4); z.writeUInt16LE(45, 12); z.writeUInt16LE(45, 14); z.writeBigUInt64LE(BigInt(items.length), 24); z.writeBigUInt64LE(BigInt(items.length), 32); z.writeBigUInt64LE(BigInt(cdSize), 40); z.writeBigUInt64LE(BigInt(off), 48);
    z.writeUInt32LE(0x07064b50, 56); z.writeBigUInt64LE(BigInt(off + cdSize), 64); z.writeUInt32LE(1, 72);
    z.writeUInt32LE(0x06054b50, 76); z.writeUInt16LE(0xffff, 84); z.writeUInt16LE(0xffff, 86); z.writeUInt32LE(0xffffffff, 88); z.writeUInt32LE(0xffffffff, 92);
    await out(z); res.end();
  } catch (e) { res.destroy(); }
}
route('GET', /^\/api\/zip\/(game|mod)\/([\w-]+)$/, async (req, res, u, m) => {
  if (!canGet(u, m[1], m[2])) return fail(res, 403, 'Own the game to download its files.');
  const root = path.join(FILES, m[1] + 's', m[2], 'files'); const list = walk(root);
  if (!list.length) return fail(res, 404, 'No files were uploaded yet.');
  const item = m[1] === 'game' ? gameOf(m[2]) : db.mods.find((x) => x.id === m[2]);
  await sendZip(res, root, list, ((item.title || item.name || m[2]).replace(/[^\w .-]+/g, '') || 'download') + '.zip');
});
route('GET', /^\/api\/download\/(game|mod)\/([\w-]+)\/(.+)$/, async (req, res, _u, m, url) => {
  if (!whoFor(req, url, m[1], m[2])) return fail(res, 403, 'Own the game to download its files.');
  const rel = safeRel(decodeURIComponent(m[3])); if (!rel) return fail(res, 400, 'Bad path.');
  const root = path.join(FILES, m[1] + 's', m[2], 'files'); const file = path.join(root, rel);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return fail(res, 404, 'File not found.');
  const size = fs.statSync(file).size; const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  const head = { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`, 'Accept-Ranges': 'bytes' };
  if (range && (range[1] || range[2])) {
    const start = range[1] ? +range[1] : size - +range[2], end = range[1] && range[2] ? Math.min(+range[2], size - 1) : size - 1;
    if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    fs.createReadStream(file, { start, end }).pipe(res);
  } else { res.writeHead(200, { ...head, 'Content-Length': size }); fs.createReadStream(file).pipe(res); }
}, 'none');

/* ---------- static files ---------- */
function serveStatic(req, res, url) {
  let file;
  if (url.pathname.startsWith('/media/')) {
    const rel = safeRel(decodeURIComponent(url.pathname.slice(7)));
    if (!rel || !/^(games\/[\w-]+\/(cover\.\w+|shots\/\d\.\w+))$/.test(rel)) { res.writeHead(404); return res.end(); }
    file = path.join(FILES, rel);
  } else file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!file.startsWith(PUBLIC + path.sep) && !file.startsWith(FILES + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': url.pathname.startsWith('/media/') ? 'public, max-age=3600' : 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------- server ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname); if (!m) continue;
      let u = null;
      if (r.auth !== 'none') {
        u = sessionUser(req);
        if (!u) return fail(res, 401, 'Sign in first.');
        if (r.auth === 'admin' && u.role !== 'admin') return fail(res, 403, 'Admins only.');
      }
      return await r.fn(req, res, u, m, url);
    }
    fail(res, 404, 'No such endpoint.');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) fail(res, 500, 'Server error.');
  }
});
server.requestTimeout = 0; // large uploads can take a long time
server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  GameBazaar is running.\n');
  console.log('  On this computer:   http://localhost:' + PORT);
  for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log('  On your network:    http://' + i.address + ':' + PORT + '   (give this one to your friend)');
  console.log('\n  Data and uploaded files are stored in: ' + DATA);
  if (FRESH && OLD_DATA.length) {
    console.log('\n  !! This is a NEW, EMPTY data folder, but older data was found:');
    OLD_DATA.forEach((d) => console.log('       ' + d));
    console.log('  To keep your games, accounts and images: close this window, copy that old "data" folder');
    console.log('  into this server folder (replace the new one), then start again.\n');
  }
  console.log('  Press Ctrl+C to stop.\n');
});
