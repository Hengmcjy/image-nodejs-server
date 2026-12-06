/**
 * ทดสอบ image server — สิทธิ์ /api/images, การลบแบบชื่อตรงเป๊ะ, vault (/api/vault)
 * รัน: npm test   (node:test ไม่ต้องลง library เพิ่ม)
 * แก้ไขล่าสุด: 05/12/2026
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'imgsrv-test-'));
const UPLOAD = path.join(TMP, 'uploads');
const PRIVATE = path.join(TMP, 'private');
// routes/images.js อ่าน UPLOAD_BASE_PATH ตอน require → ต้องตั้งก่อน
process.env.UPLOAD_BASE_PATH = UPLOAD;

const { createApp, pathsOverlap } = require('../app');
const { parseServiceKeys } = require('../middleware/auth');

const JWT_SECRET = 'test-jwt-secret-for-factory-app-0001';
const API_KEY = 'test-api-key-0123456789abcdef0123456789';
const FV_KEY = 'fvault-service-key-0123456789abcdef0123';
const SHOP_KEY = 'shop-service-key-0123456789abcdef012345';

/** เปิด app บน port สุ่ม แล้วคืน base URL + ฟังก์ชันปิด */
async function start(overrides = {}) {
  const app = createApp({
    port: 0,
    uploadBase: UPLOAD,
    privateBase: PRIVATE,
    allowedOrigins: [],
    apiKey: API_KEY,
    jwtSecret: JWT_SECRET,
    serviceKeys: parseServiceKeys(`fvault:${FV_KEY},shop:${SHOP_KEY}`),
    maxObjectBytes: 1024,
    quotaBytes: 4096,
    logRequests: false,
    ...overrides,
  });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

let srv;
const userToken = jwt.sign({ id: 'u1' }, JWT_SECRET, { expiresIn: '1h' });
const bearer = { Authorization: `Bearer ${userToken}` };

before(async () => { srv = await start(); });
after(async () => { await srv.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

/** สร้างไฟล์ปลอมในโฟลเดอร์ uploads */
function seed(folder, names) {
  const dir = path.join(UPLOAD, folder);
  fs.mkdirSync(dir, { recursive: true });
  for (const n of names) fs.writeFileSync(path.join(dir, n), 'x');
  return dir;
}

// ── สิทธิ์ /api/images ──────────────────────────────────────────
test('/api/images: ไม่มี token → 401', async () => {
  const r = await fetch(`${srv.url}/api/images/folders`);
  assert.equal(r.status, 401);
});

test('/api/images: token ผิด/หมดอายุ → 401', async () => {
  const bad = jwt.sign({ id: 'u1' }, 'other-secret');
  const expired = jwt.sign({ id: 'u1', exp: Math.floor(Date.now() / 1000) - 10 }, JWT_SECRET);
  for (const t of [bad, expired, 'garbage']) {
    const r = await fetch(`${srv.url}/api/images/folders`, { headers: { Authorization: `Bearer ${t}` } });
    assert.equal(r.status, 401);
  }
});

test('/api/images: header แบบแอปโรงงาน "Bearer <token> <userID> <uuid>" → ผ่าน', async () => {
  const r = await fetch(`${srv.url}/api/images/folders`, { headers: { Authorization: `Bearer ${userToken} enc-user-id enc-uuid5` } });
  assert.notEqual(r.status, 401);
});

test('/api/images: Bearer ถูกต้อง หรือ x-api-key ถูกต้อง → ผ่าน', async () => {
  assert.equal((await fetch(`${srv.url}/api/images/folders`, { headers: bearer })).status, 200);
  assert.equal((await fetch(`${srv.url}/api/images/folders`, { headers: { 'x-api-key': API_KEY } })).status, 200);
  assert.equal((await fetch(`${srv.url}/api/images/folders`, { headers: { 'x-api-key': 'wrong' } })).status, 401);
});

test('/api/images: ไม่ตั้ง JWT/API key → ไม่ยอมเริ่ม เว้นแต่ ALLOW_OPEN_UPLOADS=1', async () => {
  assert.throws(() => createApp({ uploadBase: UPLOAD, privateBase: PRIVATE, apiKey: '', jwtSecret: '', serviceKeys: [], allowedOrigins: [] }), /ALLOW_OPEN_UPLOADS/);
  const s = await start({ apiKey: '', jwtSecret: '', allowOpen: true });
  try {
    assert.equal((await fetch(`${s.url}/api/images/folders`)).status, 200);
  } finally { await s.close(); }
});

// ── ลบแบบ "ขึ้นต้นด้วย" (พฤติกรรมที่แอปโรงงานใช้ลบรูปเก่าทุกรุ่นของคนนั้น) ──
test('remove: ลบทุกไฟล์ที่ขึ้นต้นด้วย baseName (รูปเก่าทุกรุ่น) แต่ไม่แตะไฟล์ที่ไม่ใช่รูป/PDF', async () => {
  const dir = seed('hr', ['12117_202607141034.webp', '12117_202609240823.webp', '19324_202609240823.webp', '12117.txt']);
  const r = await fetch(`${srv.url}/api/images/remove`, {
    method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ location: '/images/hr', baseName: '12117' }),
  });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).deleted.sort(), ['12117_202607141034.webp', '12117_202609240823.webp']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['12117.txt', '19324_202609240823.webp']);
});

test('remove: baseName สั้นเกิน (< 3 ตัว) → 400 ไม่ลบอะไร (กันโฟลเดอร์หายทั้งโฟลเดอร์)', async () => {
  const dir = seed('hr4', ['p.webp', 'photo1.webp']);
  const r = await fetch(`${srv.url}/api/images/remove`, {
    method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ location: 'hr4', baseName: 'p' }),
  });
  assert.equal(r.status, 400);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['p.webp', 'photo1.webp']);
});

test('remove: ไม่มีไฟล์ที่ขึ้นต้นด้วย baseName → 404 (เหมือนเดิม) และไม่ลบอะไร', async () => {
  const dir = seed('hr2', ['photo1.webp']);
  const r = await fetch(`${srv.url}/api/images/delete`, {
    method: 'DELETE', headers: { ...bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ location: 'hr2', baseName: 'abc' }),
  });
  assert.equal(r.status, 404);
  assert.deepEqual(fs.readdirSync(dir), ['photo1.webp']);
});

test('remove: baseName ที่มี path (../) → 400', async () => {
  seed('hr3', ['a.webp']);
  const r = await fetch(`${srv.url}/api/images/remove`, {
    method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ location: 'hr3', baseName: '../hr3/a' }),
  });
  assert.equal(r.status, 400);
});

test('/images (สาธารณะ) ยังเปิดดูรูปได้โดยไม่ต้องมี token', async () => {
  seed('pub', ['img1.webp']);
  assert.equal((await fetch(`${srv.url}/images/pub/img1.webp`)).status, 200);
});

// ── vault ───────────────────────────────────────────────────────
const fv = { 'x-service-key': FV_KEY };
const shop = { 'x-service-key': SHOP_KEY };

test('vault: ไม่มี/ผิด service key → 401 · user JWT ใช้กับ vault ไม่ได้', async () => {
  assert.equal((await fetch(`${srv.url}/api/vault/usage`)).status, 401);
  assert.equal((await fetch(`${srv.url}/api/vault/usage`, { headers: { 'x-service-key': 'nope' } })).status, 401);
  assert.equal((await fetch(`${srv.url}/api/vault/usage`, { headers: bearer })).status, 401);
});

test('vault: เก็บ → อ่าน → ลบ ได้ข้อมูลเดิมทุก byte', async () => {
  const data = Buffer.from([0, 1, 2, 250, 255, 10, 13]);
  let r = await fetch(`${srv.url}/api/vault/objects/fam1/doc1`, { method: 'PUT', headers: { ...fv, 'Content-Type': 'application/json' }, body: data });
  assert.equal(r.status, 201);
  r = await fetch(`${srv.url}/api/vault/objects/fam1/doc1`, { headers: fv });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), data);
  assert.equal((await fetch(`${srv.url}/api/vault/objects/fam1/doc1`, { method: 'DELETE', headers: fv })).status, 204);
  assert.equal((await fetch(`${srv.url}/api/vault/objects/fam1/doc1`, { headers: fv })).status, 404);
});

test('vault: แอปหนึ่งมองไม่เห็นไฟล์ของอีกแอป', async () => {
  await fetch(`${srv.url}/api/vault/objects/secret1`, { method: 'PUT', headers: fv, body: 'fvault-only' });
  assert.equal((await fetch(`${srv.url}/api/vault/objects/secret1`, { headers: shop })).status, 404);
  assert.equal((await fetch(`${srv.url}/api/vault/objects/secret1`, { method: 'DELETE', headers: shop })).status, 404);
  assert.equal((await fetch(`${srv.url}/api/vault/objects/secret1`, { headers: fv })).status, 200);
});

test('vault: id ไม่ถูกต้อง → 400', async () => {
  for (const id of ['..%2F..%2Fetc', 'a%2F..%2Fb', 'ab.cd', 'a/b/c/d/e', '%00x']) {
    const r = await fetch(`${srv.url}/api/vault/objects/${id}`, { method: 'PUT', headers: fv, body: 'x' });
    assert.ok([400, 404].includes(r.status), `${id} → ${r.status}`);
  }
  // fetch ตัด ../ ออกเองก่อนส่ง → ทดสอบด้วย http.request ที่ส่ง path ตามตัวอักษร
  for (const raw of ['/api/vault/objects/a/../../shop/q0', '/api/vault/objects/../../uploads/x']) {
    const status = await new Promise((resolve, reject) => {
      const u = new URL(srv.url);
      const req = require('http').request({ host: u.hostname, port: u.port, path: raw, method: 'GET', headers: fv }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });
    assert.ok([400, 404].includes(status), `${raw} → ${status}`);
  }
  assert.ok(!fs.existsSync(path.join(PRIVATE, 'etc')));
});

test('vault: body ว่าง → 400, ไฟล์ใหญ่เกิน → 413, เกินโควตา → 507', async () => {
  assert.equal((await fetch(`${srv.url}/api/vault/objects/empty`, { method: 'PUT', headers: shop, body: '' })).status, 400);
  assert.equal((await fetch(`${srv.url}/api/vault/objects/big`, { method: 'PUT', headers: shop, body: Buffer.alloc(2000) })).status, 413);
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${srv.url}/api/vault/objects/q${i}`, { method: 'PUT', headers: shop, body: Buffer.alloc(1000) });
    assert.equal(r.status, 201);
  }
  assert.equal((await fetch(`${srv.url}/api/vault/objects/q4`, { method: 'PUT', headers: shop, body: Buffer.alloc(1000) })).status, 507);
  // แทนที่ไฟล์เดิมขนาดเท่าเดิม ไม่นับซ้ำ → ผ่าน
  assert.equal((await fetch(`${srv.url}/api/vault/objects/q0`, { method: 'PUT', headers: shop, body: Buffer.alloc(1000) })).status, 201);
  const u = await (await fetch(`${srv.url}/api/vault/usage`, { headers: shop })).json();
  assert.equal(u.bytes, 4000);
  assert.equal(u.objects, 4);
});

test('vault: id ชนกับโฟลเดอร์/ไฟล์ที่มีอยู่ → 409 (ไม่ใช่ 500)', async () => {
  await fetch(`${srv.url}/api/vault/objects/c1/child`, { method: 'PUT', headers: fv, body: 'x' });
  assert.equal((await fetch(`${srv.url}/api/vault/objects/c1`, { method: 'PUT', headers: fv, body: 'x' })).status, 409);
  assert.equal((await fetch(`${srv.url}/api/vault/objects/c1/child/sub`, { method: 'PUT', headers: fv, body: 'x' })).status, 409);
});

test('vault: ไฟล์ส่วนตัวไม่หลุดออกทาง /images', async () => {
  await fetch(`${srv.url}/api/vault/objects/p1`, { method: 'PUT', headers: fv, body: 'private' });
  assert.equal((await fetch(`${srv.url}/images/fvault/p1`)).status, 404);
  assert.equal((await fetch(`${srv.url}/images/../private/fvault/p1`)).status, 404);
});

test('vault: ไม่ตั้ง SERVICE_KEYS → vault ปิด (404)', async () => {
  const s = await start({ serviceKeys: [] });
  try {
    assert.equal((await fetch(`${s.url}/api/vault/usage`, { headers: fv })).status, 404);
  } finally { await s.close(); }
});

test('ตั้ง PRIVATE_BASE_PATH ซ้อนกับ UPLOAD_BASE_PATH → เริ่มไม่ได้', () => {
  assert.equal(pathsOverlap('/a/uploads', '/a/uploads/private'), true);
  assert.equal(pathsOverlap('/a/uploads', '/a/private'), false);
  assert.equal(pathsOverlap('/a/up', '/a/uploads'), false);
  assert.throws(() => createApp({ uploadBase: UPLOAD, privateBase: path.join(UPLOAD, 'p'), serviceKeys: [], allowedOrigins: [] }));
});

test('parseServiceKeys: ค่าผิดรูปแบบ → error (ไม่ยอมเริ่มด้วยค่าที่ไม่ปลอดภัย)', () => {
  assert.deepEqual(parseServiceKeys(` fvault:${FV_KEY} , ok-app:${SHOP_KEY}`).map((k) => k.app), ['fvault', 'ok-app']);
  assert.deepEqual(parseServiceKeys(''), []);
  assert.throws(() => parseServiceKeys('fvault:short'));
  assert.throws(() => parseServiceKeys(`BAD:${FV_KEY}`));
  assert.throws(() => parseServiceKeys(FV_KEY));
  assert.throws(() => parseServiceKeys(`a1:${FV_KEY},b1:${FV_KEY}`));
});

test('/health ตอบแค่สถานะ · รายละเอียดเครื่องอยู่ที่ /api/status (ต้องล็อกอิน)', async () => {
  const h = await (await fetch(`${srv.url}/health`)).json();
  assert.deepEqual(h, { status: 'ok' });
  assert.equal((await fetch(`${srv.url}/api/status`)).status, 401);
  const s = await (await fetch(`${srv.url}/api/status`, { headers: bearer })).json();
  assert.equal(s.auth, 'jwt+apikey');
  assert.equal(s.vault, 'enabled');
});

// ── อัปโหลดจริง (sharp แปลงเป็น webp) ───────────────────────────
test('upload: ล็อกอินแล้วอัปโหลดรูปได้ · ชนิดไฟล์ไม่อนุญาต → 400', async () => {
  const sharp = require('sharp');
  const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#c33' } }).png().toBuffer();
  const fd = new FormData();
  fd.append('location', '/images/test-up');
  fd.append('files', new Blob([png], { type: 'image/png' }), 'shirt.png');
  let r = await fetch(`${srv.url}/api/images/upload`, { method: 'POST', headers: bearer, body: fd });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.files[0].type, 'image');
  assert.equal((await fetch(`${srv.url}${j.files[0].url}`)).status, 200);

  const bad = new FormData();
  bad.append('location', '/images/test-up');
  bad.append('files', new Blob(['MZ'], { type: 'application/x-msdownload' }), 'evil.exe');
  r = await fetch(`${srv.url}/api/images/upload`, { method: 'POST', headers: bearer, body: bad });
  assert.equal(r.status, 400);

  const anon = new FormData();
  anon.append('location', '/images/test-up');
  anon.append('files', new Blob([png], { type: 'image/png' }), 'x.png');
  assert.equal((await fetch(`${srv.url}/api/images/upload`, { method: 'POST', body: anon })).status, 401);
});

// ── ผลตรวจความปลอดภัย 05/12/2026 ────────────────────────────────
test('อัปโหลดแบบผิดรูปแบบ (location เป็น object / ชี้ไฟล์) → 400 และ server ไม่ล่ม', async () => {
  const sharp = require('sharp');
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).png().toBuffer();
  seed('crash', ['a.webp']);
  for (const loc of [['location[x]', 'a'], ['location', '/images/crash/a.webp/sub']]) {
    const fd = new FormData();
    fd.append(loc[0], loc[1]);
    fd.append('files', new Blob([png], { type: 'image/png' }), 'x.png');
    const r = await fetch(`${srv.url}/api/images/upload`, { method: 'POST', headers: bearer, body: fd });
    assert.equal(r.status, 400, loc.join('='));
    assert.ok(!JSON.stringify(await r.json()).includes(UPLOAD), 'ไม่ส่ง path บน disk ให้ client');
  }
  for (const body of [{ location: { $x: 1 }, baseName: 'a' }, { location: 'crash', baseName: ['a'] }]) {
    const r = await fetch(`${srv.url}/api/images/remove`, { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(r.status, 400);
  }
  assert.equal((await fetch(`${srv.url}/health`)).status, 200, 'server ยังทำงาน');
});

test('อัปโหลด: ไฟล์ที่ไม่ใช่รูป/PDF จริง (แม้ส่ง mimetype เป็นรูป) → 400 ไม่บันทึกเลย', async () => {
  const fd = new FormData();
  fd.append('location', '/images/sniff');
  fd.append('files', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/png' }), 'x.png');
  const r = await fetch(`${srv.url}/api/images/upload`, { method: 'POST', headers: bearer, body: fd });
  assert.equal(r.status, 400);
  assert.ok(!fs.existsSync(path.join(UPLOAD, 'sniff')) || fs.readdirSync(path.join(UPLOAD, 'sniff')).length === 0);
});

test('CORS: origin ที่ไม่อนุญาต → ไม่ใส่ header (ไม่ใช่ 500)', async () => {
  const s = await start({ allowedOrigins: ['https://ok.example'] });
  try {
    const bad = await fetch(`${s.url}/health`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(bad.status, 200);
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    const good = await fetch(`${s.url}/health`, { headers: { Origin: 'https://ok.example' } });
    assert.equal(good.headers.get('access-control-allow-origin'), 'https://ok.example');
  } finally { await s.close(); }
});

test('vault: โควตาไม่เพี้ยนเมื่อ cache หมดอายุ (ไม่นับซ้ำ)', async () => {
  const s = await start({ serviceKeys: parseServiceKeys(`stale:${'s'.repeat(40)}`), quotaBytes: 0 });
  const k = { 'x-service-key': 's'.repeat(40) };
  try {
    for (const id of ['a', 'b', 'c']) await fetch(`${s.url}/api/vault/objects/${id}`, { method: 'PUT', headers: k, body: Buffer.alloc(900) });
    const realNow = Date.now;
    Date.now = () => realNow() + 120_000; // ข้ามเวลาไปจน cache หมดอายุ
    try {
      await fetch(`${s.url}/api/vault/objects/a`, { method: 'DELETE', headers: k });
      const u = await (await fetch(`${s.url}/api/vault/usage`, { headers: k })).json();
      assert.equal(u.bytes, 1800);
      assert.equal(u.objects, 2);
    } finally { Date.now = realNow; }
  } finally { await s.close(); }
});
