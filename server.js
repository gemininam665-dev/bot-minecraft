const express = require('express');
const http = require('http');
const path = require('path');
const admin = require('firebase-admin');
const { Server } = require('socket.io');
const storage = require('./storage');
const manager = require('./botManager');

// Firebase Admin: FIREBASE_SERVICE_ACCOUNT = nội dung JSON service account
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// FIREBASE_WEB_CONFIG = JSON config web app (apiKey, authDomain, projectId, appId...)
app.get('/api/config', (_, res) => res.json(JSON.parse(process.env.FIREBASE_WEB_CONFIG)));

async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', '');
    req.uid = (await admin.auth().verifyIdToken(t)).uid;
    next();
  } catch { res.status(401).json({ error: 'Chưa đăng nhập' }); }
}
const wrap = (fn) => async (req, res) => {
  try { res.json((await fn(req)) ?? { ok: true }); } catch (e) { res.status(400).json({ error: e.message }); }
};

app.get('/api/usage', auth, wrap((r) => storage.usage(r.uid)));
app.get('/api/scripts', auth, wrap((r) => storage.list(r.uid)));
app.get('/api/scripts/:name', auth, wrap(async (r) => ({ content: await storage.read(r.uid, r.params.name) })));
app.put('/api/scripts/:name', auth, wrap((r) => storage.write(r.uid, r.params.name, String(r.body.content ?? ''))));
app.delete('/api/scripts/:name', auth, wrap((r) => storage.remove(r.uid, r.params.name)));
app.get('/api/bots', auth, wrap((r) => storage.getBots(r.uid)));
app.put('/api/bots/:slot', auth, wrap((r) => storage.saveBot(r.uid, r.params.slot, r.body || {})));

// Socket: điều khiển tối đa 3 bot theo thời gian thực
io.use(async (socket, next) => {
  try { socket.uid = (await admin.auth().verifyIdToken(socket.handshake.auth.token)).uid; next(); }
  catch { next(new Error('unauthorized')); }
});

io.on('connection', (socket) => {
  const room = 'u:' + socket.uid;
  socket.join(room);
  const emit = (ev, data) => io.to(room).emit(ev, data);
  socket.emit('statuses', manager.statuses(socket.uid));

  socket.on('start', ({ slot = '1', host, port, username, version, autoReconnect, loginPassword, features, script } = {}) => {
    try {
      manager.start(socket.uid, slot, { host, port, username, version, autoReconnect, loginPassword, features }, String(script || ''), emit);
    } catch (e) {
      socket.emit('log', { slot: String(slot), text: '❌ Lỗi: ' + e.message });
    }
  });

  socket.on('stop', ({ slot = '1' } = {}) => {
    try {
      manager.stop(socket.uid, slot);
      emit('status', { slot: String(slot), status: 'offline' });
    } catch {}
  });

  socket.on('chat', ({ slot = '1', text } = {}) => {
    try { manager.chat(socket.uid, slot, text); }
    catch (e) { socket.emit('log', { slot: String(slot), text: '❌ Lỗi: ' + e.message }); }
  });

  socket.on('features', ({ slot = '1', patch = {} } = {}) => {
    try { manager.setFeatures(socket.uid, slot, patch); }
    catch (e) { socket.emit('log', { slot: String(slot), text: '❌ Lỗi: ' + e.message }); }
  });

  socket.on('control', ({ slot = '1', action, state } = {}) => {
    try { manager.control(socket.uid, slot, action, state); }
    catch {}
  });

  socket.on('inventory', async ({ slot = '1', type, itemSlot } = {}) => {
    try { await manager.inventoryAction(socket.uid, slot, type, itemSlot); }
    catch (e) { socket.emit('log', { slot: String(slot), text: '❌ Lỗi túi đồ: ' + e.message }); }
  });
});


// --- Multi-user Wake API Key & Wake Endpoint (luu rieng tung user trong Firestore) ---
app.get('/api/health', (_, res) => res.json({ ok: true, time: new Date().toISOString() }));
app.get('/api/wake-key', auth, wrap(async (r) => ({ key: await storage.getWakeKey(r.uid) })));
app.post('/api/wake-key/rotate', auth, wrap(async (r) => ({ key: await storage.rotateWakeKey(r.uid) })));

async function handleWake(req, res) {
  try {
    const providedKey = String(req.headers['x-api-key'] || req.query.key || '').trim();
    const ownerUid = await storage.verifyWakeKey(providedKey);
    if (!ownerUid) {
      return res.status(403).json({ ok: false, error: 'API Key không hợp lệ hoặc đã bị đổi' });
    }
    const body = req.body || {};
    const host = String(body.host || req.query.host || '').trim();
    const port = Number(body.port || req.query.port || 25565);
    if (!host) {
      return res.status(400).json({ ok: false, error: 'Thiếu tham số host' });
    }
    const result = manager.wakeServer({
      host,
      port,
      username: body.username || req.query.username || 'WakeBot',
      version: body.version || req.query.version || false,
      requestedBy: `${body.requestedBy || 'velocity'} (uid:${ownerUid.slice(0, 6)})`,
    });
    return res.status(result.ok ? 200 : 400).json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
}

app.post('/api/wake', handleWake);
app.get('/api/wake', handleWake);

server.listen(process.env.PORT || 3000, () => console.log('Server chạy'));

