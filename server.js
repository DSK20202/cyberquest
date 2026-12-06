const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// Identifiants admin stockés uniquement côté serveur (jamais exposés au front-end)
const ADMIN_USER = process.env.CQ_ADMIN_USER;
const ADMIN_PASS = process.env.CQ_ADMIN_PASS;
if (!ADMIN_USER || !ADMIN_PASS) {
  console.error('Il manque CQ_ADMIN_USER ou CQ_ADMIN_PASS (fichier .env ou variables Render)');
  process.exit(1);
}

const DATA_FILE = path.join(__dirname, 'cyberquest-db.json');
let db = { players: {}, logs: [] };
try {
  if (fs.existsSync(DATA_FILE)) {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  }
} catch (e) {}

function saveDB() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf8');
  } catch (e) {}
}

// Les listes publiques ne montrent jamais l'identifiant réel (il contient le code de connexion)
const LB_SECRET = process.env.CQ_LB_SECRET || crypto.randomBytes(16).toString('hex');
function pub(p) {
  const { id, seen, ...rest } = p;
  const pid = crypto.createHmac('sha256', LB_SECRET).update(String(id || rest.p || '')).digest('hex').slice(0, 12);
  return { ...rest, id: pid };
}

// Flux public (classement en direct) : n'envoie jamais de donnée sensible, juste un signal "ça a bougé"
const publicClients = new Set();
function broadcastPublic(data) {
  const payload = `data: ${JSON.stringify({ event: 'lb', data, ts: Date.now() })}\n\n`;
  for (const res of publicClients) {
    try { res.write(payload); } catch (e) { publicClients.delete(res); }
  }
}
setInterval(() => {
  for (const res of publicClients) {
    try { res.write(': ping\n\n'); } catch (e) { publicClients.delete(res); }
  }
}, 25000);

const activeTokens = new Map();
const sseClients = new Set();

function broadcast(event, data) {
  const payload = `data: ${JSON.stringify({ event, data, ts: Date.now() })}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch (e) { sseClients.delete(res); }
  }
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isAuthed(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : (req.query.token || '');
  const exp = activeTokens.get(token);
  if (!exp || exp < Date.now()) {
    activeTokens.delete(token);
    return false;
  }
  return true;
}

app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Le serveur ne distribue que la page du jeu (pas la base de données ni le code)
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
// Dossier public pour le logo et les images (uniquement ce dossier)
app.use('/assets', express.static(path.join(__dirname, 'assets')));

app.post('/api/admin/login', (req, res) => {
  const { user, pass } = req.body || {};
  if (safeEqual(user || '', ADMIN_USER) && safeEqual(pass || '', ADMIN_PASS)) {
    const token = crypto.randomBytes(32).toString('hex');
    activeTokens.set(token, Date.now() + 12 * 3600 * 1000);
    return res.json({ ok: true, token });
  }
  return res.status(401).json({ ok: false });
});

app.get('/api/admin/verify', (req, res) => {
  res.json({ ok: isAuthed(req) });
});

app.get('/api/admin/stream', (req, res) => {
  if (!isAuthed(req)) return res.status(401).end();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });
  res.write(`data: ${JSON.stringify({ event: 'connected', ts: Date.now() })}\n\n`);
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

app.get('/api/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(`data: ${JSON.stringify({ event: 'connected', ts: Date.now() })}\n\n`);
  publicClients.add(res);
  req.on('close', () => publicClients.delete(res));
});

app.post('/api/sync', (req, res) => {
  const p = req.body && req.body.player;
  if (!p || !p.id) return res.status(400).json({ ok: false });
  const prev = db.players[p.id];
  if (prev && (Number(p.xp) || 0) < (Number(prev.xp) || 0)) return res.json({ ok: true, kept: true });
  db.players[p.id] = { ...p, last: Date.now() };
  saveDB();
  broadcast('player_sync', { id: p.id, p: p.p, xp: p.xp });
  broadcastPublic({ p: p.p, xp: p.xp });
  res.json({ ok: true });
});

app.post('/api/log', (req, res) => {
  const ev = req.body;
  if (!ev || !ev.p) return res.status(400).json({ ok: false });
  db.logs.unshift({ ...ev, t: ev.t || Date.now() });
  db.logs = db.logs.slice(0, 200);
  saveDB();
  broadcast('login', ev);
  res.json({ ok: true });
});

app.get('/api/players', (req, res) => {
  const list = Object.values(db.players).sort((a, b) => (b.xp || 0) - (a.xp || 0));
  res.json({ players: list.slice(0, 200).map(pub) });
});

app.get('/api/players/:id', (req, res) => {
  res.json({ player: db.players[req.params.id] || null });
});

app.get('/api/logs', (req, res) => {
  res.json({ logs: db.logs.map(({ id, ...r }) => r) });
});

app.listen(PORT, () => {
  console.log(`CyberQuest Back-End temps réel actif sur http://localhost:${PORT}`);
});
