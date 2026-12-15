const express = require('express');
const http = require('http');
const https = require('https');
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

// --- Multi-user Wake API Key, Auto VN Proxy Pool, Wake & Status Endpoints ---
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
// AUTO VN PROXY POOL (Zero external dependencies - pure Node.js net/https)
// =====================================================================
const PROXY_CACHE_TTL_MS = 10 * 60 * 1000; // 10 phút cào lại danh sách proxy VN
let proxyPool = [];
let lastPoolFetchAt = 0;
let poolFetchPromise = null;
let cachedGoodProxy = null; // { proto, host, port, lastOkAt }

function fetchHttpsText(url, timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'AlmerrWakeProxy/1.0' } }, (resp) => {
      if (resp.statusCode !== 200) {
        resp.resume();
        return reject(new Error(`HTTP ${resp.statusCode}`));
      }
      let data = '';
      resp.on('data', (c) => { if (data.length < 256 * 1024) data += c; });
      resp.on('end', () => resolve(data));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

function parseCustomProxyEnv() {
  const raw = String(process.env.VN_PROXY_URL || '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw.includes('://') ? raw : `socks5://${raw}`);
    const proto = u.protocol.replace(':', '').toLowerCase();
    return {
      proto: ['socks5', 'socks4', 'http'].includes(proto) ? proto : 'socks5',
      host: u.hostname,
      port: Number(u.port || (proto === 'http' ? 8080 : 1080)),
      username: u.username ? decodeURIComponent(u.username) : '',
      password: u.password ? decodeURIComponent(u.password) : '',
      source: 'env'
    };
  } catch {
    return null;
  }
}

async function refreshVnProxyPool(force = false) {
  const now = Date.now();
  if (!force && proxyPool.length > 0 && now - lastPoolFetchAt < PROXY_CACHE_TTL_MS) {
    return proxyPool;
  }
  if (poolFetchPromise) return poolFetchPromise;

  poolFetchPromise = (async () => {
    const list = [];
    const seen = new Set();
    const add = (proto, host, port, source) => {
      if (!host || !port || Number.isNaN(port)) return;
      const key = `${proto}://${host}:${port}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push({ proto, host, port: Number(port), source });
    };

    const custom = parseCustomProxyEnv();
    if (custom) add(custom.proto, custom.host, custom.port, 'env');

    const jobs = [
      fetchHttpsText('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=5000&country=VN')
        .then((txt) => txt.split(/\r?\n/).forEach((l) => {
          const [h, p] = l.trim().split(':');
          if (h && p) add('socks5', h, p, 'proxyscrape');
        })).catch(() => {}),
      fetchHttpsText('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks4&timeout=5000&country=VN')
        .then((txt) => txt.split(/\r?\n/).forEach((l) => {
          const [h, p] = l.trim().split(':');
          if (h && p) add('socks4', h, p, 'proxyscrape');
        })).catch(() => {}),
      fetchHttpsText('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=5000&country=VN')
        .then((txt) => txt.split(/\r?\n/).forEach((l) => {
          const [h, p] = l.trim().split(':');
          if (h && p) add('http', h, p, 'proxyscrape');
        })).catch(() => {}),
      fetchHttpsText('https://proxylist.geonode.com/api/proxy-list?limit=40&page=1&sort_by=lastChecked&sort_type=desc&country=VN')
        .then((txt) => {
          const json = JSON.parse(txt);
          for (const item of json.data || []) {
            for (const pr of item.protocols || []) {
              const pNorm = pr === 'https' ? 'http' : pr;
              if (['socks5', 'socks4', 'http'].includes(pNorm)) {
                add(pNorm, item.ip, item.port, 'geonode');
              }
            }
          }
        }).catch(() => {}),
    ];

    await Promise.all(jobs);
    if (list.length > 0) {
      proxyPool = list;
      lastPoolFetchAt = Date.now();
      console.log(`[VNProxy] Da bao duoc ${proxyPool.length} proxy VN tu nguon free`);
    }
    poolFetchPromise = null;
    return proxyPool;
  })();

  return poolFetchPromise;
}

// Tạo TCP tunnel qua SOCKS5 / SOCKS4 / HTTP CONNECT tới targetHost:targetPort
function openTunnelViaProxy(proxy, targetHost, targetPort, timeoutMs = 3500) {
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
          if (buf[1] !== 0x00) return fail(`SOCKS5 connect rep=${buf[1]}`);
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
          // SOCKS4a domain resolution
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
        sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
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

// Probe NetherNet /v1/join trực tiếp hoặc qua socket tunnel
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

function probeNetherNetHttpDirect(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.request(
      { host, port, path: '/v1/join', method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': 'AlmerrStatusProxy/1.0' } },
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

async function probeNetherNetHttpViaProxy(proxy, host, port, timeoutMs = 3500) {
  if (proxy.proto === 'http') {
    // Thử chuẩn HTTP forward proxy trước (nhiều HTTP proxy mở port thường nhưng chặn CONNECT port lạ)
    const viaForward = await new Promise((resolve) => {
      const req = http.request({
        host: proxy.host,
        port: proxy.port,
        path: `http://${host}:${port}/v1/join`,
        method: 'GET',
        timeout: timeoutMs,
        headers: { Host: `${host}:${port}`, 'User-Agent': 'AlmerrStatusProxy/1.0' }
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

function runJavaSlpOnSocket(sock, host, port, timeoutMs = 3500) {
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

function probeJavaSlpDirect(host, port, timeoutMs = 2500) {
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

async function probeJavaSlpViaProxy(proxy, host, port, timeoutMs = 3500) {
  try {
    const sock = await openTunnelViaProxy(proxy, host, port, timeoutMs);
    const res = await runJavaSlpOnSocket(sock, host, port, timeoutMs);
    if (res.ok) res.viaProxy = `${proxy.proto}://${proxy.host}:${proxy.port}`;
    return res;
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

async function probeWithAutoVnProxy(host, port) {
  await refreshVnProxyPool(false);
  const candidates = [];
  if (cachedGoodProxy) candidates.push(cachedGoodProxy);
  for (const p of proxyPool) {
    if (!cachedGoodProxy || `${p.proto}://${p.host}:${p.port}` !== `${cachedGoodProxy.proto}://${cachedGoodProxy.host}:${cachedGoodProxy.port}`) {
      candidates.push(p);
    }
  }

  // Test theo batch 5 proxy một lần để nhanh mà không ngốn RAM/socket
  const BATCH = 5;
  for (let i = 0; i < candidates.length && i < 30; i += BATCH) {
    const slice = candidates.slice(i, i + BATCH);
    const results = await Promise.all(slice.map(async (proxy) => {
      const hRes = await probeNetherNetHttpViaProxy(proxy, host, port, 3200);
      if (hRes.ok) return { proxy, res: hRes };
      const jRes = await probeJavaSlpViaProxy(proxy, host, port, 3200);
      if (jRes.ok) return { proxy, res: jRes };
      return null;
    }));
    const hit = results.find(Boolean);
    if (hit) {
      cachedGoodProxy = { ...hit.proxy, lastOkAt: Date.now() };
      return hit.res;
    }
  }
  return null;
}

// Gửi gói Java Login Wake (Handshake nextState=2 + LoginStart) qua SOCKS/HTTP proxy VN
async function sendMinecraftLoginWakeViaProxy(proxy, host, port, username = 'WakeBot') {
  const sock = await openTunnelViaProxy(proxy, host, port, 4000);
  return new Promise((resolve) => {
    let finished = false;
    const done = (ok, info) => {
      if (finished) return;
      finished = true;
      try { sock.destroy(); } catch {}
      resolve({ ok, info, viaProxy: `${proxy.proto}://${proxy.host}:${proxy.port}` });
    };
    sock.setTimeout(4000);
    sock.on('timeout', () => done(true, 'Wake packet sent (timeout after handshake)'));
    sock.on('error', (e) => done(false, e.code || e.message));

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(port, 0);
    const handshake = packMcPacket(0x00, Buffer.concat([
      packVarInt(777),
      packMcString(host),
      portBuf,
      packVarInt(2) // nextState = 2 (Login)
    ]));
    // 1.20.2+ LoginStart có thêm UUID (16 bytes) hoặc chỉ username tùy bản; KiyoMC Free Wake chỉ cần nhận kết nối Login
    const fakeUuid = Buffer.alloc(16, 0);
    const loginStart = packMcPacket(0x00, Buffer.concat([
      packMcString(username),
      fakeUuid
    ]));
    sock.write(Buffer.concat([handshake, loginStart]));

    sock.on('data', (chunk) => {
      // Nhận được phản hồi (Disconnect reason / SetCompression / EncryptionRequest) = đã chạm tới KiyoMC Wake thành công!
      done(true, `Server replied ${chunk.length}B`);
    });
  });
}

async function wakeWithAutoVnProxy(host, port, username) {
  await refreshVnProxyPool(false);
  const candidates = [];
  if (cachedGoodProxy) candidates.push(cachedGoodProxy);
  for (const p of proxyPool) {
    if (!cachedGoodProxy || `${p.proto}://${p.host}:${p.port}` !== `${cachedGoodProxy.proto}://${cachedGoodProxy.host}:${cachedGoodProxy.port}`) {
      candidates.push(p);
    }
  }

  const BATCH = 4;
  for (let i = 0; i < candidates.length && i < 24; i += BATCH) {
    const slice = candidates.slice(i, i + BATCH);
    const results = await Promise.all(slice.map((p) =>
      sendMinecraftLoginWakeViaProxy(p, host, port, username).catch((e) => ({ ok: false, info: e.message }))
    ));
    const hit = results.find((r) => r && r.ok);
    if (hit) {
      return hit;
    }
  }
  return null;
}

async function handleProxyStatus(req, res) {
  try {
    const providedKey = String(req.headers['x-api-key'] || req.query.key || '').trim();
    const ownerUid = await storage.verifyWakeKey(providedKey);
    if (!ownerUid) return res.status(403).json({ ok: false, error: 'API Key không hợp lệ' });
    const force = req.query.refresh === '1';
    const list = await refreshVnProxyPool(force);
    return res.json({
      ok: true,
      poolSize: list.length,
      lastFetchAt: lastPoolFetchAt ? new Date(lastPoolFetchAt).toISOString() : null,
      cachedGoodProxy: cachedGoodProxy ? `${cachedGoodProxy.proto}://${cachedGoodProxy.host}:${cachedGoodProxy.port}` : null,
      sample: list.slice(0, 10).map((p) => `${p.proto}://${p.host}:${p.port} (${p.source})`)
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

    // 1. Thử gọi trực tiếp trước (nhanh 2.5s)
    const httpRes = await probeNetherNetHttpDirect(host, port, 2500);
    if (httpRes.ok) return res.json(httpRes);

    const javaRes = await probeJavaSlpDirect(host, port, 2200);
    if (javaRes.ok) return res.json(javaRes);

    // 2. Nếu trực tiếp bị chặn/timeout -> tự bào proxy VN & đi vòng
    const proxyRes = await probeWithAutoVnProxy(host, port);
    if (proxyRes) return res.json(proxyRes);

    return res.json({
      ok: true,
      online: false,
      sleeping: true,
      method: 'none',
      reason: `direct(${httpRes.error}/${javaRes.error}) + vnProxyPool(${proxyPool.length}) failed`,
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

    // Thử wake qua pool proxy VN trước (vì direct từ Render bị KiyoMC chặn)
    const proxyWake = await wakeWithAutoVnProxy(host, port, username);
    if (proxyWake) {
      return res.status(200).json({
        ok: true,
        status: 'waking',
        viaProxy: proxyWake.viaProxy,
        detail: proxyWake.info
      });
    }

    // Fallback về botManager trực tiếp nếu proxy pool hết con sống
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
