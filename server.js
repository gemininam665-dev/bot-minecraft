const express = require('express');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const admin = require('firebase-admin');
const { Server } = require('socket.io');
const storage = require('./storage');
const manager = require('./botManager');

let mineflayer = null;
try { mineflayer = require('mineflayer'); } catch {}

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/config', (_, res) => res.json(JSON.parse(process.env.FIREBASE_WEB_CONFIG)));

async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', '');
    req.uid = (await admin.auth().verifyIdToken(t)).uid;
    next();
  } catch {
    res.status(401).json({ error: 'Chưa đăng nhập' });
  }
}

const wrap = (fn) => async (req, res) => {
  try { res.json((await fn(req)) ?? { ok: true }); }
  catch (e) { res.status(400).json({ error: e.message || 'Yêu cầu không hợp lệ' }); }
};

app.get('/api/usage', auth, wrap((r) => storage.usage(r.uid)));
app.get('/api/scripts', auth, wrap((r) => storage.list(r.uid)));
app.get('/api/scripts/:name', auth, wrap(async (r) => ({ content: await storage.read(r.uid, r.params.name) })));
app.put('/api/scripts/:name', auth, wrap((r) => storage.write(r.uid, r.params.name, String(r.body.content ?? ''))));
app.delete('/api/scripts/:name', auth, wrap((r) => storage.remove(r.uid, r.params.name)));
app.get('/api/bots', auth, wrap((r) => storage.getBots(r.uid)));
app.put('/api/bots/:slot', auth, wrap((r) => storage.saveBot(r.uid, r.params.slot, r.body || {})));

io.use(async (socket, next) => {
  try { socket.uid = (await admin.auth().verifyIdToken(socket.handshake.auth.token)).uid; next(); }
  catch { next(new Error('unauthorized')); }
});

io.on('connection', (socket) => {
  const room = 'u:' + socket.uid;
  socket.join(room);
  const emit = (ev, data) => io.to(room).emit(ev, data);
  socket.emit('statuses', manager.statuses(socket.uid));

  socket.on('start', async ({ slot = '1', edition = 'java', bedrockAuth = 'offline', host, port, username, version, autoReconnect, loginPassword, features, script } = {}) => {
    try {
      let pwd = String(loginPassword || '').trim();
      if (!pwd) {
        pwd = await storage.getBotPassword(socket.uid, slot);
      }
      manager.start(
        socket.uid,
        slot,
        { edition, bedrockAuth, host, port, username, version, autoReconnect, loginPassword: pwd, features },
        String(script || ''),
        emit
      );
    } catch (e) {
      socket.emit('log', { slot: String(slot), text: 'Lỗi: ' + (e.message || 'Không thể khởi chạy bot') });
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
    catch (e) { socket.emit('log', { slot: String(slot), text: 'Lỗi: ' + e.message }); }
  });

  socket.on('features', ({ slot = '1', patch = {} } = {}) => {
    try { manager.setFeatures(socket.uid, slot, patch); }
    catch (e) { socket.emit('log', { slot: String(slot), text: 'Lỗi: ' + e.message }); }
  });

  socket.on('control', ({ slot = '1', action, state } = {}) => {
    try { manager.control(socket.uid, slot, action, state); }
    catch {}
  });

  socket.on('inventory', async ({ slot = '1', type, itemSlot } = {}) => {
    try { await manager.inventoryAction(socket.uid, slot, type, itemSlot); }
    catch (e) { socket.emit('log', { slot: String(slot), text: 'Lỗi: ' + e.message }); }
  });
});

// --- Wake API, Status & Proxy Pool ---
app.get('/api/health', (_, res) => res.json({ ok: true }));
app.get('/api/wake-key', auth, wrap(async (r) => ({ key: await storage.getWakeKey(r.uid) })));
app.post('/api/wake-key/rotate', auth, wrap(async (r) => ({ key: await storage.rotateWakeKey(r.uid) })));

const SLEEP_KEYWORDS = [
  'free wake', 'mở menu', 'mo menu', 'bật server', 'bat server',
  'phòng chờ', 'phong cho', 'sleep', 'ngủ', 'offline', 'starting',
  'khởi động', 'khoi dong', 'hibernat', 'đang bật', 'dang bat', 'stopped', 'tắt'
];

const stripMcColor = (s) => String(s || '').replace(/§./g, '').replace(/\n/g, ' ').trim();
const findSleepKeyword = (text) => {
  const lower = String(text || '').toLowerCase();
  return SLEEP_KEYWORDS.find((kw) => lower.includes(kw)) || null;
};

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

function packMcString(str) {
  const b = Buffer.from(String(str), 'utf8');
  return Buffer.concat([packVarInt(b.length), b]);
}

function packMcPacket(packetId, payloadBuf) {
  const body = Buffer.concat([packVarInt(packetId), payloadBuf]);
  return Buffer.concat([packVarInt(body.length), body]);
}

const DEFAULT_TARGET_HOST = String(process.env.DEFAULT_TARGET_HOST || '').trim();
const DEFAULT_TARGET_PORT = Number(process.env.DEFAULT_TARGET_PORT || 25565);
const PROXY_REFRESH_MS = 8 * 60 * 1000;

let rawProxyPool = [];
let verifiedGameProxies = [];
let lastScanAt = 0;
let isScanning = false;

function fetchHttpsText(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'MinecraftBotService/1.1' } }, (resp) => {
      if (resp.statusCode !== 200) { resp.resume(); return reject(new Error('HTTP ' + resp.statusCode)); }
      let data = '';
      resp.on('data', (c) => { if (data.length < 512 * 1024) data += c; });
      resp.on('end', () => resolve(data));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

function parseProxyLine(line, defaultProto = 'socks5', source = 'pool') {
  const raw = String(line || '').trim();
  if (!raw) return null;
  if (!raw.includes('://') && raw.split(':').length === 4) {
    const [host, portStr, username, password] = raw.split(':');
    const port = Number(portStr);
    if (host && port && !Number.isNaN(port)) return { proto: defaultProto, host, port, username, password, source };
  }
  try {
    const u = new URL(raw.includes('://') ? raw : `${defaultProto}://${raw}`);
    const proto = u.protocol.replace(':', '').toLowerCase();
    const normProto = proto === 'https' ? 'http' : proto;
    if (!['socks5', 'socks4', 'http'].includes(normProto)) return null;
    const port = Number(u.port || (normProto === 'http' ? 8080 : 1080));
    if (!u.hostname || !port || Number.isNaN(port)) return null;
    return {
      proto: normProto,
      host: u.hostname,
      port,
      username: u.username ? decodeURIComponent(u.username) : '',
      password: u.password ? decodeURIComponent(u.password) : '',
      source
    };
  } catch {
    return null;
  }
}

function getEnvProxies() {
  const out = [];
  if (process.env.VN_PROXY_URL) {
    const rawEnv = String(process.env.VN_PROXY_URL).trim();
    if (!rawEnv.includes('://')) {
      const p1 = parseProxyLine(rawEnv, 'http', 'env');
      const p2 = parseProxyLine(rawEnv, 'socks5', 'env');
      if (p1) out.push(p1);
      if (p2) out.push(p2);
    } else {
      const p = parseProxyLine(rawEnv, 'socks5', 'env');
      if (p) out.push(p);
    }
  }
  return out;
}

async function fetchVnProxyList() {
  const list = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const key = `${p.proto}://${p.host}:${p.port}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(p);
  };

  getEnvProxies().forEach(add);

  await Promise.all([
    fetchHttpsText('https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/countries/VN/data.txt')
      .then((txt) => txt.split(/\r?\n/).forEach((l) => add(parseProxyLine(l, 'socks5', 'pool'))))
      .catch(() => {}),
    fetchHttpsText('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=5000&country=VN')
      .then((txt) => txt.split(/\r?\n/).forEach((l) => add(parseProxyLine(l, 'socks5', 'pool'))))
      .catch(() => {}),
    fetchHttpsText('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=5000&country=VN')
      .then((txt) => txt.split(/\r?\n/).forEach((l) => add(parseProxyLine(l, 'http', 'pool'))))
      .catch(() => {}),
  ]);

  if (list.length > 0) rawProxyPool = list;
  return rawProxyPool;
}

function openTunnelViaProxy(proxy, targetHost, targetPort, timeoutMs = 2600) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: proxy.host, port: proxy.port });
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners('data');
      sock.removeAllListeners('error');
      sock.removeAllListeners('timeout');
      resolve(sock);
    };

    sock.setTimeout(timeoutMs);
    sock.on('timeout', () => fail('timeout'));
    sock.on('error', (e) => fail(e.code || 'error'));

    if (proxy.proto === 'socks5') {
      let step = 0;
      let buf = Buffer.alloc(0);
      sock.on('connect', () => {
        const hasAuth = proxy.username && proxy.password;
        sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
      });
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (step === 0 && buf.length >= 2) {
          const method = buf[1];
          buf = buf.subarray(2);
          if (method === 0x00) { step = 2; sendSocks5Connect(); }
          else if (method === 0x02 && proxy.username) {
            step = 1;
            const u = Buffer.from(proxy.username, 'utf8');
            const p = Buffer.from(proxy.password || '', 'utf8');
            sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          } else return fail('auth');
        } else if (step === 1 && buf.length >= 2) {
          if (buf[1] !== 0x00) return fail('auth');
          buf = buf.subarray(2);
          step = 2;
          sendSocks5Connect();
        } else if (step === 2 && buf.length >= 4) {
          if (buf[1] !== 0x00) return fail('connect');
          succeed();
        }
      });

      function sendSocks5Connect() {
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        if (net.isIPv4(targetHost)) {
          const ipBytes = Buffer.from(targetHost.split('.').map(Number));
          sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), ipBytes, portBuf]));
        } else {
          const h = Buffer.from(targetHost, 'utf8');
          sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, portBuf]));
        }
      }
      return;
    }

    if (proxy.proto === 'socks4') {
      let buf = Buffer.alloc(0);
      sock.on('connect', () => {
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        if (net.isIPv4(targetHost)) {
          const ipBytes = Buffer.from(targetHost.split('.').map(Number));
          sock.write(Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, ipBytes, Buffer.from([0x00])]));
        } else {
          const h = Buffer.from(targetHost, 'utf8');
          sock.write(Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, Buffer.from([0, 0, 0, 1, 0]), h, Buffer.from([0x00])]));
        }
      });
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length >= 8) {
          if (buf[1] !== 0x5a) return fail('connect');
          succeed();
        }
      });
      return;
    }

    if (proxy.proto === 'http') {
      let str = '';
      sock.on('connect', () => {
        let reqText = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`;
        if (proxy.username) {
          const b64 = Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64');
          reqText += `Proxy-Authorization: Basic ${b64}\r\n`;
        }
        sock.write(reqText + '\r\n');
      });
      sock.on('data', (chunk) => {
        str += chunk.toString('utf8');
        if (str.includes('\r\n\r\n')) {
          const firstLine = str.slice(0, str.indexOf('\r\n'));
          if (/^HTTP\/1\.[01]\s+200\b/i.test(firstLine)) succeed();
          else fail('connect');
        }
      });
      return;
    }

    fail('proto');
  });
}

function parseNetherNetJson(rawBody) {
  const json = JSON.parse(rawBody);
  const name = stripMcColor(json.name);
  const level = stripMcColor(json.level);
  const proto = Number(json.protocol || 0);
  const players = Number(json.players ?? 0);
  const maxPlayers = Number(json.maxPlayers ?? 0);
  const kw = findSleepKeyword(`${name} ${level}`);
  if (proto <= 0 || kw) {
    return { ok: true, online: false, sleeping: true, method: 'http', name, level, players, maxPlayers, protocol: proto };
  }
  return { ok: true, online: true, sleeping: false, method: 'http', name, level, players, maxPlayers, protocol: proto };
}

function probeNetherNetHttpDirect(host, port, timeoutMs = 1800) {
  return new Promise((resolve) => {
    const req = http.request(
      { host, port, path: '/v1/join', method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': 'MinecraftBotService/1.1' } },
      (resp) => {
        let data = '';
        resp.on('data', (c) => { if (data.length < 16384) data += c; });
        resp.on('end', () => {
          if (resp.statusCode !== 200) return resolve({ ok: false });
          try { resolve(parseNetherNetJson(data)); } catch { resolve({ ok: false }); }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ ok: false }); });
    req.on('error', () => resolve({ ok: false }));
    req.end();
  });
}

async function probeNetherNetHttpViaProxy(proxy, host, port, timeoutMs = 2600) {
  if (proxy.proto === 'http') {
    const viaForward = await new Promise((resolve) => {
      const req = http.request({
        host: proxy.host,
        port: proxy.port,
        path: `http://${host}:${port}/v1/join`,
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          Host: `${host}:${port}`,
          'User-Agent': 'MinecraftBotService/1.1',
          ...(proxy.username ? { 'Proxy-Authorization': 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64') } : {})
        }
      }, (resp) => {
        let data = '';
        resp.on('data', (c) => { if (data.length < 16384) data += c; });
        resp.on('end', () => {
          if (resp.statusCode !== 200) return resolve(null);
          try { resolve(parseNetherNetJson(data)); } catch { resolve(null); }
        });
      });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.on('error', () => resolve(null));
      req.end();
    });
    if (viaForward) return viaForward;
  }

  let sock;
  try {
    sock = await openTunnelViaProxy(proxy, host, port, timeoutMs);
    return await new Promise((resolve) => {
      let raw = '';
      sock.setTimeout(timeoutMs);
      sock.on('timeout', () => { sock.destroy(); resolve({ ok: false }); });
      sock.on('error', () => { sock.destroy(); resolve({ ok: false }); });
      sock.on('data', (c) => { if (raw.length < 16384) raw += c.toString('utf8'); });
      sock.on('end', () => {
        const idx = raw.indexOf('\r\n\r\n');
        if (idx < 0) return resolve({ ok: false });
        try { resolve(parseNetherNetJson(raw.slice(idx + 4))); } catch { resolve({ ok: false }); }
      });
      sock.write(`GET /v1/join HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
    });
  } catch {
    if (sock) try { sock.destroy(); } catch {}
    return { ok: false };
  }
}

function runJavaSlpOnSocket(sock, host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let finished = false;
    const done = (res) => {
      if (finished) return;
      finished = true;
      try { sock.destroy(); } catch {}
      resolve(res);
    };
    sock.setTimeout(timeoutMs);
    sock.on('timeout', () => done({ ok: false }));
    sock.on('error', () => done({ ok: false }));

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

    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const str = buf.toString('utf8');
      if (str.startsWith('HTTP/')) return done({ ok: false });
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
            return done({ ok: true, online: false, sleeping: true, method: 'java', name: motd, level: verName, players, maxPlayers, protocol: proto });
          }
          return done({ ok: true, online: true, sleeping: false, method: 'java', name: motd, level: verName, players, maxPlayers, protocol: proto });
        } catch {}
      }
    });
  });
}

function probeJavaSlpDirect(host, port, timeoutMs = 1800) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs);
    sock.on('error', () => { try { sock.destroy(); } catch {} resolve({ ok: false }); });
    sock.on('timeout', () => { try { sock.destroy(); } catch {} resolve({ ok: false }); });
    sock.on('connect', () => {
      sock.removeAllListeners('error');
      sock.removeAllListeners('timeout');
      runJavaSlpOnSocket(sock, host, port, timeoutMs).then(resolve);
    });
  });
}

async function probeJavaSlpViaProxy(proxy, host, port, timeoutMs = 2500) {
  try {
    const sock = await openTunnelViaProxy(proxy, host, port, timeoutMs);
    return await runJavaSlpOnSocket(sock, host, port, timeoutMs);
  } catch {
    return { ok: false };
  }
}

async function runBackgroundProxyScan(targetHost = DEFAULT_TARGET_HOST, targetPort = DEFAULT_TARGET_PORT) {
  if (isScanning || !targetHost) return;
  isScanning = true;
  try {
    const envProxies = getEnvProxies();
    const list = await fetchVnProxyList();
    const ordered = [
      ...envProxies,
      ...list.filter((p) => p.proto === 'socks5' && p.source !== 'env'),
      ...list.filter((p) => p.proto === 'socks4'),
      ...list.filter((p) => p.proto === 'http'),
    ];

    const good = [];
    const BATCH = 10;
    const limit = envProxies.length > 0 ? Math.min(ordered.length, 30) : Math.min(ordered.length, 150);

    for (let i = 0; i < limit; i += BATCH) {
      const slice = ordered.slice(i, i + BATCH);
      const resList = await Promise.all(slice.map(async (proxy) => {
        const tm = proxy.source === 'env' ? 5000 : 2400;
        const hRes = await probeNetherNetHttpViaProxy(proxy, targetHost, targetPort, tm);
        if (hRes.ok) return proxy;
        const jRes = await probeJavaSlpViaProxy(proxy, targetHost, targetPort, tm);
        if (jRes.ok) return proxy;
        return null;
      }));
      for (const hit of resList) if (hit) good.push(hit);
      if (good.length >= 5) break;
    }

    const merged = [...good];
    for (const ep of envProxies) {
      if (!merged.some((x) => x.proto === ep.proto && x.host === ep.host && x.port === ep.port)) {
        merged.unshift(ep);
      }
    }
    verifiedGameProxies = merged;
    lastScanAt = Date.now();
  } catch {}
  finally {
    isScanning = false;
  }
}

verifiedGameProxies = getEnvProxies();
if (DEFAULT_TARGET_HOST) {
  setTimeout(() => runBackgroundProxyScan(), 3000);
  setInterval(() => runBackgroundProxyScan(), PROXY_REFRESH_MS);
}

const activeProxyWakeLocks = new Map();

async function sendMinecraftLoginWakeViaProxy(proxy, host, port, username = 'WakeBot') {
  const lockKey = `${host}:${port}`;
  const now = Date.now();
  if ((activeProxyWakeLocks.get(lockKey) || 0) > now) {
    return { ok: true };
  }

  const firstSock = await openTunnelViaProxy(proxy, host, port, proxy.source === 'env' ? 5000 : 3000);

  if (!mineflayer) {
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(port, 0);
    firstSock.write(Buffer.concat([
      packMcPacket(0x00, Buffer.concat([packVarInt(769), packMcString(host), portBuf, packVarInt(2)])),
      packMcPacket(0x00, Buffer.concat([packMcString(username), Buffer.alloc(16, 0)]))
    ]));
    setTimeout(() => { try { firstSock.destroy(); } catch {} }, 5000);
    return { ok: true };
  }

  activeProxyWakeLocks.set(lockKey, now + 22000);
  const mcVersion = process.env.WAKE_MC_VERSION || '1.21.4';
  firstSock.setTimeout(0);
  firstSock.pause();

  setImmediate(() => {
    let settled = false;
    let bot = null;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      activeProxyWakeLocks.delete(lockKey);
      try { if (bot) bot.quit(); } catch {}
      try { firstSock.destroy(); } catch {}
    };

    try {
      bot = mineflayer.createBot({
        host,
        port,
        username,
        auth: 'offline',
        version: mcVersion,
        hideErrors: true,
        checkTimeoutInterval: 25000,
        connect: (client) => {
          setTimeout(() => {
            if (settled) return;
            client.setSocket(firstSock);
            client.emit('connect');
            firstSock.resume();
          }, 50);
        }
      });

      bot.on('kicked', cleanup);
      bot.on('error', cleanup);
      bot.on('end', cleanup);
      setTimeout(cleanup, 20000);
    } catch {
      cleanup();
    }
  });

  return { ok: true };
}

async function handleProxyStatus(req, res) {
  try {
    const providedKey = String(req.headers['x-api-key'] || req.query.key || '').trim();
    const ownerUid = await storage.verifyWakeKey(providedKey);
    if (!ownerUid) return res.status(403).json({ ok: false, error: 'API Key không hợp lệ' });
    if (req.query.refresh === '1' && !isScanning && DEFAULT_TARGET_HOST) {
      runBackgroundProxyScan();
    }
    return res.json({
      ok: true,
      isScanning,
      readyCount: verifiedGameProxies.length,
      poolSize: rawProxyPool.length,
      lastScanAt: lastScanAt ? new Date(lastScanAt).toISOString() : null,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Lỗi hệ thống' });
  }
}

app.get('/api/proxy-status', handleProxyStatus);

async function handleStatus(req, res) {
  try {
    const providedKey = String(req.headers['x-api-key'] || req.query.key || '').trim();
    const ownerUid = await storage.verifyWakeKey(providedKey);
    if (!ownerUid) return res.status(403).json({ ok: false, error: 'API Key không hợp lệ' });

    const body = req.body || {};
    const host = String(body.host || req.query.host || '').trim();
    const port = Number(body.port || req.query.port || 25565);
    if (!host) return res.status(400).json({ ok: false, error: 'Thiếu địa chỉ host' });

    const requireGeyser = process.env.REQUIRE_GEYSER_READY !== 'false';

    const httpRes = await probeNetherNetHttpDirect(host, port, 1800);
    if (httpRes.ok) return res.json(httpRes);

    if (!requireGeyser) {
      const javaRes = await probeJavaSlpDirect(host, port, 1800);
      if (javaRes.ok) return res.json(javaRes);
    }

    const proxiesToTry = verifiedGameProxies.length > 0 ? verifiedGameProxies : getEnvProxies();
    for (let i = 0; i < proxiesToTry.length && i < 3; i++) {
      const p = proxiesToTry[i];
      const pHttp = await probeNetherNetHttpViaProxy(p, host, port, 2800);
      if (pHttp.ok) return res.json(pHttp);

      const pJava = await probeJavaSlpViaProxy(p, host, port, 2500);
      if (pJava.ok) {
        if (requireGeyser && pJava.online) {
          return res.json({ ...pJava, online: false, sleeping: true, reason: 'waiting-for-geyser' });
        }
        return res.json(pJava);
      }
    }

    if (verifiedGameProxies.length === 0 && !isScanning) {
      runBackgroundProxyScan(host, port);
    }

    return res.json({ ok: true, online: false, sleeping: true, players: 0, maxPlayers: 0 });
  } catch {
    return res.status(500).json({ ok: false, error: 'Lỗi hệ thống' });
  }
}

app.get('/api/status', handleStatus);
app.post('/api/status', handleStatus);

async function handleWake(req, res) {
  try {
    const providedKey = String(req.headers['x-api-key'] || req.query.key || '').trim();
    const ownerUid = await storage.verifyWakeKey(providedKey);
    if (!ownerUid) return res.status(403).json({ ok: false, error: 'API Key không hợp lệ' });

    const body = req.body || {};
    const host = String(body.host || req.query.host || '').trim();
    const port = Number(body.port || req.query.port || 25565);
    const username = body.username || req.query.username || 'WakeBot';
    if (!host) return res.status(400).json({ ok: false, error: 'Thiếu địa chỉ host' });

    const proxiesToTry = verifiedGameProxies.length > 0 ? verifiedGameProxies : getEnvProxies();
    for (let i = 0; i < proxiesToTry.length && i < 3; i++) {
      try {
        const w = await sendMinecraftLoginWakeViaProxy(proxiesToTry[i], host, port, username);
        if (w.ok) return res.status(200).json({ ok: true, status: 'waking' });
      } catch {}
    }

    if (verifiedGameProxies.length === 0 && !isScanning) {
      runBackgroundProxyScan(host, port);
    }

    const result = manager.wakeServer({
      host,
      port,
      username,
      version: body.version || req.query.version || false,
    });
    return res.status(result.ok ? 200 : 400).json(result);
  } catch {
    return res.status(500).json({ ok: false, error: 'Lỗi hệ thống' });
  }
}

app.post('/api/wake', handleWake);
app.get('/api/wake', handleWake);

server.listen(process.env.PORT || 3000, () => console.log('Máy chủ đã sẵn sàng.'));
