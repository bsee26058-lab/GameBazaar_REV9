'use strict';
/* Finds the real poster and screenshots for an uploaded game.
   1. reads the .exe's version info (product name, description) and file name,
   2. searches the Steam store for that name (public store API, no key needed),
   3. downloads the poster + 3 screenshots into the server's own storage, so the site never depends on
      Steam being reachable afterwards.
   Needs internet on the host computer only at the moment it runs. */
const https = require('https'); const http = require('http'); const fs = require('fs'); const path = require('path');
const STORE = process.env.ART_STORE || 'https://store.steampowered.com';
const CDN = process.env.ART_CDN || 'https://cdn.cloudflare.steamstatic.com';

const get = (url, { max = 12e6, hops = 3 } = {}) => new Promise((resolve, reject) => {
  let u; try { u = new URL(url); } catch (e) { return reject(Object.assign(new Error('bad url'), { net: false })); }
  const lib = u.protocol === 'http:' ? http : https;
  const req = lib.get(u, { headers: { 'User-Agent': 'Mozilla/5.0 GameBazaar-test-server', 'Accept-Language': 'en' }, timeout: 15000 }, (r) => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && hops > 0) { r.resume(); return resolve(get(new URL(r.headers.location, u).href, { max, hops: hops - 1 })); }
    const parts = []; let n = 0;
    r.on('data', (d) => { n += d.length; if (n > max) { req.destroy(Object.assign(new Error('too big'), { net: false })); } else parts.push(d); });
    r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(parts) }));
    r.on('error', (e) => reject(Object.assign(e, { net: true })));
  });
  req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { net: true })));
  req.on('error', (e) => reject(Object.assign(e, { net: e.net !== false })));
});

/* ---- .exe version info (product name etc.) ---- */
function readExeInfo(file) {
  const out = {};
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const hdr = Buffer.alloc(8192); const got = fs.readSync(fd, hdr, 0, 8192, 0);
    if (got < 256 || hdr.readUInt16LE(0) !== 0x5a4d) return out;
    const pe = hdr.readUInt32LE(0x3c);
    if (pe + 24 > got || hdr.toString('latin1', pe, pe + 4) !== 'PE\0\0') return out;
    const nsec = hdr.readUInt16LE(pe + 6), opt = hdr.readUInt16LE(pe + 20), tab = pe + 24 + opt;
    let rs = null;
    for (let i = 0; i < nsec && tab + i * 40 + 40 <= got; i++) {
      const o = tab + i * 40; const name = hdr.toString('latin1', o, o + 8).replace(/\0+$/, '');
      if (name === '.rsrc') rs = { size: hdr.readUInt32LE(o + 16), ptr: hdr.readUInt32LE(o + 20) };
    }
    if (!rs || !rs.size) return out;
    const len = Math.min(rs.size, 48 * 1024 * 1024); const buf = Buffer.alloc(len);
    const r = fs.readSync(fd, buf, 0, len, rs.ptr); const b = buf.subarray(0, r);
    for (const key of ['ProductName', 'FileDescription', 'CompanyName', 'OriginalFilename', 'InternalName']) {
      const k = Buffer.from(key, 'utf16le'); let idx = b.indexOf(k);
      while (idx >= 0) {
        let p = idx + k.length + 2;
        while (p + 1 < b.length && b[p] === 0 && b[p + 1] === 0) p += 2;
        let e = p; while (e + 1 < b.length && !(b[e] === 0 && b[e + 1] === 0) && e - p < 400) e += 2;
        const v = b.toString('utf16le', p, e).trim();
        if (/[A-Za-z]{2}/.test(v) && !/[\u0000-\u0008]/.test(v) && v.length < 120 && !/^(ProductVersion|FileVersion|LegalCopyright|Comments|CompanyName|FileDescription|InternalName|OriginalFilename|ProductName)$/.test(v)) { out[key] = v; break; }
        idx = b.indexOf(k, idx + 2);
      }
    }
  } catch (e) { /* unreadable exe: fall back to names */ }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {} }
  return out;
}

/* ---- names to try ---- */
const GENERIC = /^(application|launcher|game|setup|installer|unity|unreal engine|windows|microsoft|player|client|loader|start|run|main|app|shipping|win64|x64)$/i;
const norm = (s) => String(s || '').toLowerCase().replace(/[™®©]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\b(the|edition|game of the year|goty|definitive|remastered|special|complete)\b/g, ' ').replace(/\s+/g, ' ').trim();
const fromFile = (f) => String(f || '').replace(/\\/g, '/').split('/').pop().replace(/\.(exe|bat|msi|lnk|zip|rar|7z)$/i, '')
  .replace(/[-_. ](win(64|32)?|x64|x86|shipping|ship|launcher|client|game|release|steam|gog|setup|installer|v?\d+(\.\d+)*)\b/gi, ' ')
  .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();
function candidates({ title, info = {}, exe = '', folder = '', query = '' }) {
  const list = [];
  const add = (s, why) => { s = String(s || '').trim(); if (s.length < 3 || GENERIC.test(s)) return; if (!list.some((x) => norm(x.name) === norm(s))) list.push({ name: s, why }); };
  if (query) add(query, 'typed name');
  add(info.ProductName, 'exe product name'); add(info.FileDescription, 'exe description'); add(info.InternalName, 'exe internal name');
  add(title, 'game title'); add(fromFile(exe), 'exe file name'); add(fromFile(folder), 'folder name');
  return list;
}
const score = (a, b) => {
  a = norm(a); b = norm(b); if (!a || !b) return 0; if (a === b) return 1;
  const A = new Set(a.split(' ')), B = new Set(b.split(' ')); let i = 0; A.forEach((t) => B.has(t) && i++);
  const jac = i / (A.size + B.size - i);
  const sub = (a.includes(b) || b.includes(a)) ? 0.75 : 0;
  return Math.max(jac, sub);
};
const BAD = /\b(soundtrack|ost|dlc|demo|artbook|art book|bundle|season pass|expansion|upgrade|pack|server|sdk|playtest|beta)\b/i;

async function search(q) {
  const r = await get(`${STORE}/api/storesearch/?term=${encodeURIComponent(q)}&l=english&cc=us`);
  if (r.status !== 200) throw Object.assign(new Error('store search HTTP ' + r.status), { net: true });
  const j = JSON.parse(r.body.toString('utf8'));
  return (j.items || []).filter((x) => x && x.id && x.name && (!x.type || x.type === 'app'));
}
async function details(id) {
  const r = await get(`${STORE}/api/appdetails?appids=${id}&l=english&cc=us`);
  if (r.status !== 200) throw Object.assign(new Error('store details HTTP ' + r.status), { net: true });
  const j = JSON.parse(r.body.toString('utf8'));
  const d = j[id] && j[id].success ? j[id].data : null; if (!d) throw Object.assign(new Error('no details'), { net: false });
  return d;
}
const isImg = (b) => b && b.length > 2000 && ((b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x89 && b[1] === 0x50));
async function pic(url) { try { const r = await get(url); return r.status === 200 && isImg(r.body) ? r.body : null; } catch (e) { if (e.net) throw e; return null; } }

/* Returns { status: 'ok'|'nomatch'|'offline', matched, why, tried, note, meta } and writes images into destDir (cover.jpg, shots/0..2.jpg). */
async function findArt({ title, exeFile = '', exeRel = '', folder = '', query = '', destDir }) {
  const info = exeFile ? readExeInfo(exeFile) : {};
  const names = candidates({ title, info, exe: exeRel, folder, query });
  const tried = names.map((n) => n.name);
  if (!names.length) return { status: 'nomatch', tried, note: 'No usable name found in the upload.' };
  let best = null;
  try {
    for (let k = 0; k < names.length && k < 5; k++) {
      const n = names[k]; const items = await search(n.name);
      for (const it of items.slice(0, 8)) {
        let s = score(n.name, it.name); if (BAD.test(it.name) && !BAD.test(n.name)) s -= 0.4; s -= k * 0.02;
        if (!best || s > best.s) best = { s, id: it.id, name: it.name, why: n.why, from: n.name };
      }
      if (best && best.s >= 0.99) break;
    }
    if (!best || best.s < 0.6) return { status: 'nomatch', tried, note: 'No confident match on Steam for: ' + tried.slice(0, 4).join(', ') + '. Type the game name and press Find images.' };
    const d = await details(best.id);
    const poster = (await pic(`${CDN}/steam/apps/${best.id}/library_600x900_2x.jpg`)) || (await pic(`${CDN}/steam/apps/${best.id}/library_600x900.jpg`)) || (d.header_image ? await pic(d.header_image.split('?')[0]) : null);
    const shots = [];
    for (const s of (d.screenshots || []).slice(0, 3)) { const b = await pic((s.path_full || '').split('?')[0]); if (b) shots.push(b); }
    if (!poster && !shots.length) return { status: 'nomatch', tried, note: `Matched "${best.name}" but Steam has no downloadable images.` };
    fs.mkdirSync(path.join(destDir, 'shots'), { recursive: true });
    for (const f of fs.readdirSync(destDir)) if (/^cover\./.test(f)) fs.rmSync(path.join(destDir, f), { force: true });
    for (const f of fs.readdirSync(path.join(destDir, 'shots'))) fs.rmSync(path.join(destDir, 'shots', f), { force: true });
    if (poster) fs.writeFileSync(path.join(destDir, 'cover.jpg'), poster);
    shots.forEach((b, i) => fs.writeFileSync(path.join(destDir, 'shots', i + '.jpg'), b));
    return { status: 'ok', matched: best.name, appid: best.id, why: `${best.why} "${best.from}"`, tried, poster: !!poster, shots: shots.length,
      meta: { desc: d.short_description || '', developers: d.developers || [], publishers: d.publishers || [] },
      note: `Matched "${best.name}" on Steam (from ${best.why}: "${best.from}")` };
  } catch (e) {
    if (e.net) return { status: 'offline', tried, note: 'Could not reach the Steam store (' + e.message + '). Will retry next start.' };
    return { status: 'nomatch', tried, note: 'Lookup failed: ' + e.message };
  }
}
module.exports = { findArt, readExeInfo, candidates, score, norm };
