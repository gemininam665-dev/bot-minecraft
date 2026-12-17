const express = require('express');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const path = require('path');
const admin = require('firebase-admin');
const { Server } = require('socket.io');
const storage = require('./storage');
const manager = require('./botManager');
let mineflayer = null;
try { mineflayer = require('mineflayer'); } catch {}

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

// --- Multi-user Wake API Key, Background Auto VN Proxy Pool, Wake & Status ---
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

// =====================================================================
// BACKGROUND AUTO VN PROXY POOL (500+ VN proxies + Background Scanner)
// =====================================================================
const DEFAULT_TARGET_HOST = process.env.DEFAULT_TARGET_HOST || 'almerr.kiyomc.asia';
const DEFAULT_TARGET_PORT = Number(process.env.DEFAULT_TARGET_PORT || 26820);
const PROXY_REFRESH_MS = 8 * 60 * 1000; // 8 phút cào lại & quét ngầm 1 lần

let rawProxyPool = [];
let verifiedGameProxies = []; // Những proxy VN đã kiểm chứng chạm được tới host:port game
let lastPoolFetchAt = 0;
let lastScanAt = 0;
let isScanning = false;
let scanStats = { tested: 0, passed: 0, target: `${DEFAULT_TARGET_HOST}:${DEFAULT_TARGET_PORT}` };

function fetchHttpsText(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'AlmerrWakeProxy/2.0' } }, (resp) => {
      if (resp.statusCode !== 200) {
        resp.resume();
        return reject(new Error(`HTTP ${resp.statusCode}`));
      }
      let data = '';
      resp.on('data', (c) => { if (data.length < 512 * 1024) data += c; });
      resp.on('end', () => resolve(data));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

function parseProxyLine(line, defaultProto = 'socks5', source = 'list') {
  const raw = String(line || '').trim();
  if (!raw) return null;
  // Hỗ trợ định dạng IP:PORT:USER:PASS
  if (!raw.includes('://') && raw.split(':').length === 4) {
    const [host, portStr, username, password] = raw.split(':');
    const port = Number(portStr);
    if (host && port && !Number.isNaN(port)) {
      return { proto: defaultProto, host, port, username, password, source };
    }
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

  if (process.env.VN_PROXY_URL) {
    const rawEnv = String(process.env.VN_PROXY_URL).trim();
    if (!rawEnv.includes('://')) {
      add(parseProxyLine(rawEnv, 'http', 'env'));
      add(parseProxyLine(rawEnv, 'socks5', 'env'));
    } else {
      add(parseProxyLine(rawEnv, 'socks5', 'env'));
    }
  }

  const jobs = [
    // Nguồn chính 1: proxifly (400-500+ proxy VN cập nhật liên tục)
    fetchHttpsText('https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/countries/VN/data.txt')
      .then((txt) => txt.split(/\r?\n/).forEach((l) => add(parseProxyLine(l, 'socks5', 'proxifly'))))
      .catch(() => {}),
    // Nguồn 2: ProxyScrape VN
    fetchHttpsText('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=5000&country=VN')
      .then((txt) => txt.split(/\r?\n/).forEach((l) => add(parseProxyLine(l, 'socks5', 'proxyscrape'))))
      .catch(() => {}),
    fetchHttpsText('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks4&timeout=5000&country=VN')
      .then((txt) => txt.split(/\r?\n/).forEach((l) => add(parseProxyLine(l, 'socks4', 'proxyscrape'))))
      .catch(() => {}),
    fetchHttpsText('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=5000&country=VN')
      .then((txt) => txt.split(/\r?\n/).forEach((l) => add(parseProxyLine(l, 'http', 'proxyscrape'))))
      .catch(() => {}),
    // Nguồn 3: GeoNode VN
    fetchHttpsText('https://proxylist.geonode.com/api/proxy-list?limit=50&page=1&sort_by=lastChecked&sort_type=desc&country=VN')
      .then((txt) => {
        const json = JSON.parse(txt);
        for (const item of json.data || []) {
          for (const pr of item.protocols || []) {
            add(parseProxyLine(`${pr}://${item.ip}:${item.port}`, 'socks5', 'geonode'));
          }
        }
      }).catch(() => {}),
  ];

  await Promise.all(jobs);
  if (list.length > 0) {
    rawProxyPool = list;
    lastPoolFetchAt = Date.now();
    console.log(`[VNProxy] Da bao duoc ${rawProxyPool.length} proxy VN tu cac nguon free`);
  }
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
    sock.on('timeout', () => fail('Proxy timeout'));
    sock.on('error', (e) => fail(e.code || e.message));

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
          if (method === 0x00) {
            step = 2;
            sendSocks5Connect();
          } else if (method === 0x02 && proxy.username) {
            step = 1;
            const u = Buffer.from(proxy.username, 'utf8');
            const p = Buffer.from(proxy.password || '', 'utf8');
            sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          } else {
            return fail('SOCKS5 auth unsupported');
          }
        } else if (step === 1 && buf.length >= 2) {
          if (buf[1] !== 0x00) return fail('SOCKS5 auth failed');
          buf = buf.subarray(2);
          step = 2;
          sendSocks5Connect();
        } else if (step === 2 && buf.length >= 4) {
          if (buf[1] !== 0x00) return fail(`SOCKS5 rep=${buf[1]}`);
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
          if (buf[1] !== 0x5a) return fail(`SOCKS4 rep=${buf[1]}`);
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
        const idx = str.indexOf('\r\n\r\n');
        if (idx >= 0) {
          const firstLine = str.slice(0, str.indexOf('\r\n'));
          if (/^HTTP\/1\.[01]\s+200\b/i.test(firstLine)) {
            succeed();
          } else {
            fail(`HTTP CONNECT ${firstLine}`);
          }
        }
      });
      return;
    }

    fail('Unknown proxy proto');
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
  if (proto <= 0) {
    return { ok: true, online: false, sleeping: true, method: 'http', reason: 'protocol<=0', name, level, players, maxPlayers, protocol: proto };
  }
  if (kw) {
    return { ok: true, online: false, sleeping: true, method: 'http', reason: `keyword:${kw}`, name, level, players, maxPlayers, protocol: proto };
  }
  return { ok: true, online: true, sleeping: false, method: 'http', reason: 'ready', name, level, players, maxPlayers, protocol: proto };
}

function probeNetherNetHttpDirect(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.request(
      { host, port, path: '/v1/join', method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': 'AlmerrStatusProxy/2.0' } },
      (resp) => {
        let data = '';
        resp.on('data', (c) => { if (data.length < 16384) data += c; });
        resp.on('end', () => {
          if (resp.statusCode !== 200) return resolve({ ok: false, error: `HTTP ${resp.statusCode}` });
          try { resolve(parseNetherNetJson(data)); } catch { resolve({ ok: false, error: 'JSON invalid' }); }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'HTTP timeout' }); });
    req.on('error', (err) => resolve({ ok: false, error: err.code || err.message }));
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
          'User-Agent': 'AlmerrStatusProxy/2.0',
          ...(proxy.username ? { 'Proxy-Authorization': 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64') } : {})
        }
      }, (resp) => {
        let data = '';
        resp.on('data', (c) => { if (data.length < 16384) data += c; });
        resp.on('end', () => {
          if (resp.statusCode !== 200) return resolve(null);
          try {
            const parsed = parseNetherNetJson(data);
            parsed.viaProxy = `${proxy.proto}://${proxy.host}:${proxy.port}`;
            resolve(parsed);
          } catch { resolve(null); }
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
      sock.on('timeout', () => { sock.destroy(); resolve({ ok: false, error: 'HTTP timeout' }); });
      sock.on('error', (e) => { sock.destroy(); resolve({ ok: false, error: e.code || e.message }); });
      sock.on('data', (c) => { if (raw.length < 16384) raw += c.toString('utf8'); });
      sock.on('end', () => {
        const idx = raw.indexOf('\r\n\r\n');
        if (idx < 0) return resolve({ ok: false, error: 'Bad HTTP' });
        const body = raw.slice(idx + 4);
        try {
          const parsed = parseNetherNetJson(body);
          parsed.viaProxy = `${proxy.proto}://${proxy.host}:${proxy.port}`;
          resolve(parsed);
        } catch {
          resolve({ ok: false, error: 'JSON invalid' });
        }
      });
      sock.write(`GET /v1/join HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
    });
  } catch (e) {
    if (sock) try { sock.destroy(); } catch {}
    return { ok: false, error: e.message || String(e) };
  }
}

function runJavaSlpOnSocket(sock, host, port, timeoutMs = 2600) {
  return new Promise((resolve) => {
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
      if (str.startsWith('HTTP/')) return done({ ok: false, error: 'HTTP response on Java ping' });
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

function probeJavaSlpDirect(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs);
    sock.on('error', (err) => { try { sock.destroy(); } catch {} resolve({ ok: false, error: err.code || err.message }); });
    sock.on('timeout', () => { try { sock.destroy(); } catch {} resolve({ ok: false, error: 'Java timeout' }); });
    sock.on('connect', () => {
      sock.removeAllListeners('error');
      sock.removeAllListeners('timeout');
      runJavaSlpOnSocket(sock, host, port, timeoutMs).then(resolve);
    });
  });
}

async function probeJavaSlpViaProxy(proxy, host, port, timeoutMs = 2600) {
  try {
    const sock = await openTunnelViaProxy(proxy, host, port, timeoutMs);
    const res = await runJavaSlpOnSocket(sock, host, port, timeoutMs);
    if (res.ok) res.viaProxy = `${proxy.proto}://${proxy.host}:${proxy.port}`;
    return res;
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

// Quét ngầm toàn bộ pool proxy VN để tìm sẵn những con thật sự thông tới KiyoMC
async function runBackgroundProxyScan(targetHost = DEFAULT_TARGET_HOST, targetPort = DEFAULT_TARGET_PORT) {
  if (isScanning) return;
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
    let tested = 0;
    const limit = envProxies.length > 0 ? Math.min(ordered.length, 40) : Math.min(ordered.length, 250);

    for (let i = 0; i < limit; i += BATCH) {
      const slice = ordered.slice(i, i + BATCH);
      const resList = await Promise.all(slice.map(async (proxy) => {
        const tm = proxy.source === 'env' ? 5000 : 2500;
        const hRes = await probeNetherNetHttpViaProxy(proxy, targetHost, targetPort, tm);
        if (hRes.ok) return proxy;
        const jRes = await probeJavaSlpViaProxy(proxy, targetHost, targetPort, tm);
        if (jRes.ok) return proxy;
        return null;
      }));
      tested += slice.length;
      for (const hit of resList) {
        if (hit) good.push(hit);
      }
      if (good.length >= 5) break;
    }

    // Luôn giữ envProxies ở đầu danh sách kể cả khi scan tạm timeout
    const merged = [...good];
    for (const ep of envProxies) {
      if (!merged.some((x) => x.proto === ep.proto && x.host === ep.host && x.port === ep.port)) {
        merged.unshift(ep);
      }
    }
    verifiedGameProxies = merged;
    lastScanAt = Date.now();
    scanStats = { tested, passed: verifiedGameProxies.length, target: `${targetHost}:${targetPort}` };
    console.log(`[VNProxy] Quet ngam xong (${tested} con): co ${verifiedGameProxies.length} proxy VN san sang cho ${targetHost}:${targetPort}`);
  } catch (e) {
    console.log('[VNProxy] Loi quet ngam:', e.message);
  } finally {
    isScanning = false;
  }
}

// Nếu có VN_PROXY_URL riêng, nạp sẵn ngay lập tức để chạy luôn không cần chờ quét
if (process.env.VN_PROXY_URL) {
  const rawEnv = String(process.env.VN_PROXY_URL).trim();
  if (!rawEnv.includes('://')) {
    const p1 = parseProxyLine(rawEnv, 'http', 'env');
    const p2 = parseProxyLine(rawEnv, 'socks5', 'env');
    if (p1) verifiedGameProxies.push(p1);
    if (p2) verifiedGameProxies.push(p2);
  } else {
    const p = parseProxyLine(rawEnv, 'socks5', 'env');
    if (p) verifiedGameProxies.push(p);
  }
  console.log(`[VNProxy] Da nap ${verifiedGameProxies.length} proxy rieng tu VN_PROXY_URL`);
}
// Khởi chạy quét ngầm sau khi server boot 3 giây, và lặp lại mỗi 8 phút
setTimeout(() => runBackgroundProxyScan(), 3000);
setInterval(() => runBackgroundProxyScan(), PROXY_REFRESH_MS);

const activeProxyWakeLocks = new Map(); // key -> expiresAt

// Cho WakeBot đăng nhập đầy đủ qua Proxy VN vào phòng chờ KiyoMC và đứng 20s để kích hoạt Auto-Wake
async function sendMinecraftLoginWakeViaProxy(proxy, host, port, username = 'WakeBot') {
  const lockKey = `${host}:${port}`;
  const now = Date.now();
  if ((activeProxyWakeLocks.get(lockKey) || 0) > now) {
    return { ok: true, info: 'WakeBot dang trong phong cho (giu ket noi)', viaProxy: `${proxy.proto}://${proxy.host}:${proxy.port}` };
  }

  // Test mở tunnel trước để trả lời Quaxly nhanh (< 3s)
  const firstSock = await openTunnelViaProxy(proxy, host, port, proxy.source === 'env' ? 5000 : 3000);

  if (!mineflayer) {
    // Fallback nếu thiếu mineflayer: giữ socket mở 5s thay vì đóng ngay
    firstSock.write(Buffer.concat([
      packMcPacket(0x00, Buffer.concat([packVarInt(769), packMcString(host), (() => { const b = Buffer.alloc(2); b.writeUInt16BE(port, 0); return b; })(), packVarInt(2)])),
      packMcPacket(0x00, Buffer.concat([packMcString(username), Buffer.alloc(16, 0)]))
    ]));
    setTimeout(() => { try { firstSock.destroy(); } catch {} }, 5000);
    return { ok: true, info: 'Raw login sent (5s hold)', viaProxy: `${proxy.proto}://${proxy.host}:${proxy.port}` };
  }

  activeProxyWakeLocks.set(lockKey, now + 22000);
  const mcVersion = process.env.WAKE_MC_VERSION || '1.21.4';
  const proxyLabel = `${proxy.proto}://${proxy.host}:${proxy.port}`;
  firstSock.setTimeout(0); // Xóa timeout 3s cũ của tunnel
  firstSock.pause();

  // Ghi lại 512 bytes đầu tiên từ server để biết chính xác KiyoMC trả về gì nếu đóng socket
  let rawSniff = Buffer.alloc(0);
  let loggedLogin = false;
  firstSock.on('data', (chunk) => {
    if (!loggedLogin && rawSniff.length < 512) {
      rawSniff = Buffer.concat([rawSniff, chunk]).subarray(0, 512);
    }
  });

  setImmediate(() => {
    let settled = false;
    let bot = null;
    const cleanup = (reason) => {
      if (settled) return;
      settled = true;
      activeProxyWakeLocks.delete(lockKey);
      const state = bot && bot._client ? bot._client.state : 'unknown';
      const sniffTxt = rawSniff.length > 0 && !loggedLogin
        ? ` | raw(${rawSniff.length}B): ${rawSniff.toString('utf8').replace(/[^\x20-\x7E]/g, '.')}`
        : '';
      console.log(`[WakeProxyBot] Dong ket noi ${host}:${port} (${reason}, state=${state})${sniffTxt}`);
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
        hideErrors: false,
        checkTimeoutInterval: 25000,
        connect: (client) => {
          // Bắt buộc trì hoãn sau khi createClient gắn xong toàn bộ listener handshake/login
          setTimeout(() => {
            if (settled) return;
            client.setSocket(firstSock);
            client.emit('connect');
            firstSock.resume();
          }, 50);
        }
      });

      bot._client.on('state', (newState, oldState) => {
        console.log(`[WakeProxyBot] State: ${oldState} -> ${newState}`);
      });
      bot._client.on('packet', (data, meta) => {
        if (!loggedLogin && meta && meta.name === 'disconnect') {
          console.log(`[WakeProxyBot][DisconnectPacket] ${JSON.stringify(data)}`);
        }
      });
      bot.on('login', () => {
        loggedLogin = true;
        console.log(`[WakeProxyBot] Da login vao phong cho ${host}:${port} qua ${proxyLabel}`);
      });
      bot.on('spawn', () => console.log(`[WakeProxyBot] Da spawn trong phong cho ${host}:${port}! Dang cho KiyoMC tu bat...`));
      bot.on('messagestr', (msg) => {
        if (msg && msg.trim()) console.log(`[WakeProxyBot][Chat] ${msg.trim()}`);
      });
      bot.on('kicked', (reason) => cleanup(`kicked: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`));
      bot.on('error', (err) => cleanup(`error: ${err.message}`));
      bot.on('end', (reason) => cleanup(`end: ${reason}`));

      setTimeout(() => cleanup('hoan tat 20s trong phong cho'), 20000);
    } catch (e) {
      cleanup(`init err: ${e.message}`);
    }
  });

  return { ok: true, info: `Mineflayer ${mcVersion} connecting via proxy`, viaProxy: proxyLabel };
}

async function handleProxyStatus(req, res) {
  try {
    const providedKey = String(req.headers['x-api-key'] || req.query.key || '').trim();
    const ownerUid = await storage.verifyWakeKey(providedKey);
    if (!ownerUid) return res.status(403).json({ ok: false, error: 'API Key không hợp lệ' });
    if (req.query.refresh === '1' && !isScanning) {
      runBackgroundProxyScan(); // chạy ngầm không chặn response
    }
    return res.json({
      ok: true,
      isScanning,
      rawPoolSize: rawProxyPool.length,
      verifiedCount: verifiedGameProxies.length,
      verifiedProxies: verifiedGameProxies.map((p) => `${p.proto}://${p.host}:${p.port} (${p.source})`),
      scanStats,
      lastPoolFetchAt: lastPoolFetchAt ? new Date(lastPoolFetchAt).toISOString() : null,
      lastScanAt: lastScanAt ? new Date(lastScanAt).toISOString() : null,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
}

app.get('/api/proxy-status', handleProxyStatus);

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

    // Yêu cầu Geyser NetherNet (/v1/join) phải mở xong mới báo online=true
    // để tránh đá người chơi PE sang quá sớm khi Paper vừa lên mà Geyser chưa kịp mở cổng
    const requireGeyser = process.env.REQUIRE_GEYSER_READY !== 'false';

    // 1. Thử trực tiếp cực nhanh (1.8s)
    const httpRes = await probeNetherNetHttpDirect(host, port, 1800);
    if (httpRes.ok) return res.json(httpRes);

    if (!requireGeyser) {
      const javaRes = await probeJavaSlpDirect(host, port, 1800);
      if (javaRes.ok) return res.json(javaRes);
    }

    // 2. Thử qua các proxy VN đã được quét ngầm verify sẵn (chỉ chấp nhận online khi /v1/join của Geyser đã phản hồi)
    for (let i = 0; i < verifiedGameProxies.length && i < 3; i++) {
      const p = verifiedGameProxies[i];
      const pHttp = await probeNetherNetHttpViaProxy(p, host, port, 2800);
      if (pHttp.ok) return res.json(pHttp);

      const pJava = await probeJavaSlpViaProxy(p, host, port, 2500);
      if (pJava.ok) {
        if (requireGeyser && pJava.online) {
          // Paper đã mở nhưng Geyser chưa xong /v1/join -> giữ người chơi ở Limbo thêm vài giây
          return res.json({
            ...pJava,
            online: false,
            sleeping: true,
            reason: 'waiting-for-geyser'
          });
        }
        return res.json(pJava);
      }
    }

    // Nếu danh sách đã verify bị trống mà chưa đang quét -> kích hoạt quét ngầm ngay
    if (verifiedGameProxies.length === 0 && !isScanning) {
      runBackgroundProxyScan(host, port);
    }

    return res.json({
      ok: true,
      online: false,
      sleeping: true,
      method: 'none',
      reason: `direct timeout; verifiedVnProxies=${verifiedGameProxies.length} (scanning=${isScanning}, rawPool=${rawProxyPool.length})`,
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
    const username = body.username || req.query.username || 'WakeBot';
    if (!host) {
      return res.status(400).json({ ok: false, error: 'Thiếu tham số host' });
    }

    // 1. Dùng ngay proxy VN đã verify (chỉ mất ~1-2s, không bao giờ làm Quaxly HttpTimeoutException)
    for (let i = 0; i < verifiedGameProxies.length && i < 3; i++) {
      const p = verifiedGameProxies[i];
      try {
        const w = await sendMinecraftLoginWakeViaProxy(p, host, port, username);
        if (w.ok) {
          return res.status(200).json({
            ok: true,
            status: 'waking',
            viaProxy: w.viaProxy,
            detail: w.info
          });
        }
      } catch {}
    }

    if (verifiedGameProxies.length === 0 && !isScanning) {
      runBackgroundProxyScan(host, port);
    }

    // 2. Fallback gọi botManager trực tiếp (trả về ngay để Quaxly không timeout)
    const result = manager.wakeServer({
      host,
      port,
      username,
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
