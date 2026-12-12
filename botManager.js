// Runs up to 3 Mineflayer bots per user with auto-reconnect, auto-login, no-code modules,
// live telemetry, movement controls, inventory management, and custom JS scripting.
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const vm = require('vm');

const MAX_BOTS = Number(process.env.MAX_BOTS || 60);
const VALID_SLOTS = ['1', '2', '3'];
const FOOD_NAMES = /apple|bread|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|carrot|melon|cookie|pie|stew|soup|berry|berries|honey|kelp|cake|chorus/i;

const bots = new Map(); // `${uid}:${slot}` -> entry
const keyOf = (uid, slot) => {
  const s = String(slot || '1');
  if (!VALID_SLOTS.includes(s)) throw new Error('Slot bot không hợp lệ (chỉ 1, 2, 3)');
  return `${uid}:${s}`;
};

function start(uid, slot, opts, script, emit) {
  const s = String(slot || '1');
  const k = keyOf(uid, s);
  const existing = bots.get(k);
  if (existing && (existing.status === 'connecting' || existing.status === 'online')) {
    throw new Error(`Bot ${s} đang chạy hoặc đang kết nối`);
  }
  if (existing?.reconnectTimer) {
    clearTimeout(existing.reconnectTimer);
    bots.delete(k);
  }
  if (bots.size >= MAX_BOTS) throw new Error('Server đã đạt số bot tối đa');

  const host = String(opts.host || '').trim();
  const port = Number(opts.port) || 25565;
  const username = String(opts.username || ('BotMC_' + s)).trim().slice(0, 16) || ('BotMC_' + s);
  const version = String(opts.version || '').trim() || false;
  const autoReconnect = !!opts.autoReconnect;
  const loginPassword = String(opts.loginPassword || '').trim();
  if (!host) throw new Error('Thiếu địa chỉ server');

  const log = (...a) => emit('log', { slot: s, text: a.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ') });
  const setStatus = (st) => emit('status', { slot: s, status: st });

  setStatus('connecting');
  log(`⏳ Đang kết nối tới ${host}:${port} (${username})...`);

  let bot;
  try {
    bot = mineflayer.createBot({ host, port, username, version, auth: 'offline' });
  } catch (e) {
    setStatus('offline');
    throw e;
  }

  bot.loadPlugin(pathfinder);
  const entry = {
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
    const t = fn(() => { try { cb(); } catch (e) { log('Lỗi:', e.message); } }, ms);
    entry.timers.add(t);
    return t;
  };

  bot.once('spawn', () => {
    entry.status = 'online';
    setStatus('online');
    log('✅ Bot đã vào server thành công!');

    // Auto-Login for crack servers
    if (loginPassword) {
      entry.timers.add(setTimeout(() => {
        try { bot.chat(`/login ${loginPassword}`); log('🔑 Đã gửi lệnh /login tự động'); } catch {}
      }, 1500));
    }

    // Telemetry + No-code modules loop (every 1.5s)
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
          health: Math.round((bot.health ?? 0) * 10) / 10,
          food: Math.round((bot.food ?? 0) * 10) / 10,
          pos: pos ? { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) } : null,
          players,
          inventory,
          features: entry.features,
        });

        // Auto-Eat
        if (entry.features.autoEat && !entry.eating && typeof bot.food === 'number' && bot.food < 16) {
          const food = bot.inventory.items().find((i) => FOOD_NAMES.test(i.name));
          if (food) {
            entry.eating = true;
            try {
              await bot.equip(food, 'hand');
              await bot.consume();
              log(`🍖 Đã tự ăn ${food.displayName || food.name}`);
            } catch {}
            entry.eating = false;
          }
        }

        // Auto-Attack nearest hostile mob
        if (entry.features.autoAttack && bot.entity) {
          const mob = bot.nearestEntity((e) => e.type === 'mob' && e.kind === 'Hostile mobs' && e.position.distanceTo(bot.entity.position) < 4.5);
          if (mob) {
            try { bot.attack(mob); } catch {}
          }
        }

        // Follow Player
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

    // Auto-AFK loop (every 12s)
    const afkLoop = setInterval(() => {
      if (entry.status !== 'online' || !entry.features.autoAfk) return;
      try {
        bot.setControlState('jump', true);
        setTimeout(() => { try { bot.setControlState('jump', false); } catch {} }, 250);
        bot.look(Math.random() * Math.PI * 2, 0, true).catch(() => {});
      } catch {}
    }, 12000);
    entry.timers.add(afkLoop);

    // Run user custom JS script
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
      res.catch((e) => log('Lỗi script:', e.message));
    } catch (e) { log('Lỗi script:', e.message); }
  });

  bot.on('chat', (u, m) => emit('log', { slot: s, text: `<${u}> ${m}` }));
  bot.on('messagestr', (m) => {
    if (!loginPassword) return;
    if (/\/register\b/i.test(m)) {
      try { bot.chat(`/register ${loginPassword} ${loginPassword}`); log('🔑 Đã gửi lệnh /register tự động'); } catch {}
    } else if (/\/login\b/i.test(m)) {
      try { bot.chat(`/login ${loginPassword}`); } catch {}
    }
  });
  bot.on('kicked', (r) => log('⚠️ Bị kick:', r));
  bot.on('error', (e) => {
    const msg = e.message || String(e);
    log('❌ Lỗi:', msg);
    if (entry.status === 'connecting') {
      cleanupEntry(k, entry);
      setStatus('offline');
    }
  });
  bot.on('end', () => {
    if (bots.get(k) !== entry) return;
    cleanupEntry(k, entry);
    setStatus('offline');
    log('🔌 Đã ngắt kết nối');
    if (autoReconnect && !entry.manualStop) {
      log('🔄 Tự động kết nối lại sau 5 giây...');
      const holder = { status: 'reconnecting', manualStop: false, timers: new Set(), reconnectTimer: null };
      bots.set(k, holder);
      setStatus('connecting');
      holder.reconnectTimer = setTimeout(() => {
        if (bots.get(k) !== holder || holder.manualStop) return;
        bots.delete(k);
        try { start(uid, s, { ...opts, features: entry.features }, script, emit); }
        catch (e) { log('❌ Lỗi kết nối lại:', e.message); setStatus('offline'); }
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
  try { e.bot?.quit(); } catch {}
}

function chat(uid, slot, message) {
  const e = bots.get(keyOf(uid, slot));
  if (!e || e.status !== 'online') throw new Error('Bot chưa vào server');
  const msg = String(message || '').trim().slice(0, 256);
  if (msg) e.bot.chat(msg);
}

function setFeatures(uid, slot, patch) {
  const e = bots.get(keyOf(uid, slot));
  if (!e || !e.features) return;
  if ('autoAfk' in patch) e.features.autoAfk = !!patch.autoAfk;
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
  e.bot.setControlState(action, !!state);
}

async function inventoryAction(uid, slot, type, itemSlot) {
  const e = bots.get(keyOf(uid, slot));
  if (!e || e.status !== 'online') throw new Error('Bot chưa vào server');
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


// --- Multi-user API Wake Bot (dong bo theo host:port, khong hardcode IP) ---
const activeWakeTargets = new Map();

function wakeServer({ host, port = 25565, username = 'WakeBot', version = false, requestedBy = 'api' } = {}) {
  const cleanHost = String(host || '').trim();
  if (!cleanHost) return { ok: false, error: 'Thiếu địa chỉ host' };

  const cleanPort = Number(port) || 25565;
  const targetKey = `${cleanHost.toLowerCase()}:${cleanPort}`;
  const now = Date.now();
  const prev = activeWakeTargets.get(targetKey);
  if (prev && (prev.bot || now - prev.at < 25000)) {
    return { ok: true, status: 'already_waking', host: cleanHost, port: cleanPort };
  }

  const cleanUser = String(username || 'WakeBot').trim().slice(0, 16) || 'WakeBot';
  const cleanVer = String(version || '').trim() || false;
  console.log(`[WakeAPI] Bot ${cleanUser} dang danh thuc ${cleanHost}:${cleanPort} (boi: ${requestedBy})`);

  let finished = false;
  let bot = null;
  const state = { bot: null, at: now };
  activeWakeTargets.set(targetKey, state);

  const cleanup = (reason) => {
    if (finished) return;
    finished = true;
    clearTimeout(hardTimeout);
    state.bot = null;
    try { if (bot) bot.quit(); } catch {}
    try { if (bot && bot._client) bot._client.end(); } catch {}
    console.log(`[WakeAPI] Da ngat bot khoi ${targetKey} (${reason})`);
  };

  const hardTimeout = setTimeout(() => cleanup('timeout-25s'), 25000);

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

    bot.once('spawn', () => {
      console.log(`[WakeAPI] Da vao ${targetKey}! Tu dong thoat sau 2s.`);
      setTimeout(() => cleanup('spawned-ok'), 2000);
    });
    bot.once('kicked', (reason) => {
      console.log(`[WakeAPI] ${targetKey} kicked:`, String(reason).slice(0, 150));
      cleanup('kicked');
    });
    bot.once('error', (err) => {
      console.log(`[WakeAPI] ${targetKey} error:`, err?.message || err);
      cleanup('error');
    });
    bot.once('end', () => cleanup('end'));
  } catch (e) {
    cleanup('exception: ' + e.message);
    return { ok: false, error: e.message };
  }

  return { ok: true, status: 'waking', host: cleanHost, port: cleanPort, bot: cleanUser };
}

module.exports = { start, stop, chat, setFeatures, control, inventoryAction, statuses, wakeServer };

