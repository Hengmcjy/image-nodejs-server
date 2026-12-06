// ตรวจสิทธิ์การเรียก API ของ image server
// 1) /api/images/* (แอปโรงงานเรียกจาก browser) → ต้องมี token ของผู้ใช้ที่ login (Bearer JWT ที่ GarmentFactory ออกด้วย JWT_KEY_ACC)
//    หรือ x-api-key (สำหรับเครื่องมือ server-to-server) · ยังไม่ตั้งทั้งสองค่า = โหมดเดิม (เปิด) + เตือนตอนเริ่ม
// 2) /api/vault/* (ที่เก็บไฟล์ส่วนตัวของแอปอื่น เช่น FVault) → ต้องมี x-service-key ของแอปนั้น (เรียกจาก server เท่านั้น)
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

/**
 * เทียบข้อความแบบใช้เวลาคงที่ (กันเดา key จากเวลาตอบ)
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * อ่าน SERVICE_KEYS รูปแบบ "fvault:<key>,shop:<key>" เป็น Map key → ชื่อแอป
 * key สั้นกว่า 32 ตัว หรือชื่อแอปผิดรูปแบบ → error (ไม่ยอมเริ่ม server ด้วยค่าที่ไม่ปลอดภัย)
 * @param {string|undefined} raw
 * @returns {{ app: string, key: string }[]}
 */
function parseServiceKeys(raw) {
  const list = [];
  for (const part of String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(':');
    const app = part.slice(0, i).trim();
    const key = part.slice(i + 1).trim();
    if (i < 1 || !/^[a-z][a-z0-9_-]{1,31}$/.test(app)) throw new Error(`SERVICE_KEYS: ชื่อแอปไม่ถูกต้อง "${app}"`);
    if (key.length < 32) throw new Error(`SERVICE_KEYS: key ของ ${app} ต้องยาวอย่างน้อย 32 ตัวอักษร`);
    if (list.some((k) => k.key === key || k.app === app)) throw new Error(`SERVICE_KEYS: ${app} ซ้ำ หรือใช้ key ซ้ำกับแอปอื่น`);
    list.push({ app, key });
  }
  return list;
}

/**
 * middleware ของ /api/images/* — ผ่านเมื่อ token ผู้ใช้ถูกต้อง หรือ x-api-key ถูกต้อง
 * @param {{ jwtSecret?: string, apiKey?: string, allowOpen?: boolean }} opts — allowOpen=false: ไม่ได้ตั้ง key ก็ไม่ให้ผ่าน
 */
function requireUser(opts) {
  const { jwtSecret, apiKey, allowOpen = true } = opts;
  return (req, res, next) => {
    // โหมดเปิด (ไม่ได้ตั้ง key) ใช้ได้เฉพาะเมื่อ server.js อนุญาตชัดๆ (ALLOW_OPEN_UPLOADS=1) · allowOpen=false = ปิดเสมอ
    if (!jwtSecret && !apiKey) return allowOpen ? next() : res.status(401).json({ success: false, message: 'Unauthorized' });
    if (apiKey && req.headers['x-api-key'] && safeEqual(req.headers['x-api-key'], apiKey)) return next();
    // แอปโรงงานส่ง header แบบ "Bearer <token> <userIDEncrypt> <uuid5Encrypt>" (ดู check-authA.js ของ GarmentFactory)
    // → ใช้เฉพาะคำที่ 2 เป็น JWT · ส่วนท้ายไม่เกี่ยวกับ image server
    const m = /^Bearer\s+(\S+)/i.exec(req.headers.authorization ?? '');
    if (jwtSecret && m) {
      try {
        req.user = jwt.verify(m[1], jwtSecret, { algorithms: ['HS256', 'HS384', 'HS512'] });
        return next();
      } catch (_) {
        /* token ผิด/หมดอายุ */
      }
    }
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  };
}

/**
 * middleware ของ /api/vault/* — ต้องมี x-service-key ที่ตรงกับแอปใดแอปหนึ่ง → req.serviceApp = ชื่อแอป
 * @param {{ app: string, key: string }[]} keys
 */
function requireService(keys) {
  return (req, res, next) => {
    const given = req.headers['x-service-key'];
    const hit = given ? keys.find((k) => safeEqual(given, k.key)) : undefined;
    if (!hit) return res.status(401).json({ success: false, message: 'Unauthorized' });
    req.serviceApp = hit.app;
    next();
  };
}

module.exports = { requireUser, requireService, parseServiceKeys, safeEqual };
