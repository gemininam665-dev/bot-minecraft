const crypto = require('crypto');
const admin = require('firebase-admin');

const GLOBAL_QUOTA = 1024 ** 3; // 1 GB
const USER_QUOTA = Number(process.env.USER_QUOTA_MB || 50) * 1024 * 1024;
const MAX_FILE = 512 * 1024; // 512 KB

const db = () => admin.firestore();
const metaRef = () => db().collection('meta').doc('usage');
const userRef = (uid) => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw new Error('Tài khoản không hợp lệ');
  return db().collection('users').doc(uid);
};
const safeName = (n) => {
  if (!/^[A-Za-z0-9_\-]{1,50}\.js$/.test(n)) throw new Error('Tên file phải có dạng ten.js');
  return n;
};
const safeSlot = (s) => {
  const id = String(s);
  if (!['1', '2', '3'].includes(id)) throw new Error('Slot bot chỉ hỗ trợ 1, 2 hoặc 3');
  return id;
};

module.exports = {
  async usage(uid) {
    const [uSnap, mSnap] = await Promise.all([userRef(uid).get(), metaRef().get()]);
    return {
      user: uSnap.exists ? Number(uSnap.data().size || 0) : 0,
      userQuota: USER_QUOTA,
      total: mSnap.exists ? Number(mSnap.data().total || 0) : 0,
      totalQuota: GLOBAL_QUOTA,
    };
  },

  async list(uid) {
    const snap = await userRef(uid).collection('scripts').select().get();
    return snap.docs.map((d) => d.id).sort();
  },

  async read(uid, name) {
    const doc = await userRef(uid).collection('scripts').doc(safeName(name)).get();
    if (!doc.exists) throw new Error('Không tìm thấy file');
    return String(doc.data().content ?? '');
  },

  async write(uid, name, content) {
    const fname = safeName(name);
    const size = Buffer.byteLength(content);
    if (size > MAX_FILE) throw new Error('File vượt quá giới hạn 512KB');

    const uRef = userRef(uid);
    const sRef = uRef.collection('scripts').doc(fname);
    const mRef = metaRef();

    await db().runTransaction(async (tx) => {
      const [sSnap, uSnap, mSnap] = await Promise.all([tx.get(sRef), tx.get(uRef), tx.get(mRef)]);
      const oldSize = sSnap.exists ? Number(sSnap.data().size || 0) : 0;
      const curUser = uSnap.exists ? Number(uSnap.data().size || 0) : 0;
      const curTotal = mSnap.exists ? Number(mSnap.data().total || 0) : 0;
      const delta = size - oldSize;

      if (curUser + delta > USER_QUOTA) throw new Error('Vượt dung lượng cá nhân');
      if (curTotal + delta > GLOBAL_QUOTA) throw new Error('Kho lưu trữ đã đầy');

      tx.set(sRef, { content, size, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      tx.set(uRef, { size: Math.max(0, curUser + delta) }, { merge: true });
      tx.set(mRef, { total: Math.max(0, curTotal + delta) }, { merge: true });
    });
  },

  async remove(uid, name) {
    const fname = safeName(name);
    const uRef = userRef(uid);
    const sRef = uRef.collection('scripts').doc(fname);
    const mRef = metaRef();

    await db().runTransaction(async (tx) => {
      const [sSnap, uSnap, mSnap] = await Promise.all([tx.get(sRef), tx.get(uRef), tx.get(mRef)]);
      if (!sSnap.exists) return;
      const oldSize = Number(sSnap.data().size || 0);
      const curUser = uSnap.exists ? Number(uSnap.data().size || 0) : 0;
      const curTotal = mSnap.exists ? Number(mSnap.data().total || 0) : 0;

      tx.delete(sRef);
      tx.set(uRef, { size: Math.max(0, curUser - oldSize) }, { merge: true });
      tx.set(mRef, { total: Math.max(0, curTotal - oldSize) }, { merge: true });
    });
  },

  async getBots(uid) {
    const snap = await userRef(uid).collection('bots').get();
    const out = {};
    snap.docs.forEach((d) => {
      const raw = d.data() || {};
      out[d.id] = {
        edition: raw.edition === 'bedrock' ? 'bedrock' : 'java',
        bedrockAuth: raw.bedrockAuth === 'xbox' ? 'xbox' : 'offline',
        host: String(raw.host || ''),
        port: Number(raw.port) || (raw.edition === 'bedrock' ? 19132 : 25565),
        username: String(raw.username || ('BotMC_' + d.id)),
        version: String(raw.version || ''),
        autoReconnect: !!raw.autoReconnect,
        hasLoginPassword: Boolean(raw.loginPassword),
      };
    });
    return out;
  },

  async getBotPassword(uid, slot) {
    const id = safeSlot(slot);
    const doc = await userRef(uid).collection('bots').doc(id).get();
    return doc.exists ? String(doc.data().loginPassword || '') : '';
  },

  async saveBot(uid, slot, cfg) {
    const id = safeSlot(slot);
    const edition = cfg.edition === 'bedrock' ? 'bedrock' : 'java';
    const defaultPort = edition === 'bedrock' ? 19132 : 25565;
    const data = {
      edition,
      bedrockAuth: cfg.bedrockAuth === 'xbox' ? 'xbox' : 'offline',
      host: String(cfg.host || '').trim().slice(0, 120),
      port: Number(cfg.port) || defaultPort,
      username: String(cfg.username || ('BotMC_' + id)).trim().slice(0, 16),
      version: String(cfg.version || '').trim().slice(0, 20),
      autoReconnect: !!cfg.autoReconnect,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    // Chỉ cập nhật mật khẩu khi người dùng nhập mới hoặc chủ động xóa
    if (typeof cfg.loginPassword === 'string') {
      if (cfg.loginPassword.length > 0 || cfg.clearPassword) {
        data.loginPassword = cfg.loginPassword.slice(0, 64);
      }
    }
    await userRef(uid).collection('bots').doc(id).set(data, { merge: true });
    return {
      edition: data.edition,
      bedrockAuth: data.bedrockAuth,
      host: data.host,
      port: data.port,
      username: data.username,
      version: data.version,
      autoReconnect: data.autoReconnect,
      hasLoginPassword: Boolean(data.loginPassword),
    };
  },

  async getWakeKey(uid) {
    const snap = await userRef(uid).get();
    return snap.exists ? (snap.data().wakeApiKey || null) : null;
  },

  async rotateWakeKey(uid) {
    const newKey = 'wk_' + crypto.randomBytes(24).toString('hex');
    const uRef = userRef(uid);
    const keysCol = db().collection('wakeKeys');

    await db().runTransaction(async (tx) => {
      const uSnap = await tx.get(uRef);
      const oldKey = uSnap.exists ? uSnap.data().wakeApiKey : null;
      if (oldKey) tx.delete(keysCol.doc(String(oldKey)));
      tx.set(uRef, { wakeApiKey: newKey, wakeKeyUpdatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      tx.set(keysCol.doc(newKey), { uid, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    });

    return newKey;
  },

  async verifyWakeKey(key) {
    const clean = String(key || '').trim();
    if (!/^wk_[a-f0-9]{48}$/.test(clean)) return null;
    const doc = await db().collection('wakeKeys').doc(clean).get();
    if (!doc.exists) return null;
    return String(doc.data().uid || '') || null;
  },
};
