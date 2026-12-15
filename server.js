const express = require('express');
const http = require('http');
const net = require('net');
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


// --- Multi-user Wake API Key, Wake & Status Endpoints ---
app.get('/api/health', (_, res) => res.json({ ok: true, time: new Date().toISOString() }));
app.get('/api/wake-key', auth, wrap(async (r) => ({ key: await storage.getWakeKey(r.uid) })));
app.post('/api/wake-key/rotate', auth, wrap(async (r) => ({ key: await storage.rotateWakeKey(r.uid) })));

const SLEEP_KEYWORDS = [
  'free wake', 'mở menu', 'mo menu', 'bật server', 'bat server',
  'phòng chờ', 'phong cho', 'sleep', 'ngủ', 'offline', 'starting',
  'khởi động', 'khoi dong', 'hibernat', 'đang bật', 'dang bat', 'stopped', 'tắt'
];

function stripMcColor(s) {
  return String(s || '').replace(/§./g, '').replace(/\n/g, ' ').trim();
}

function findSleepKeyword(text) {
  const lower = String(text || '').toLowerCase();
  for (const kw of SLEEP_KEYWORDS) {
    if (lower.includes(kw)) return kw;
  }
  return null;
}

function probeNetherNetHttp(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = http.request(
      { host, port, path: '/v1/join', method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': 'AlmerrStatusProxy/1.0' } },
      (resp) => {
        let data = '';
        resp.on('data', (c) => { if (data.length < 16384) data += c; });
        resp.on('end', () => {
          if (resp.statusCode !== 200) {
            return resolve({ ok: false, error: `HTTP ${resp.statusCode}` });
          }
          try {
            const json = JSON.parse(data);
            const name = stripMcColor(json.name);
            const level = stripMcColor(json.level);
            const proto = Number(json.protocol || 0);
            const players = Number(json.players ?? 0);
            const maxPlayers = Number(json.maxPlayers ?? 0);
            const kw = findSleepKeyword(`${name} ${level}`);
            if (proto <= 0) {
              return resolve({ ok: true, online: false, sleeping: true, method: 'http', reason: 'protocol<=0', name, level, players, maxPlayers, protocol: proto });
            }
            if (kw) {
              return resolve({ ok: true, online: false, sleeping: true, method: 'http', reason: `keyword:${kw}`, name, level, players, maxPlayers, protocol: proto });
            }
            return resolve({ ok: true, online: true, sleeping: false, method: 'http', reason: 'ready', name, level, players, maxPlayers, protocol: proto });
          } catch (e) {
            return resolve({ ok: false, error: 'JSON invalid' });
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'HTTP timeout' }); });
    req.on('error', (err) => resolve({ ok: false, error: err.code || err.message }));
    req.end();
  });
}

function packVarInt(val) {
  const bytes = [];
  let v = val >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function probeJavaSlp(host, port, timeoutMs = 3500) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let finished = false;
    const done = (res) => {
      if (finished) return;
      finished = true;
      try { sock.destroy(); } catch {}
      resolve(res);
    };
    sock.setTimeout(timeoutMs);
    sock.on('timeout', () => done({ ok: false, error: 'Java timeout' }));
    sock.on('error', (err) => done({ ok: false, error: err.code || err.message }));

    let buf = Buffer.alloc(0);
    sock.on('connect', () => {
      const hostBuf = Buffer.from(host, 'utf8');
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);
      const handshake = Buffer.concat([
        Buffer.from([0x00]),
        packVarInt(777),
        packVarInt(hostBuf.length),
        hostBuf,
        portBuf,
        packVarInt(1),
      ]);
      sock.write(Buffer.concat([packVarInt(handshake.length), handshake, Buffer.from([0x01, 0x00])]));
    });

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const str = buf.toString('utf8');
      if (str.startsWith('HTTP/')) {
        return done({ ok: false, error: 'HTTP response on Java ping' });
      }
      const firstBrace = str.indexOf('{');
      const lastBrace = str.lastIndexOf('}');
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          const json = JSON.parse(str.slice(firstBrace, lastBrace + 1));
          const proto = Number(json?.version?.protocol || 0);
          const verName = stripMcColor(json?.version?.name || '');
          const descRaw = typeof json.description === 'string'
            ? json.description
            : (json?.description?.text || '') + ' ' + ((json?.description?.extra || []).map((x) => x.text || '').join(''));
          const motd = stripMcColor(descRaw);
          const players = Number(json?.players?.online ?? 0);
          const maxPlayers = Number(json?.players?.max ?? 0);
          const kw = findSleepKeyword(`${motd} ${verName}`);
          if (proto <= 0 || maxPlayers <= 0 || kw) {
            return done({ ok: true, online: false, sleeping: true, method: 'java', reason: kw ? `keyword:${kw}` : 'offline', name: motd, level: verName, players, maxPlayers, protocol: proto });
          }
          return done({ ok: true, online: true, sleeping: false, method: 'java', reason: 'ready', name: motd, level: verName, players, maxPlayers, protocol: proto });
        } catch {}
      }
    });
  });
}

async function handleStatus(req, res) {
  try {
    const providedKey = String(req.headers['x-api-key'] || req.query.key || '').trim();
    const ownerUid = await storage.verifyWakeKey(providedKey);
    if (!ownerUid) {
      return res.status(403).json({ ok: false, error: 'API Key không hợp lệ' });
    }
    const body = req.body || {};
    const host = String(body.host || req.query.host || '').trim();
    const port = Number(body.port || req.query.port || 26820);
    if (!host) {
      return res.status(400).json({ ok: false, error: 'Thiếu tham số host' });
    }

    // Uu tien HTTP NetherNet /v1/join (chuan cho KiyoMC 26820), sau do fallback Java SLP
    const httpRes = await probeNetherNetHttp(host, port, 4000);
    if (httpRes.ok) {
      return res.json(httpRes);
    }
    const javaRes = await probeJavaSlp(host, port, 3500);
    if (javaRes.ok) {
      return res.json(javaRes);
    }
    return res.json({
      ok: true,
      online: false,
      sleeping: true,
      method: 'none',
      reason: `http=${httpRes.error}, java=${javaRes.error}`,
      name: '',
      level: '',
      players: 0,
      maxPlayers: 0,
      protocol: 0,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
}

app.get('/api/status', handleStatus);
app.post('/api/status', handleStatus);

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
