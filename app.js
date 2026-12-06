/**
 * app.js — สร้าง Express app ของ image server (แยกจาก server.js เพื่อให้ทดสอบได้โดยไม่ต้องเปิด port)
 *
 * เส้นทาง:
 *  - /api/vault/*   ที่เก็บไฟล์ส่วนตัวของแอปอื่น (เช่น FVault) — ต้องมี x-service-key, ไม่มีลิงก์สาธารณะ
 *  - /api/images/*  อัปโหลด/ลบ/ดูรายการรูปของแอปโรงงาน — ต้องมี Bearer JWT (JWT_KEY_ACC) หรือ x-api-key
 *  - /images/*      ไฟล์รูปสาธารณะ (เปิดไว้เหมือนเดิม เพราะ <img src> ส่ง token ไม่ได้)
 *  - /health        สถานะเครื่อง
 *
 * แก้ไขล่าสุด: 05/12/2026
 */
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { requireUser, requireService } = require('./middleware/auth');
const { vaultRouter } = require('./routes/vault');
const { imagesRouter } = require('./routes/images');

/**
 * ตรวจว่าโฟลเดอร์สองที่ซ้อนกันหรือไม่ (ถ้าซ้อน ไฟล์ส่วนตัวจะหลุดออกทาง /images ได้)
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function pathsOverlap(a, b) {
  const ra = path.resolve(a) + path.sep;
  const rb = path.resolve(b) + path.sep;
  return ra.startsWith(rb) || rb.startsWith(ra);
}

/**
 * อ่านค่าตั้งจาก environment → options ของ createApp
 * @param {NodeJS.ProcessEnv} env
 */
function optionsFromEnv(env) {
  const { parseServiceKeys } = require('./middleware/auth');
  return {
    port: Number(env.PORT) || 3967,
    uploadBase: env.UPLOAD_BASE_PATH || '/app/uploads',
    privateBase: env.PRIVATE_BASE_PATH || '/app/private',
    allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean),
    apiKey: env.API_KEY || '',
    jwtSecret: env.JWT_KEY_ACC || '',
    serviceKeys: parseServiceKeys(env.SERVICE_KEYS || ''),
    maxObjectBytes: (Number(env.VAULT_MAX_OBJECT_MB) || 25) * 1024 * 1024,
    quotaBytes: (Number(env.VAULT_QUOTA_MB) || 5120) * 1024 * 1024,
    logRequests: env.NODE_ENV !== 'test',
    /** ยอมให้ /api/images เปิดโดยไม่ต้องล็อกอิน (ไม่ได้ตั้ง JWT_KEY_ACC / API_KEY) — ต้องตั้ง ALLOW_OPEN_UPLOADS=1 ชัดๆ เท่านั้น */
    allowOpen: env.ALLOW_OPEN_UPLOADS === '1',
  };
}

/**
 * สร้าง Express app
 * @param {ReturnType<typeof optionsFromEnv>} opts
 * @returns {import('express').Express}
 */
function createApp(opts) {
  if (pathsOverlap(opts.uploadBase, opts.privateBase)) {
    throw new Error('PRIVATE_BASE_PATH ต้องไม่อยู่ใน/ซ้อนกับ UPLOAD_BASE_PATH (ไฟล์ส่วนตัวจะถูกเปิดสาธารณะ)');
  }
  // ไม่ได้ตั้ง key = ใครก็อัปโหลด/ลบได้ → ไม่ยอมเริ่ม เว้นแต่ตั้งใจเปิด (กัน .env โหลดไม่ขึ้นแล้วเปิดโล่งโดยไม่รู้ตัว)
  if (authMode(opts) === 'open' && !opts.allowOpen) {
    throw new Error('ยังไม่ได้ตั้ง JWT_KEY_ACC หรือ API_KEY — ถ้าตั้งใจเปิดให้อัปโหลดโดยไม่ล็อกอิน ให้ตั้ง ALLOW_OPEN_UPLOADS=1');
  }
  fs.mkdirSync(opts.uploadBase, { recursive: true });

  const app = express();
  app.disable('x-powered-by');

  // ── CORS — สำหรับ browser (แอปโรงงาน) · /api/vault เรียกจาก server เท่านั้น ไม่ต้องใช้ CORS ──
  app.use(cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true); // mobile, postman, server-to-server
      // origin ที่ไม่อนุญาต: ไม่ใส่ header CORS (browser บล็อกเอง) — ไม่โยน error (เดิมตอบ 500 + log รก)
      callback(null, opts.allowedOrigins.length === 0 || opts.allowedOrigins.includes(origin));
    },
    methods: ['GET', 'POST', 'DELETE'],
    allowedHeaders: ['Content-Type', 'x-api-key', 'Authorization'],
  }));

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  if (opts.logRequests) app.use(morgan('tiny'));

  // ── /api/vault — วางก่อน express.json เพื่อให้รับไฟล์เป็น raw ได้ทุกชนิด ──
  if (opts.serviceKeys.length > 0) {
    fs.mkdirSync(opts.privateBase, { recursive: true });
    app.use('/api/vault', requireService(opts.serviceKeys), vaultRouter({
      base: opts.privateBase,
      maxObjectBytes: opts.maxObjectBytes,
      quotaBytes: opts.quotaBytes,
    }));
  } else {
    // ยังไม่ตั้ง SERVICE_KEYS = ปิด vault ทั้งหมด
    app.use('/api/vault', (req, res) => res.status(404).json({ success: false, message: 'Not found' }));
  }

  app.use(express.json());

  // ── /images — ไฟล์รูปสาธารณะ ──
  app.use('/images', express.static(opts.uploadBase, { maxAge: '7d', immutable: true, etag: true }));

  // ── /api/images — ต้องล็อกอิน ──
  app.use('/api/images', requireUser({ jwtSecret: opts.jwtSecret, apiKey: opts.apiKey }), imagesRouter({ uploadBase: opts.uploadBase }));

  // ── /health ──
  // ── /health — สาธารณะ: ตอบแค่ว่ายังทำงาน (ไม่บอกโหมด auth / disk / memory — ผลตรวจความปลอดภัย 05/12/2026) ──
  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // ── /api/status — รายละเอียดเครื่อง (ต้องล็อกอิน) ──
  app.get('/api/status', requireUser({ jwtSecret: opts.jwtSecret, apiKey: opts.apiKey, allowOpen: false }), (req, res) => {
    const upSec = process.uptime();
    let disk = {};
    try {
      const out = execFileSync('df', ['-h', opts.uploadBase], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n').pop();
      const parts = out.split(/\s+/);
      disk = { size: parts[1], used: parts[2], avail: parts[3], usePercent: parts[4] };
    } catch (_) { /* ไม่มี df (เช่น Windows) */ }
    res.json({
      status: 'ok',
      uptime: `${Math.floor(upSec / 60)}m ${Math.floor(upSec % 60)}s`,
      memoryRSS: `${(process.memoryUsage().rss / 1024 / 1024).toFixed(1)} MB`,
      auth: authMode(opts),
      vault: opts.serviceKeys.length > 0 ? 'enabled' : 'disabled',
      disk,
    });
  });

  app.use((req, res) => res.status(404).json({ success: false, message: 'Not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    // MulterError: ไฟล์ใหญ่เกิน → 413, อื่นๆ (จำนวนไฟล์เกิน ฯลฯ) → 400
    const multerStatus = err.name === 'MulterError' ? (err.code === 'LIMIT_FILE_SIZE' ? 413 : 400) : 0;
    const status = multerStatus || err.status || err.statusCode || 500;
    if (status >= 500) console.error('[error]', err.message);
    res.status(status).json({ success: false, message: status >= 500 ? 'Server error' : err.message });
  });

  return app;
}

/**
 * โหมดการตรวจสิทธิ์ของ /api/images (แสดงใน /health และตอนเริ่ม)
 * @returns {'jwt+apikey'|'jwt'|'apikey'|'open'}
 */
function authMode(opts) {
  if (opts.jwtSecret && opts.apiKey) return 'jwt+apikey';
  if (opts.jwtSecret) return 'jwt';
  if (opts.apiKey) return 'apikey';
  return 'open';
}

module.exports = { createApp, optionsFromEnv, pathsOverlap, authMode };
