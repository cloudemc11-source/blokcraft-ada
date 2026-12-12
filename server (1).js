// Blokcraft sunucusu — bağımlılık yok, sadece Node.js (18+) gerekir.
// Çalıştır:  node server.js   (PORT ortam değişkeniyle port değiştirilir)
// Aynı klasördeki index.html oyunu da bu sunucu verir.
const http = require('http'), fs = require('fs'), path = require('path'),
  crypto = require('crypto'), os = require('os');
const PORT = process.env.PORT || 3000, MAXP = 200, GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const rooms = new Map(), all = new Set();
let nid = 0;

const server = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  let hf = 'index.html';
  try { if (!fs.existsSync(path.join(__dirname, hf))) hf = fs.readdirSync(__dirname).find(f => /^index.*\.html$/i.test(f)) || hf; } catch {}
  fs.readFile(path.join(__dirname, hf), (e, d) => {
    if (e) { res.writeHead(404); return res.end('index.html bulunamadi'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(d);
  });
});

// ---- minimal WebSocket (RFC 6455) ----
function enc(op, p) {
  const n = p.length; let h;
  if (n < 126) h = Buffer.from([128 | op, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 128 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 128 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, p]);
}
function parse(c) {
  const b = c.buf; if (b.length < 2) return null;
  const fin = !!(b[0] & 128), op = b[0] & 15, masked = !!(b[1] & 128);
  let len = b[1] & 127, o = 2;
  if (len === 126) { if (b.length < 4) return null; len = b.readUInt16BE(2); o = 4; }
  else if (len === 127) { if (b.length < 10) return null; len = Number(b.readBigUInt64BE(2)); o = 10; }
  if (len > 1e6) { c.sock.destroy(); return null; }
  const need = o + (masked ? 4 : 0) + len; if (b.length < need) return null;
  let p = b.subarray(o + (masked ? 4 : 0), need);
  if (masked) { const m = b.subarray(o, o + 4); p = Buffer.from(p); for (let i = 0; i < p.length; i++) p[i] ^= m[i & 3]; }
  c.buf = b.subarray(need);
  return { fin, op, p };
}
const send = (c, o) => {
  if (c.sock.destroyed || !c.sock.writable) return;
  if (c.sock.writableLength > 64e6) return c.sock.destroy(); // çok yavaş istemci
  c.sock.write(enc(1, Buffer.from(JSON.stringify(o))));
};

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return sock.destroy();
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
    crypto.createHash('sha1').update(key + GUID).digest('base64') + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = { sock, id: String(++nid), room: null, buf: Buffer.alloc(0), frag: [], alive: true };
  all.add(c);
  sock.on('data', d => {
    c.alive = true; c.buf = Buffer.concat([c.buf, d]);
    if (c.buf.length > 2e6) return sock.destroy();
    let f; while ((f = parse(c))) frame(c, f);
  });
  sock.on('close', () => { all.delete(c); drop(c); });
  sock.on('error', () => sock.destroy());
});

function frame(c, { fin, op, p }) {
  if (op === 8) { c.sock.end(enc(8, Buffer.alloc(0))); return; }
  if (op === 9) { c.sock.write(enc(10, p)); return; }
  if ((op === 0 || op === 1)) {
    c.frag.push(p); if (!fin) return;
    const s = Buffer.concat(c.frag).toString(); c.frag = []; msg(c, s);
  }
}


// ---- Ada lobisi (sahipsiz, 200 oyuncu) + Bed Wars (4 oyuncu başlayınca) ----
const peers = new Map(), queue = [];
const total = () => { let n = 0; for (const c of all) if (c.room) n++; return n; };
const bcast = (o, except) => { for (const p of peers.values()) if (p !== except) send(p, o); };
const qUpd = () => queue.forEach(q => send(q, { op: 'bwq', n: queue.length }));
function toLobby(c) { c.match = null; peers.set(c.id, c); }
function startMatch() {
  const mem = queue.splice(0, 4);
  const m = { mem, beds: [true, true, true, true], out: new Set(), over: false };
  mem.forEach((c, i) => { c.match = m; c.team = i; peers.delete(c.id); bcast({ op: 'left', id: c.id }); });
  const names = mem.map(c => c.name || 'Oyuncu');
  mem.forEach((c, i) => send(c, { op: 'bwstart', team: i, ids: mem.map(x => x.id), names }));
  qUpd();
}
function mState(m) { const o = { op: 'bwst', beds: m.beds, out: [...m.out] }; m.mem.forEach(c => { if (c.match === m) send(c, o); }); }
function checkEnd(m) {
  if (m.over) return;
  const alive = m.mem.filter(c => c.match === m && !m.out.has(c.team));
  if (alive.length <= 1) { m.over = true; const w = alive[0]; if (w) { send(w, { op: 'bwend', win: 1 }); toLobby(w); } }
}
function eliminate(c) {
  const m = c.match; if (!m || m.out.has(c.team)) return;
  m.out.add(c.team); send(c, { op: 'bwout' }); toLobby(c); mState(m); checkEnd(m);
}
function msg(c, s) {
  let d; try { d = JSON.parse(s); } catch { return; }
  if (d.op === 'island' && !c.room) {
    if (total() >= MAXP) return send(c, { op: 'err', e: 'full' });
    c.room = 'ADA'; c.name = String(d.name || 'Oyuncu').slice(0, 16); toLobby(c);
    send(c, { op: 'joined', room: 'ADA', id: c.id });
  } else if (d.op === 'queue' && c.room && !c.match && !queue.includes(c)) {
    queue.push(c); qUpd(); if (queue.length >= 4) startMatch();
  } else if (d.op === 'unqueue') {
    const i = queue.indexOf(c); if (i >= 0) { queue.splice(i, 1); send(c, { op: 'bwq', n: 0, off: 1 }); qUpd(); }
  } else if (d.op === 'bw' && c.match) {
    const m = c.match;
    if (d.k === 'bed') { const t = d.team | 0; if (t >= 0 && t < 4 && t !== c.team && m.beds[t]) { m.beds[t] = false; mState(m); } }
    else if (d.k === 'died') { if (!m.beds[c.team]) eliminate(c); }
  } else if (d.op === 'msg' && c.room && d.m && typeof d.m === 'object') {
    const m = d.m;
    if (m.t === 'w' || m.t === 'e' || m.t === 's') return;
    const o = { op: 'msg', from: c.id, m };
    const grp = c.match ? c.match.mem.filter(x => x.match === c.match) : [...peers.values()];
    if (d.to) { const t = grp.find(x => x.id === String(d.to)); if (t) send(t, o); }
    else for (const p of grp) if (p !== c) send(p, o);
  }
}
function drop(c) {
  if (!c.room) return; c.room = null;
  const i = queue.indexOf(c); if (i >= 0) { queue.splice(i, 1); qUpd(); }
  if (c.match) { const m = c.match; c.match = null; if (!m.out.has(c.team)) { m.out.add(c.team); mState(m); checkEnd(m); } }
  peers.delete(c.id); bcast({ op: 'left', id: c.id });
}

// bağlantıları canlı tut (Render vb. boşta kalan bağlantıyı keser)
setInterval(() => {
  for (const c of all) {
    if (!c.alive) { c.sock.destroy(); continue; }
    c.alive = false; if (c.sock.writable) c.sock.write(enc(9, Buffer.alloc(0)));
  }
}, 25000);

server.listen(PORT, '0.0.0.0', () => {
  console.log('Blokcraft sunucusu hazır, port ' + PORT);
  console.log('  Bu cihazda:  http://localhost:' + PORT);
  for (const l of Object.values(os.networkInterfaces()))
    for (const a of l) if (a.family === 'IPv4' && !a.internal) console.log('  Aynı Wi-Fi:  http://' + a.address + ':' + PORT);
});
