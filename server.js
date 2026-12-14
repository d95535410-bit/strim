const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// Код стримера (хоста). Можно поменять здесь или задать переменной HOST_CODE.
const HOST_CODE = process.env.HOST_CODE || crypto.randomBytes(6).toString('hex').toUpperCase();
const rnd = () => crypto.randomBytes(3).toString('hex').toUpperCase();
let viewerCode = rnd(); // код для зрителей, его видит только хост

const app = express();
app.use(express.static(__dirname + '/public'));

// ICE-настройки для WebRTC. TURN нужен некоторым сетям, где прямое
// соединение между зрителем и стримером не проходит.
app.get('/ice-config', (req, res) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  const turnUrls = (process.env.TURN_URLS || '').split(',').map(x => x.trim()).filter(Boolean);
  const turnUsername = process.env.TURN_USERNAME || '';
  const turnCredential = process.env.TURN_CREDENTIAL || '';
  if (turnUrls.length && turnUsername && turnCredential) {
    iceServers.push({ urls: turnUrls, username: turnUsername, credential: turnCredential });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ iceServers });
});
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const clients = new Map(); // id -> {ws, name, role}
let hostId = null;
const bans = new Map();   // key -> {ip, name}
const mutedIps = new Set();
const isBanned = (ip) => [...bans.values()].some((b) => b.ip === ip);
const getIp = (req) =>
  req.headers['cf-connecting-ip'] ||
  (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
  req.socket.remoteAddress;
function pushUsers() {
  if (!hostId || !clients.has(hostId)) return;
  const users = [];
  clients.forEach((c, id) => c.role === 'viewer' && users.push({ id, name: c.name, muted: mutedIps.has(c.ip) }));
  const banList = [...bans.entries()].map(([key, b]) => ({ key, name: b.name }));
  send(clients.get(hostId).ws, { type: 'users', users, bans: banList });
}
const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
const all = (m) => clients.forEach((c) => send(c.ws, m));

wss.on('connection', (ws, req) => {
  const id = crypto.randomUUID();
  const ip = getIp(req);
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const me = clients.get(id);

    if (m.type === 'join' && !me) {
      const name = String(m.name || '').trim().slice(0, 24);
      if (!name) return send(ws, { type: 'error', text: 'Введите имя' });
      let role;
      if (m.code === HOST_CODE) {
        if (hostId) return send(ws, { type: 'error', text: 'Стример уже в эфире' });
        role = 'host'; hostId = id;
      } else if (m.code === viewerCode) {
        if (isBanned(ip)) return send(ws, { type: 'error', text: 'Вы забанены' });
        role = 'viewer';
      }
      else return send(ws, { type: 'error', text: 'Неверный код' });

      clients.set(id, { ws, name, role, ip });
      send(ws, { type: 'joined', id, role, viewerCode: role === 'host' ? viewerCode : undefined });
      all({ type: 'chat', system: true, text: `${name} вошёл` });
      if (role === 'viewer' && hostId) send(clients.get(hostId).ws, { type: 'viewer-joined', id });
      if (role === 'host') clients.forEach((c, cid) => c.role === 'viewer' && send(ws, { type: 'viewer-joined', id: cid }));
      pushUsers();
      return;
    }
    if (!me) return;

    if (m.type === 'chat') {
      const text = String(m.text || '').slice(0, 500);
      if (me.role !== 'host' && mutedIps.has(me.ip)) return send(ws, { type: 'chat', system: true, text: 'Вы в муте, писать нельзя' });
      if (text) all({ type: 'chat', name: me.name, host: me.role === 'host', text });
    } else if (m.type === 'signal' && clients.has(m.to)) {
      send(clients.get(m.to).ws, { type: 'signal', from: id, data: m.data });
    } else if (m.type === 'mod' && me.role === 'host') {
      const t = clients.get(m.id);
      if (m.action === 'mute' && t && t.role === 'viewer') {
        mutedIps.add(t.ip); send(t.ws, { type: 'chat', system: true, text: 'Стример выдал вам мут' });
      } else if (m.action === 'unmute' && t) {
        mutedIps.delete(t.ip); send(t.ws, { type: 'chat', system: true, text: 'Мут снят' });
      } else if (m.action === 'ban' && t && t.role === 'viewer') {
        bans.set(crypto.randomBytes(4).toString('hex'), { ip: t.ip, name: t.name });
        send(t.ws, { type: 'banned' }); t.ws.close();
      } else if (m.action === 'unban') bans.delete(m.key);
      pushUsers();
    } else if (m.type === 'new-code' && me.role === 'host') {
      viewerCode = rnd();
      send(ws, { type: 'viewer-code', code: viewerCode });
    }
  });

  ws.on('close', () => {
    const me = clients.get(id);
    if (!me) return;
    clients.delete(id);
    if (id === hostId) { hostId = null; all({ type: 'host-left' }); }
    else if (hostId) send(clients.get(hostId).ws, { type: 'viewer-left', id });
    all({ type: 'chat', system: true, text: `${me.name} вышел` });
    pushUsers();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Сайт запущен на порту ${PORT}`);
  console.log(`Код стримера: ${HOST_CODE}`);
});
