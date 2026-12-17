const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const vm = require('vm');

let bedrock = null;
try { bedrock = require('bedrock-protocol'); } catch {}

const MAX_BOTS = Number(process.env.MAX_BOTS || 60);
const VALID_SLOTS = ['1', '2', '3'];
const FOOD_NAMES = /apple|bread|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|carrot|melon|cookie|pie|stew|soup|berry|berries|honey|kelp|cake|chorus/i;

const bots = new Map();
const keyOf = (uid, slot) => {
  const s = String(slot || '1');
  if (!VALID_SLOTS.includes(s)) throw new Error('Slot bot chỉ hỗ trợ 1, 2 hoặc 3');
  return `${uid}:${s}`;
};

function sanitizeError(err) {
  const msg = String(err?.message || err || 'Lỗi kết nối');
  if (/ETIMEDOUT|timeout/i.test(msg)) return 'Hết thời gian kết nối';
  if (/ECONNREFUSED/i.test(msg)) return 'Server từ chối kết nối';
  if (/ENOTFOUND/i.test(msg)) return 'Không tìm thấy địa chỉ server';
  return msg.replace(/\/[^\s:]+/g, '').trim().slice(0, 140) || 'Lỗi kết nối';
}

function sendBedrockChat(client, username, message) {
  client.queue('text', {
    type: 'chat',
    needs_translation: false,
    source_name: username,
    xuid: '',
    platform_chat_id: '',
    filtered_message: '',
    message,
  });
}

function startBedrockBot(uid, s, k, opts, script, emit) {
  if (!bedrock) throw new Error('Chưa cài đặt thư viện bedrock-protocol');

  const host = String(opts.host || '').trim();
  const port = Number(opts.port) || 19132;
  const username = String(opts.username || ('BotPE_' + s)).trim().slice(0, 16) || ('BotPE_' + s);
  const version = String(opts.version || '').trim() || undefined;
  const offline = opts.bedrockAuth !== 'xbox';
  const autoReconnect = !!opts.autoReconnect;
  const loginPassword = String(opts.loginPassword || '').trim();

  const log = (...a) => emit('log', { slot: s, text: a.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ') });
  const setStatus = (st) => emit('status', { slot: s, status: st });

  setStatus('connecting');
  log(`Đang kết nối Bedrock tới ${host}:${port} (${username})...`);

  const clientOpts = {
    host,
    port,
    username,
    offline,
    raknetBackend: process.env.BEDROCK_RAKNET_BACKEND || 'raknet-node',
    connectTimeout: 12000,
    onMsaCode: (data) => {
      if (data?.verification_uri && data?.user_code) {
        log(`Đăng nhập Microsoft: mở ${data.verification_uri} và nhập mã ${data.user_code}`);
      }
    },
  };
  if (version) clientOpts.version = version;

  let client;
  try {
    client = bedrock.createClient(clientOpts);
  } catch (e) {
    setStatus('offline');
    throw new Error(sanitizeError(e));
  }

  const state = {
    runtimeEntityId: 0n,
    pos: { x: 0, y: 64, z: 0 },
    yaw: 0,
    pitch: 0,
    health: 20,
    food: 20,
    tick: 0n,
    players: new Map(),
  };

  const entry = {
    edition: 'bedrock',
    client,
    username,
    state,
    slot: s,
    timers: new Set(),
    status: 'connecting',
    manualStop: false,
    reconnectTimer: null,
    features: {
      autoAfk: !!opts.features?.autoAfk,
      autoEat: false,
      autoAttack: false,
      followPlayer: '',
    },
  };
  bots.set(k, entry);

  const track = (fn) => (cb, ms) => {
    const t = fn(() => { try { cb(); } catch (e) { log('Lỗi script:', sanitizeError(e)); } }, ms);
    entry.timers.add(t);
    return t;
  };

  client.on('start_game', (packet) => {
    if (packet.runtime_entity_id !== undefined) state.runtimeEntityId = BigInt(packet.runtime_entity_id);
    if (packet.player_position) {
      state.pos = {
        x: Number(packet.player_position.x || 0),
        y: Number(packet.player_position.y || 64),
        z: Number(packet.player_position.z || 0),
      };
    }
  });

  client.on('move_player', (packet) => {
    if (packet.runtime_id !== undefined && BigInt(packet.runtime_id) === state.runtimeEntityId && packet.position) {
      state.pos = {
        x: Number(packet.position.x || state.pos.x),
        y: Number(packet.position.y || state.pos.y),
        z: Number(packet.position.z || state.pos.z),
      };
    }
  });

  client.on('update_attributes', (packet) => {
    if (packet.runtime_entity_id !== undefined && BigInt(packet.runtime_entity_id) !== state.runtimeEntityId) return;
    for (const attr of packet.attributes || []) {
      if (attr.name === 'minecraft:health') state.health = Number(attr.current ?? state.health);
      if (attr.name === 'minecraft:player.hunger') state.food = Number(attr.current ?? state.food);
    }
  });

  client.on('player_list', (packet) => {
    const recs = packet.records?.records || [];
    if (packet.records?.type === 'add') {
      for (const r of recs) {
        if (r.uuid && r.username) state.players.set(String(r.uuid), String(r.username));
      }
    } else if (packet.records?.type === 'remove') {
      for (const r of recs) {
        if (r.uuid) state.players.delete(String(r.uuid));
      }
    }
  });

  client.once('spawn', () => {
    entry.status = 'online';
    setStatus('online');
    log('Bot Bedrock đã vào server.');

    if (loginPassword) {
      entry.timers.add(setTimeout(() => {
        try {
          sendBedrockChat(client, username, `/login ${loginPassword}`);
          log('Đã gửi lệnh đăng nhập tự động.');
        } catch {}
      }, 1500));
    }

    const tick = setInterval(() => {
      if (entry.status !== 'online') return;
      emit('telemetry', {
        slot: s,
        edition: 'bedrock',
        health: Math.round(state.health * 10) / 10,
        food: Math.round(state.food * 10) / 10,
        pos: { x: Math.round(state.pos.x), y: Math.round(state.pos.y), z: Math.round(state.pos.z) },
        players: Array.from(state.players.values()).slice(0, 50),
        inventory: [],
        features: entry.features,
      });
    }, 1500);
    entry.timers.add(tick);

    const afkLoop = setInterval(() => {
      if (entry.status !== 'online' || !entry.features.autoAfk) return;
      try {
        state.yaw = (state.yaw + 45) % 360;
        state.tick += 1n;
        client.queue('move_player', {
          runtime_id: state.runtimeEntityId,
          position: state.pos,
          pitch: state.pitch,
          yaw: state.yaw,
          head_yaw: state.yaw,
          mode: 'normal',
          on_ground: true,
          ridden_runtime_id: 0n,
          tick: state.tick,
        });
      } catch {}
    }, 12000);
    entry.timers.add(afkLoop);

    if (!script) return;
    const botAdapter = {
      username,
      edition: 'bedrock',
      chat: (msg) => sendBedrockChat(client, username, String(msg || '').slice(0, 256)),
      quit: () => stop(uid, s),
    };
    const sandbox = {
      bot: botAdapter,
      client,
      log,
      console: { log, error: log, warn: log },
      Math,
      JSON,
      Date,
      setTimeout: track(setTimeout),
      setInterval: track(setInterval),
      sleep: (ms) => new Promise((r) => entry.timers.add(setTimeout(r, Math.min(ms, 60000)))),
    };
    try {
      vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
      const res = new vm.Script(`(async()=>{\n${script}\n})()`, { filename: 'user-script.js' })
        .runInContext(sandbox, { timeout: 2000 });
      res.catch((e) => log('Lỗi script:', sanitizeError(e)));
    } catch (e) {
      log('Lỗi script:', sanitizeError(e));
    }
  });

  client.on('text', (packet) => {
    const msg = String(packet.message || '').trim();
    if (!msg) return;
    const sender = String(packet.source_name || '').trim();
    emit('log', { slot: s, text: sender ? `<${sender}> ${msg}` : msg });

    if (loginPassword) {
      if (/\/register\b/i.test(msg)) {
        try {
          sendBedrockChat(client, username, `/register ${loginPassword} ${loginPassword}`);
          log('Đã gửi lệnh đăng ký tự động.');
        } catch {}
      } else if (/\/login\b/i.test(msg)) {
        try { sendBedrockChat(client, username, `/login ${loginPassword}`); } catch {}
      }
    }
  });

  client.on('kick', (packet) => {
    const reason = String(packet?.message || 'Bị ngắt khỏi server').slice(0, 140);
    log('Bị kick:', reason);
  });

  client.on('error', (err) => {
    log('Lỗi:', sanitizeError(err));
    if (entry.status === 'connecting') {
      cleanupEntry(k, entry);
      setStatus('offline');
    }
  });

  client.on('close', () => {
    if (bots.get(k) !== entry) return;
    cleanupEntry(k, entry);
    setStatus('offline');
    log('Đã ngắt kết nối.');
    if (autoReconnect && !entry.manualStop) {
      log('Tự động kết nối lại sau 5 giây...');
      const holder = { status: 'reconnecting', manualStop: false, timers: new Set(), reconnectTimer: null };
      bots.set(k, holder);
      setStatus('connecting');
      holder.reconnectTimer = setTimeout(() => {
        if (bots.get(k) !== holder || holder.manualStop) return;
        bots.delete(k);
        try { start(uid, s, { ...opts, features: entry.features }, script, emit); }
        catch (e) { log('Lỗi kết nối lại:', sanitizeError(e)); setStatus('offline'); }
      }, 5000);
    }
  });
}

function start(uid, slot, opts, script, emit) {
  const s = String(slot || '1');
  const k = keyOf(uid, s);
  const existing = bots.get(k);
  if (existing && (existing.status === 'connecting' || existing.status === 'online')) {
    throw new Error(`Bot ${s} đang chạy`);
  }
  if (existing?.reconnectTimer) {
    clearTimeout(existing.reconnectTimer);
    bots.delete(k);
  }
  if (bots.size >= MAX_BOTS) throw new Error('Đã đạt giới hạn số bot');

  const host = String(opts.host || '').trim();
  if (!host) throw new Error('Thiếu địa chỉ server');

  if (opts.edition === 'bedrock') {
    return startBedrockBot(uid, s, k, opts, script, emit);
  }

  const port = Number(opts.port) || 25565;
  const username = String(opts.username || ('BotMC_' + s)).trim().slice(0, 16) || ('BotMC_' + s);
  const version = String(opts.version || '').trim() || false;
  const autoReconnect = !!opts.autoReconnect;
  const loginPassword = String(opts.loginPassword || '').trim();

  const log = (...a) => emit('log', { slot: s, text: a.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ') });
  const setStatus = (st) => emit('status', { slot: s, status: st });

  setStatus('connecting');
  log(`Đang kết nối Java tới ${host}:${port} (${username})...`);

  let bot;
  try {
    bot = mineflayer.createBot({ host, port, username, version, auth: 'offline' });
  } catch (e) {
    setStatus('offline');
    throw new Error(sanitizeError(e));
  }

  bot.loadPlugin(pathfinder);
  const entry = {
    edition: 'java',
    bot,
    slot: s,
    timers: new Set(),
    status: 'connecting',
    manualStop: false,
    reconnectTimer: null,
    eating: false,
    features: {
      autoAfk: !!opts.features?.autoAfk,
      autoEat: !!opts.features?.autoEat,
      autoAttack: !!opts.features?.autoAttack,
      followPlayer: String(opts.features?.followPlayer || '').trim(),
    },
  };
  bots.set(k, entry);

  const track = (fn) => (cb, ms) => {
    const t = fn(() => { try { cb(); } catch (e) { log('Lỗi script:', sanitizeError(e)); } }, ms);
    entry.timers.add(t);
    return t;
  };

  bot.once('spawn', () => {
    entry.status = 'online';
    setStatus('online');
    log('Bot Java đã vào server.');

    if (loginPassword) {
      entry.timers.add(setTimeout(() => {
        try { bot.chat(`/login ${loginPassword}`); log('Đã gửi lệnh đăng nhập tự động.'); } catch {}
      }, 1500));
    }

    const tick = setInterval(async () => {
      if (entry.status !== 'online') return;
      try {
        const pos = bot.entity?.position;
        const players = Object.keys(bot.players || {}).slice(0, 50);
        const inventory = (bot.inventory?.items() || []).map((it) => ({
          slot: it.slot,
          name: it.displayName || it.name,
          rawName: it.name,
          count: it.count,
        }));
        emit('telemetry', {
          slot: s,
          edition: 'java',
          health: Math.round((bot.health ?? 0) * 10) / 10,
          food: Math.round((bot.food ?? 0) * 10) / 10,
          pos: pos ? { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) } : null,
          players,
          inventory,
          features: entry.features,
        });

        if (entry.features.autoEat && !entry.eating && typeof bot.food === 'number' && bot.food < 16) {
          const food = bot.inventory.items().find((i) => FOOD_NAMES.test(i.name));
          if (food) {
            entry.eating = true;
            try {
              await bot.equip(food, 'hand');
              await bot.consume();
              log(`Đã tự ăn ${food.displayName || food.name}.`);
            } catch {}
            entry.eating = false;
          }
        }

        if (entry.features.autoAttack && bot.entity) {
          const mob = bot.nearestEntity((e) => e.type === 'mob' && e.kind === 'Hostile mobs' && e.position.distanceTo(bot.entity.position) < 4.5);
          if (mob) {
            try { bot.attack(mob); } catch {}
          }
        }

        if (entry.features.followPlayer) {
          const target = bot.players[entry.features.followPlayer]?.entity;
          if (target) {
            bot.pathfinder.setMovements(new Movements(bot));
            bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
          }
        }
      } catch {}
    }, 1500);
    entry.timers.add(tick);

    const afkLoop = setInterval(() => {
      if (entry.status !== 'online' || !entry.features.autoAfk) return;
      try {
        bot.setControlState('jump', true);
        setTimeout(() => { try { bot.setControlState('jump', false); } catch {} }, 250);
        bot.look(Math.random() * Math.PI * 2, 0, true).catch(() => {});
      } catch {}
    }, 12000);
    entry.timers.add(afkLoop);

    if (!script) return;
    const sandbox = {
      bot, log, console: { log, error: log, warn: log },
      goals, Movements, Math, JSON, Date,
      setTimeout: track(setTimeout), setInterval: track(setInterval),
      sleep: (ms) => new Promise((r) => entry.timers.add(setTimeout(r, Math.min(ms, 60000)))),
    };
    try {
      vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
      const res = new vm.Script(`(async()=>{\n${script}\n})()`, { filename: 'user-script.js' })
        .runInContext(sandbox, { timeout: 2000 });
      res.catch((e) => log('Lỗi script:', sanitizeError(e)));
    } catch (e) { log('Lỗi script:', sanitizeError(e)); }
  });

  bot.on('chat', (u, m) => emit('log', { slot: s, text: `<${u}> ${m}` }));
  bot.on('messagestr', (m) => {
    if (!loginPassword) return;
    if (/\/register\b/i.test(m)) {
      try { bot.chat(`/register ${loginPassword} ${loginPassword}`); log('Đã gửi lệnh đăng ký tự động.'); } catch {}
    } else if (/\/login\b/i.test(m)) {
      try { bot.chat(`/login ${loginPassword}`); } catch {}
    }
  });
  bot.on('kicked', (r) => log('Bị kick:', String(r || '').slice(0, 140)));
  bot.on('error', (e) => {
    log('Lỗi:', sanitizeError(e));
    if (entry.status === 'connecting') {
      cleanupEntry(k, entry);
      setStatus('offline');
    }
  });
  bot.on('end', () => {
    if (bots.get(k) !== entry) return;
    cleanupEntry(k, entry);
    setStatus('offline');
    log('Đã ngắt kết nối.');
    if (autoReconnect && !entry.manualStop) {
      log('Tự động kết nối lại sau 5 giây...');
      const holder = { status: 'reconnecting', manualStop: false, timers: new Set(), reconnectTimer: null };
      bots.set(k, holder);
      setStatus('connecting');
      holder.reconnectTimer = setTimeout(() => {
        if (bots.get(k) !== holder || holder.manualStop) return;
        bots.delete(k);
        try { start(uid, s, { ...opts, features: entry.features }, script, emit); }
        catch (e) { log('Lỗi kết nối lại:', sanitizeError(e)); setStatus('offline'); }
      }, 5000);
    }
  });
}

function cleanupEntry(k, e) {
  e.timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
  if (e.reconnectTimer) clearTimeout(e.reconnectTimer);
  if (bots.get(k) === e) bots.delete(k);
}

function stop(uid, slot) {
  const k = keyOf(uid, slot);
  const e = bots.get(k);
  if (!e) return;
  e.manualStop = true;
  cleanupEntry(k, e);
  try {
    if (e.edition === 'bedrock') e.client?.close();
    else e.bot?.quit();
  } catch {}
}

function chat(uid, slot, message) {
  const e = bots.get(keyOf(uid, slot));
  if (!e || e.status !== 'online') throw new Error('Bot chưa vào server');
  const msg = String(message || '').trim().slice(0, 256);
  if (!msg) return;
  if (e.edition === 'bedrock') sendBedrockChat(e.client, e.username, msg);
  else e.bot.chat(msg);
}

function setFeatures(uid, slot, patch) {
  const e = bots.get(keyOf(uid, slot));
  if (!e || !e.features) return;
  if ('autoAfk' in patch) e.features.autoAfk = !!patch.autoAfk;
  if (e.edition === 'bedrock') return;
  if ('autoEat' in patch) e.features.autoEat = !!patch.autoEat;
  if ('autoAttack' in patch) e.features.autoAttack = !!patch.autoAttack;
  if ('followPlayer' in patch) {
    e.features.followPlayer = String(patch.followPlayer || '').trim();
    if (!e.features.followPlayer) {
      try { e.bot?.pathfinder?.setGoal(null); } catch {}
    }
  }
}

function control(uid, slot, action, state) {
  const e = bots.get(keyOf(uid, slot));
  if (!e || e.status !== 'online') throw new Error('Bot chưa vào server');
  const allowed = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'];
  if (!allowed.includes(action)) throw new Error('Lệnh di chuyển không hợp lệ');

  if (e.edition === 'bedrock') {
    if (!state) return;
    const step = 0.5;
    if (action === 'forward') e.state.pos.z += step;
    else if (action === 'back') e.state.pos.z -= step;
    else if (action === 'left') e.state.pos.x -= step;
    else if (action === 'right') e.state.pos.x += step;
    else if (action === 'jump') e.state.pos.y += 0.5;
    e.state.tick += 1n;
    try {
      e.client.queue('move_player', {
        runtime_id: e.state.runtimeEntityId,
        position: e.state.pos,
        pitch: e.state.pitch,
        yaw: e.state.yaw,
        head_yaw: e.state.yaw,
        mode: 'normal',
        on_ground: action !== 'jump',
        ridden_runtime_id: 0n,
        tick: e.state.tick,
      });
    } catch {}
    return;
  }

  e.bot.setControlState(action, !!state);
}

async function inventoryAction(uid, slot, type, itemSlot) {
  const e = bots.get(keyOf(uid, slot));
  if (!e || e.status !== 'online') throw new Error('Bot chưa vào server');
  if (e.edition === 'bedrock') throw new Error('Bot Bedrock chưa hỗ trợ thao tác túi đồ');
  const item = e.bot.inventory.items().find((i) => i.slot === Number(itemSlot));
  if (!item) throw new Error('Không tìm thấy vật phẩm');
  if (type === 'equip') await e.bot.equip(item, 'hand');
  else if (type === 'drop') await e.bot.tossStack(item);
}

function statuses(uid) {
  const out = {};
  for (const s of VALID_SLOTS) {
    const e = bots.get(`${uid}:${s}`);
    out[s] = e ? (e.status === 'reconnecting' ? 'connecting' : e.status) : 'offline';
  }
  return out;
}

const activeWakeTargets = new Map();

function wakeServer({ host, port = 25565, username = 'WakeBot', version = false } = {}) {
  const cleanHost = String(host || '').trim();
  if (!cleanHost) return { ok: false, error: 'Thiếu địa chỉ host' };

  const cleanPort = Number(port) || 25565;
  const targetKey = `${cleanHost.toLowerCase()}:${cleanPort}`;
  const now = Date.now();
  const prev = activeWakeTargets.get(targetKey);
  if (prev && (prev.bot || now - prev.at < 25000)) {
    return { ok: true, status: 'already_waking' };
  }

  const cleanUser = String(username || 'WakeBot').trim().slice(0, 16) || 'WakeBot';
  const cleanVer = String(version || '').trim() || false;

  let finished = false;
  let bot = null;
  const state = { bot: null, at: now };
  activeWakeTargets.set(targetKey, state);

  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearTimeout(hardTimeout);
    state.bot = null;
    try { if (bot) bot.quit(); } catch {}
    try { if (bot && bot._client) bot._client.end(); } catch {}
  };

  const hardTimeout = setTimeout(cleanup, 25000);

  try {
    bot = mineflayer.createBot({
      host: cleanHost,
      port: cleanPort,
      username: cleanUser,
      version: cleanVer,
      auth: 'offline',
      hideErrors: true,
    });
    state.bot = bot;

    bot.once('spawn', () => setTimeout(cleanup, 2000));
    bot.once('kicked', cleanup);
    bot.once('error', cleanup);
    bot.once('end', cleanup);
  } catch (e) {
    cleanup();
    return { ok: false, error: sanitizeError(e) };
  }

  return { ok: true, status: 'waking' };
}

module.exports = { start, stop, chat, setFeatures, control, inventoryAction, statuses, wakeServer };
