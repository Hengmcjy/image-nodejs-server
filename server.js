/**
 * server.js — จุดเริ่มของ image server (pm2 / docker รันไฟล์นี้เหมือนเดิม)
 * อ่าน .env → สร้าง app จาก app.js → เปิด port
 * แก้ไขล่าสุด: 05/12/2026
 */
// อ่าน .env จากโฟลเดอร์ของโปรแกรมเสมอ (pm2 start จากโฟลเดอร์อื่นก็ไม่หลุด)
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const { createApp, optionsFromEnv, authMode } = require('./app');

const opts = optionsFromEnv(process.env);

// sharp 0.35 ต้องใช้ Node 20.9 ขึ้นไป (VPS ใช้ Node 24 ตั้งแต่ 06/12/2026 — pm2 --interpreter ของ nvm)
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 9)) {
  console.error(`[fatal] Node ${process.versions.node} เก่าเกินไป — sharp ต้องการ Node >= 20.9 (ดู SETUP.md: pm2 --interpreter)`);
  process.exit(1);
}

// error ที่หลุดจาก async handler ต้องไม่ทำให้ทั้ง server ล่ม — log ไว้แทน
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.message ? e.message : e));

let app;
try {
  app = createApp(opts);
} catch (e) {
  console.error(`[fatal] ${e.message}`);
  process.exit(1);
}

// HOST: บน VPS (pm2) ตั้ง 127.0.0.1 ให้เข้าได้ผ่าน nginx เท่านั้น · Docker ใช้ 0.0.0.0
app.listen(opts.port, process.env.HOST || '0.0.0.0', () => {
  const mode = authMode(opts);
  console.log(`Image server running on port ${opts.port}`);
  console.log(`Uploads path : ${opts.uploadBase}`);
  console.log(`Auth (/api/images): ${mode}`);
  console.log(`Vault (/api/vault): ${opts.serviceKeys.length ? `enabled (${opts.serviceKeys.map((k) => k.app).join(', ')})` : 'disabled'}`);
  if (mode === 'open') {
    console.warn('[warn] โหมดเปิด (ALLOW_OPEN_UPLOADS=1) — ใครก็อัปโหลด/ลบรูปได้ ควรตั้ง JWT_KEY_ACC ใน .env');
  }
});
