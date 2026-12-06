// ที่เก็บไฟล์ส่วนตัวของแอปอื่น (เช่น FVault) — /api/vault/*
// - เรียกได้จาก server ของแอปเท่านั้น ด้วย x-service-key (ไม่มีลิงก์สาธารณะ · ไม่อยู่ใต้ /images)
// - แต่ละแอปมีโฟลเดอร์ของตัวเอง <PRIVATE_BASE>/<app>/ · แอปหนึ่งอ่าน/ลบของอีกแอปไม่ได้
// - image server เก็บ "ก้อนข้อมูล" ตามที่ได้รับ ไม่แปลง/ไม่ย่อ (แอปเข้ารหัสไฟล์มาก่อนแล้ว)
// - จำกัดขนาดต่อไฟล์ + พื้นที่รวมต่อแอป กันแอปหนึ่งใช้ disk จนแอปโรงงานล่ม
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** id ของไฟล์: 1–4 ส่วน คั่นด้วย / แต่ละส่วนเป็น a-z A-Z 0-9 _ - (กัน ../ และชื่อแปลก) */
const ID_RE = /^[A-Za-z0-9_-]{1,64}(\/[A-Za-z0-9_-]{1,64}){0,3}$/;
/** จำผลรวมพื้นที่ต่อแอปกี่ ms ก่อนนับใหม่จาก disk */
const USAGE_TTL_MS = 60_000;

/**
 * สร้าง router ของ /api/vault
 * @param {{ base: string, maxObjectBytes: number, quotaBytes: number }} opts
 */
function vaultRouter(opts) {
  const { base, maxObjectBytes, quotaBytes } = opts;
  const router = express.Router();
  /** @type {Map<string, { bytes: number, objects: number, at: number }>} */
  const usageCache = new Map();

  /** โฟลเดอร์ของแอป */
  const appDir = (app) => path.join(base, app);

  /**
   * path ของไฟล์จาก id (ตรวจรูปแบบแล้ว + ยืนยันว่าอยู่ในโฟลเดอร์ของแอปจริง)
   * @returns {string|null} null = id ไม่ถูกต้อง
   */
  function objectPath(app, id) {
    if (!ID_RE.test(id)) return null;
    const p = path.join(appDir(app), ...id.split('/'));
    return p.startsWith(appDir(app) + path.sep) ? p : null;
  }

  /** รวมขนาดไฟล์ทั้งหมดของแอป (ไม่นับไฟล์ชั่วคราว) */
  function scan(dir) {
    let bytes = 0;
    let objects = 0;
    if (!fs.existsSync(dir)) return { bytes, objects };
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        const s = scan(p);
        bytes += s.bytes;
        objects += s.objects;
      } else if (e.isFile() && !e.name.startsWith('.tmp-')) {
        bytes += fs.statSync(p).size;
        objects++;
      }
    }
    return { bytes, objects };
  }

  /** พื้นที่ที่แอปใช้ (cache 1 นาที · อัปเดตทันทีเมื่อเขียน/ลบผ่าน router นี้) */
  function usage(app) {
    const c = usageCache.get(app);
    if (c && Date.now() - c.at < USAGE_TTL_MS) return c;
    const s = { ...scan(appDir(app)), at: Date.now() };
    usageCache.set(app, s);
    return s;
  }

  /** ปรับตัวเลขใน cache หลังเขียน/ลบ */
  function adjust(app, dBytes, dObjects) {
    // ปรับเฉพาะ cache ที่ยังไม่หมดอายุ — ถ้าหมดอายุแล้ว usage() จะนับจาก disk ใหม่ ซึ่งรวมการเขียน/ลบครั้งนี้แล้ว
    // (เดิมนับซ้ำ ทำให้โควตาเพี้ยน — ผลตรวจความปลอดภัย 05/12/2026)
    const c = usageCache.get(app);
    if (!c || Date.now() - c.at >= USAGE_TTL_MS) {
      usageCache.delete(app);
      return;
    }
    usageCache.set(app, { bytes: Math.max(0, c.bytes + dBytes), objects: Math.max(0, c.objects + dObjects), at: c.at });
  }

  // ── PUT /api/vault/objects/<id> — เก็บ/แทนที่ไฟล์ (body = ข้อมูลดิบ) ──
  router.put(/^\/objects\/(.+)$/, express.raw({ type: () => true, limit: maxObjectBytes }), (req, res) => {
    const app = req.serviceApp;
    const file = objectPath(app, req.params[0]);
    if (!file) return res.status(400).json({ success: false, message: 'Invalid object id' });
    if (fs.existsSync(file) && !fs.statSync(file).isFile()) return res.status(409).json({ success: false, message: 'Id is a folder' });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!body.length) return res.status(400).json({ success: false, message: 'Empty body' });
    const old = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (quotaBytes > 0 && usage(app).bytes - old + body.length > quotaBytes) {
      return res.status(507).json({ success: false, message: 'Quota exceeded' });
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    } catch (e) {
      if (e.code === 'ENOTDIR' || e.code === 'EEXIST') return res.status(409).json({ success: false, message: 'Id conflicts with an existing object' });
      throw e;
    }
    // เขียนไฟล์ชั่วคราวก่อนแล้วค่อยเปลี่ยนชื่อ — ไม่มีวันได้ไฟล์ครึ่งๆ กลางๆ
    const tmp = path.join(path.dirname(file), `.tmp-${crypto.randomBytes(8).toString('hex')}`);
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
    adjust(app, body.length - old, old ? 0 : 1);
    return res.status(201).json({ success: true, id: req.params[0], bytes: body.length });
  });

  // ── GET /api/vault/objects/<id> — อ่านไฟล์ ──
  router.get(/^\/objects\/(.+)$/, (req, res) => {
    const file = objectPath(req.serviceApp, req.params[0]);
    if (!file) return res.status(400).json({ success: false, message: 'Invalid object id' });
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return res.status(404).json({ success: false, message: 'Not found' });
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'no-store' });
    // ไฟล์ถูกลบระหว่างทาง → ปิด response (ไม่ให้ error ทำ server ล่ม)
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });

  // ── DELETE /api/vault/objects/<id> — ลบไฟล์ ──
  router.delete(/^\/objects\/(.+)$/, (req, res) => {
    const app = req.serviceApp;
    const file = objectPath(app, req.params[0]);
    if (!file) return res.status(400).json({ success: false, message: 'Invalid object id' });
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return res.status(404).json({ success: false, message: 'Not found' });
    const size = fs.statSync(file).size;
    fs.unlinkSync(file);
    adjust(app, -size, -1);
    return res.status(204).end();
  });

  // ── GET /api/vault/usage — พื้นที่ที่แอปนี้ใช้ ──
  router.get('/usage', (req, res) => {
    const u = usage(req.serviceApp);
    res.json({ success: true, app: req.serviceApp, bytes: u.bytes, objects: u.objects, quotaBytes, maxObjectBytes });
  });

  // ไฟล์ใหญ่เกิน limit ของ express.raw → 413
  router.use((err, req, res, next) => {
    if (err?.type === 'entity.too.large') return res.status(413).json({ success: false, message: 'File too large' });
    next(err);
  });

  return router;
}

module.exports = { vaultRouter, ID_RE };
