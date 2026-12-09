'use strict';
// Christmas Curves: backup party game. Everyone steers a line, last one alive wins the round.
// Server-authoritative, 30 ticks per second, over a tiny built-in WebSocket server (no dependencies).
const crypto = require('crypto');

const W = 1200, H = 760, SPEED = 82, TURN = 2.7, R = 3, HZ = 30, MAX_PLAYERS = 20;
const COLORS = ['#ff4d4d', '#ffd23f', '#4dd0e1', '#7cfc00', '#ff8fd0', '#ffa94d', '#b388ff', '#ffffff', '#40e0a0', '#ff6f91', '#9ad0ff', '#e6ee9c', '#ff7043', '#80cbc4', '#c0ca33', '#ce93d8', '#a1887f', '#90a4ae', '#f06292', '#4db6ac'];
const G = { phase: 'lobby', players: new Map(), round: 0, rounds: 10, tick: 0, until: 0, winner: null, seq: 0, hostKey: '' };
const conns = new Set();
const owner = new Uint8Array(W * H), stamp = new Uint32Array(W * H);

// ---------------------------------------------------------------- minimal WebSocket server
function encode(data, op) {
  const p = Buffer.isBuffer(data) ? data : Buffer.from(data); let h;
  if (p.length < 126) h = Buffer.from([128 | (op || 1), p.length]);
  else if (p.length < 65536) { h = Buffer.alloc(4); h[0] = 128 | (op || 1); h[1] = 126; h.writeUInt16BE(p.length, 2); }
  else { h = Buffer.alloc(10); h[0] = 128 | (op || 1); h[1] = 127; h.writeUInt32BE(0, 2); h.writeUInt32BE(p.length, 6); }
  return Buffer.concat([h, p]);
}
function raw(c, buf) { if (c.open) { try { c.socket.write(buf); } catch (e) { /* closing */ } } }
const send = (c, obj) => raw(c, encode(JSON.stringify(obj)));
function broadcast(obj) { const b = encode(JSON.stringify(obj)); for (const c of conns) raw(c, b); }
function drop(c) { if (!c.open) return; c.open = false; conns.delete(c); try { c.socket.destroy(); } catch (e) { /* gone */ } pushState(); }
function parse(c) {
  for (;;) {
    const b = c.buf; if (b.length < 2) return;
    const op = b[0] & 15, masked = b[1] & 128; let len = b[1] & 127, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; } else if (len === 127) return drop(c);
    if (len > 4096) return drop(c);
    const start = off + (masked ? 4 : 0), need = start + len; if (b.length < need) return;
    const payload = Buffer.from(b.subarray(start, need));
    if (masked) { const m = b.subarray(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3]; }
    c.buf = b.subarray(need);
    if (op === 8) return drop(c);
    if (op === 9) { raw(c, encode(payload, 10)); continue; }
    if (op === 1) { let m; try { m = JSON.parse(payload.toString('utf8')); } catch (e) { continue; } try { onMsg(c, m); } catch (e) { console.error('curves message error', e); } }
  }
}
function upgrade(req, socket) {
  const key = req.headers['sec-websocket-key']; if (!key) return socket.destroy();
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  socket.setNoDelay(true);
  const c = { socket, buf: Buffer.alloc(0), pid: null, open: true };
  conns.add(c);
  socket.on('data', (d) => { c.buf = Buffer.concat([c.buf, d]); parse(c); });
  socket.on('close', () => drop(c)); socket.on('error', () => drop(c));
}

// ---------------------------------------------------------------- game
const online = (p) => !!(p.conn && p.conn.open);
const cleanName = (s) => String(s || '').replace(/[<>&"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
function stateMsg() {
  return { t: 's', phase: G.phase, round: G.round, rounds: G.rounds, winner: G.winner, left: Math.max(0, G.until - Date.now()),
    players: [...G.players.values()].map((p) => ({ id: p.id, name: p.name, color: p.color, score: p.score, alive: p.alive, on: online(p), host: p.isHost })) };
}
function pushState() { broadcast(stateMsg()); }

function onMsg(c, m) {
  if (m.t === 'join') {
    let p = m.token && [...G.players.values()].find((x) => x.token === m.token);
    if (!p) {
      const name = cleanName(m.name); if (!name) return send(c, { t: 'err', text: 'Please enter your name' });
      const same = [...G.players.values()].find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (same && online(same)) return send(c, { t: 'err', text: 'That name is already playing. Pick another one.' });
      if (same) p = same;
      else {
        if (G.players.size >= MAX_PLAYERS) return send(c, { t: 'err', text: 'The game is full (20 players)' });
        const used = new Set([...G.players.values()].map((x) => x.color));
        p = { id: ++G.seq, token: crypto.randomBytes(10).toString('hex'), name, color: COLORS.find((x) => !used.has(x)) || '#ffffff', score: 0, alive: false, x: 0, y: 0, a: 0, dir: 0, trail: [], isHost: false, conn: null, drawLeft: 0, gapLeft: 0 };
        G.players.set(p.id, p);
      }
    }
    if (p.conn && p.conn !== c) drop(p.conn);
    p.conn = c; c.pid = p.id;
    if (m.hostKey && m.hostKey === G.hostKey) p.isHost = true;
    send(c, { t: 'hello', id: p.id, token: p.token, W, H, R });
    if (G.phase === 'countdown' || G.phase === 'playing' || G.phase === 'roundEnd') {
      const trails = {}; for (const q of G.players.values()) if (q.trail.length) trails[q.id] = q.trail;
      send(c, { t: 'snap', trails });
    }
    return pushState();
  }
  const p = G.players.get(c.pid); if (!p) return;
  if (m.t === 'in') { p.dir = m.d < 0 ? -1 : m.d > 0 ? 1 : 0; return; }
  if (m.t === 'host' && p.isHost) {
    if (m.cmd === 'start' && (G.phase === 'lobby' || G.phase === 'final')) { for (const q of G.players.values()) q.score = 0; G.round = 0; startRound(); }
    if (m.cmd === 'rounds') { const v = Math.round(Number(m.value)); if (v >= 1 && v <= 30) G.rounds = v; }
    if (m.cmd === 'reset') { G.phase = 'lobby'; G.round = 0; G.winner = null; for (const q of [...G.players.values()]) { q.score = 0; q.alive = false; q.trail = []; if (!online(q)) G.players.delete(q.id); } }
    if (m.cmd === 'kick') { const q = G.players.get(Number(m.id)); if (q) { if (q.conn) drop(q.conn); G.players.delete(q.id); } }
    pushState();
  }
}

function startRound() {
  owner.fill(0); stamp.fill(0);
  G.round++; G.winner = null; G.tick = 0;
  const spawns = [], pts = [];
  for (const p of G.players.values()) {
    p.alive = false; p.trail = []; p.dir = 0;
    if (!online(p)) continue;
    let x, y, tries = 0;
    do { x = 130 + Math.random() * (W - 260); y = 110 + Math.random() * (H - 220); tries++; } while (tries < 60 && pts.some((q) => (q[0] - x) ** 2 + (q[1] - y) ** 2 < 95 * 95));
    pts.push([x, y]);
    p.x = x; p.y = y; p.a = Math.atan2(H / 2 - y, W / 2 - x) + (Math.random() - 0.5) * 2.2; p.alive = true;
    p.drawLeft = HZ * (1.6 + Math.random() * 2.2); p.gapLeft = 0;
    spawns.push([p.id, Math.round(x), Math.round(y), +p.a.toFixed(2)]);
  }
  G.participants = spawns.length;
  G.phase = 'countdown'; G.until = Date.now() + 3600;
  broadcast({ t: 'round', n: G.round, rounds: G.rounds, spawns });
  pushState();
}

function hit(p, x, y) {
  if (x < R || y < R || x > W - R || y > H - R) return true;
  const cx = Math.round(x), cy = Math.round(y);
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    if (dx * dx + dy * dy > 4) continue;
    const i = (cy + dy) * W + cx + dx, o = owner[i];
    if (o && !(o === p.id && G.tick - stamp[i] < 12)) return true;
  }
  return false;
}
function mark(p, x, y) {
  const cx = Math.round(x), cy = Math.round(y);
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    if (dx * dx + dy * dy > R * R) continue;
    const xx = cx + dx, yy = cy + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
    const i = yy * W + xx; if (!owner[i] || owner[i] === p.id) { owner[i] = p.id; stamp[i] = G.tick; }
  }
}

function step() {
  const now = Date.now();
  if (G.phase === 'countdown') { if (now >= G.until) { G.phase = 'playing'; pushState(); } return; }
  if (G.phase === 'roundEnd') { if (now >= G.until) { if (G.round >= G.rounds) { G.phase = 'final'; pushState(); } else startRound(); } return; }
  if (G.phase !== 'playing') return;
  G.tick++;
  const dt = 1 / HZ, pos = [], dead = [];
  for (const p of G.players.values()) {
    if (!p.alive) continue;
    p.a += p.dir * TURN * dt;
    const nx = p.x + Math.cos(p.a) * SPEED * dt, ny = p.y + Math.sin(p.a) * SPEED * dt;
    let gap = 0;
    if (p.gapLeft > 0) { p.gapLeft--; gap = 1; if (p.gapLeft === 0) p.drawLeft = HZ * (1.6 + Math.random() * 2.2); }
    else if (--p.drawLeft <= 0) p.gapLeft = Math.round(HZ * 0.3);
    if (hit(p, nx, ny)) { dead.push(p); continue; }
    p.x = nx; p.y = ny;
    if (!gap) mark(p, nx, ny);
    const pt = [Math.round(nx * 10) / 10, Math.round(ny * 10) / 10, gap];
    p.trail.push(pt); pos.push([p.id, pt[0], pt[1], gap]);
  }
  for (const p of dead) p.alive = false;
  const alive = [...G.players.values()].filter((p) => p.alive);
  if (dead.length) for (const p of alive) p.score += dead.length;
  broadcast({ t: 'k', p: pos, d: dead.map((p) => p.id) });
  if (alive.length <= (G.participants > 1 ? 1 : 0)) {
    G.winner = alive[0] ? alive[0].id : null; G.phase = 'roundEnd'; G.until = now + 3800; pushState();
  } else if (dead.length) pushState();
}

function attach(server, hostKey) {
  G.hostKey = hostKey;
  server.on('upgrade', (req, socket) => { if (/\/curves-ws$/.test(req.url.split('?')[0])) upgrade(req, socket); else socket.destroy(); });
  setInterval(() => { try { step(); } catch (e) { console.error('curves tick error', e); } }, 1000 / HZ);
  setInterval(() => { if (conns.size) pushState(); }, 2500);
}

module.exports = { attach, G };
