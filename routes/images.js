/**
 * routes/images.js — อัปโหลด/ลบ/ดูรายการรูปของแอปโรงงาน (/api/images/*)
 * สร้างเป็น factory เพื่อใช้โฟลเดอร์จาก createApp (ไม่อ่าน env เอง)
 * แก้ไขล่าสุด: 05/12/2026 — ตรวจชนิดค่าที่รับ, ตรวจชนิดไฟล์จากเนื้อไฟล์, error ไม่หลุดออกนอก (ผลตรวจความปลอดภัย)
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const { upload, getDatetimeStamp, sanitizeName } = require('../middleware/upload');
const { processImage } = require('../utils/resize');

const MAX_FILES = parseInt(process.env.MAX_FILES_PER_REQUEST) || 20;

/** ค่าที่ต้องเป็นข้อความ (กัน location[x]=a ที่ทำให้กลายเป็น object แล้ว server ล่ม) */
const isStr = (v) => typeof v === 'string' && v.length > 0 && v.length <= 300;

/**
 * ดูชนิดไฟล์จาก byte แรกๆ (ไม่เชื่อ mimetype ที่ client ส่งมา)
 * @param {Buffer} buf
 * @returns {'pdf'|'image'|null}
 */
function sniffKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image'; // JPEG
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image'; // PNG
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image';
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'image'; // HEIC/HEIF/AVIF
  return null;
}

/**
 * สร้าง router ของ /api/images
 * @param {{ uploadBase: string }} opts
 */
function imagesRouter(opts) {
  const UPLOAD_BASE = opts.uploadBase;
  const router = express.Router();
  const uploader = upload.array('files', MAX_FILES);

  // Helper: "/images/hr" → { folderKey: "hr", folderPath: "/app/uploads/hr" }
  function resolveFolderPath(location) {
    const cleaned = String(location).replace(/^\/images\//, '').replace(/^\//, '');
    const safe = path.normalize(cleaned).replace(/^(\.\.(\/|\\|$))+/, '');
    return { folderKey: safe, folderPath: path.join(UPLOAD_BASE, safe) };
  }

  // Helper: list subfolders recursively
  function listDirs(baseDir, prefix = '') {
    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    const dirs = [];
    entries.forEach((e) => {
      if (e.isDirectory() && e.name !== 'tmp') {
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        dirs.push(`/images/${rel}`);
        dirs.push(...listDirs(path.join(baseDir, e.name), rel));
      }
    });
    return dirs;
  }

  // ── POST /api/images/upload ───────────────────────────────────────
  router.post('/upload', uploader, async (req, res) => {
    const location = req.body.location;
    if (!isStr(location)) return res.status(400).json({ success: false, message: 'location is required' });
    if (!req.files?.length) return res.status(400).json({ success: false, message: 'No files uploaded' });

    try {
      // ตรวจทุกไฟล์ก่อนเขียน (ไฟล์ไหนไม่ใช่รูป/PDF จริง = ไม่บันทึกเลยทั้งชุด)
      const kinds = req.files.map((f) => sniffKind(f.buffer));
      if (kinds.some((k) => !k)) return res.status(400).json({ success: false, message: 'File type not allowed' });

      const { folderKey, folderPath } = resolveFolderPath(location);
      fs.mkdirSync(folderPath, { recursive: true });
      const results = [];
      for (let i = 0; i < req.files.length; i++) {
        const file = req.files[i];
        const ext = path.extname(file.originalname).toLowerCase();
        const nameOnly = path.basename(file.originalname, ext);
        const isPdf = kinds[i] === 'pdf';
        const baseName = `${sanitizeName(nameOnly) || (isPdf ? 'doc' : 'image')}_${getDatetimeStamp()}`;

        // PDF → บันทึกตรง (ไม่แปลง webp) · รูป → resize + webp
        let filename;
        if (isPdf) {
          filename = `${baseName}.pdf`;
          fs.writeFileSync(path.join(folderPath, filename), file.buffer);
        } else {
          filename = await processImage(file.buffer, folderPath, baseName);
        }

        results.push({
          baseName,
          filename,
          url: `/images/${folderKey}/${encodeURIComponent(filename)}`,
          originalName: file.originalname,
          type: isPdf ? 'pdf' : 'image',
        });
      }
      return res.json({ success: true, count: results.length, files: results });
    } catch (e) {
      // รายละเอียด error (เช่น path บน disk) เก็บใน log เท่านั้น ไม่ส่งให้ client
      console.error('[upload error]', e.message);
      const bad = /unsupported image format|Input buffer|pixel limit|corrupt|ENOTDIR/i.test(String(e.message));
      return res.status(bad ? 400 : 500).json({ success: false, message: bad ? 'Invalid file or location' : 'Upload failed' });
    }
  });

  // ── ลบไฟล์ตาม baseName — ต้องตรงชื่อเป๊ะ (baseName + นามสกุล) ──────
  // แอปโรงงานส่ง baseName เป็น "คำนำหน้า" เช่น รหัสผู้ใช้ แล้วให้ลบ/หาทุกไฟล์ที่ขึ้นต้นด้วยคำนั้น (รูปเก่าทุกรุ่นของคนนั้น)
  // → ต้องคงพฤติกรรม "ขึ้นต้นด้วย" ไว้ (06/12/2026: เคยเปลี่ยนเป็นชื่อตรงตัวแล้วรูปเก่าไม่ถูกลบ)
  // กันพลาด: baseName ต้องยาวอย่างน้อย MIN_PREFIX ตัว และลบเฉพาะไฟล์รูป/PDF (กันส่ง "p" แล้วโฟลเดอร์หาย)
  const KNOWN_EXT = ['.webp', '.pdf', '.jpg', '.jpeg', '.png', '.gif', '.heic', '.heif'];
  const MIN_PREFIX = 3;

  /** ไฟล์นี้เป็นของ baseName ไหม (ขึ้นต้นด้วย baseName + เป็นไฟล์รูป/PDF) */
  const matchesBase = (name, baseName) => name.startsWith(baseName) && KNOWN_EXT.includes(path.extname(name).toLowerCase());

  /**
   * ลบไฟล์ที่ชื่อขึ้นต้นด้วย baseName ในโฟลเดอร์ location (พฤติกรรมเดิมที่แอปโรงงานใช้)
   * @returns {{ status: number, body: object }}
   */
  function removeByBaseName(location, baseName) {
    if (!isStr(location) || !isStr(baseName)) return { status: 400, body: { success: false, message: 'location and baseName are required' } };
    if (baseName !== path.basename(baseName) || baseName.length < MIN_PREFIX) {
      return { status: 400, body: { success: false, message: 'Invalid baseName' } };
    }
    const { folderPath } = resolveFolderPath(location);
    if (!fs.existsSync(folderPath)) return { status: 404, body: { success: false, message: 'Folder not found' } };
    const deleted = [];
    fs.readdirSync(folderPath, { withFileTypes: true })
      .filter((e) => e.isFile() && matchesBase(e.name, baseName))
      .forEach((e) => { fs.unlinkSync(path.join(folderPath, e.name)); deleted.push(e.name); });
    if (deleted.length === 0) return { status: 404, body: { success: false, message: 'File not found' } };
    return { status: 200, body: { success: true, deleted } };
  }

  // ── POST /api/images/remove — เหมือน DELETE /delete แต่ใช้ POST (บาง proxy strip body ออกจาก DELETE) ──
  router.post('/remove', (req, res) => {
    const r = removeByBaseName(req.body?.location, req.body?.baseName);
    return res.status(r.status).json(r.body);
  });

  // ── DELETE /api/images/delete — ลบไฟล์ที่ชื่อตรงกับ baseName ─────
  router.delete('/delete', (req, res) => {
    const r = removeByBaseName(req.body?.location, req.body?.baseName);
    return res.status(r.status).json(r.body);
  });

  // ── DELETE /api/images/delete-file ───────────────────────────────
  router.delete('/delete-file', (req, res) => {
    const { location, filename } = req.body ?? {};
    if (!isStr(location) || !isStr(filename)) {
      return res.status(400).json({ success: false, message: 'location and filename are required' });
    }

    const { folderPath } = resolveFolderPath(location);
    const filePath = path.join(folderPath, path.basename(filename));

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, message: 'File not found' });
    }

    fs.unlinkSync(filePath);
    return res.json({ success: true, deleted: path.basename(filename) });
  });

  // ── GET /api/images/list ─────────────────────────────────────────
  router.get('/list', (req, res) => {
    const { location, page = 1, limit = 50 } = req.query;
    if (!isStr(location)) {
      return res.status(400).json({ success: false, message: 'location is required' });
    }

    const { folderKey, folderPath } = resolveFolderPath(location);
    if (!fs.existsSync(folderPath)) {
      return res.json({ success: true, total: 0, page: 1, limit: parseInt(limit), files: [] });
    }

    const allFiles = fs.readdirSync(folderPath)
      .filter(f => f.endsWith('.webp') || f.endsWith('.pdf'))
      .sort()
      .reverse();

    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit) || 50));
    const paged = allFiles.slice((pageNum - 1) * limitNum, pageNum * limitNum);

    const files = paged.map(filename => ({
      filename,
      url: `/images/${folderKey}/${encodeURIComponent(filename)}`,
      baseName: filename.replace(/\.(webp|pdf)$/, ''),
      type: filename.endsWith('.pdf') ? 'pdf' : 'image',
    }));

    return res.json({ success: true, total: allFiles.length, page: pageNum, limit: limitNum, files });
  });

  // ── GET /api/images/folders ───────────────────────────────────────
  router.get('/folders', (req, res) => {
    if (!fs.existsSync(UPLOAD_BASE)) return res.json({ success: true, folders: [] });
    return res.json({ success: true, folders: listDirs(UPLOAD_BASE) });
  });

  // ── GET /api/images/info ─────────────────────────────────────────
  router.get('/info', (req, res) => {
    const { location, baseName } = req.query;
    if (!isStr(location) || !isStr(baseName)) {
      return res.status(400).json({ success: false, message: 'location and baseName are required' });
    }

    const { folderKey, folderPath } = resolveFolderPath(location);
    const match = fs.existsSync(folderPath)
      ? fs.readdirSync(folderPath).find((f) => matchesBase(f, baseName))
      : null;

    if (!match) {
      return res.status(404).json({ success: false, message: 'Image not found' });
    }

    return res.json({
      success: true,
      baseName,
      filename: match,
      url: `/images/${folderKey}/${encodeURIComponent(match)}`,
    });
  });

  return router;
}

module.exports = { imagesRouter, sniffKind };
