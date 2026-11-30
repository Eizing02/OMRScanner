# คู่มือ Rollback ระบบ Rust WebAssembly CV (`omr-cv.wasm`)

เอกสารนี้รวมวิธีปิดใช้งานหรือถอยกลับ (Rollback) โมดูล Rust WebAssembly (`rust/omr-cv` และ `public/omr-assets/omr-cv.wasm`) กลับไปใช้ TypeScript ล้วนอย่างปลอดภัย

> **สำคัญ:** การเพิ่ม Rust WASM รอบนี้ **ไม่ได้แก้ฐานข้อมูล SQL (001–027), RLS, API routes, รูปแบบ QR (`SAS2`), หรือกระดาษที่พิมพ์ไปแล้ว** ดังนั้นการ Rollback **ไม่ต้องยุ่งกับ Supabase / ฐานข้อมูล / ภาพสแกน / คะแนนเดิม** แต่อย่างใด

---

## วิธีที่ 1: ปิด Rust WASM ทันทีด้วยตัวแปร Env (แนะนำ — เร็วที่สุด ไม่ต้องแก้โค้ด)

ใช้เมื่อต้องการกลับไปใช้ TypeScript ล้วนทันทีทั้งในเครื่องหรือบน Netlify:

1. ตั้งค่า Environment Variable:
   ```env
   NEXT_PUBLIC_CV_ENGINE=ts
   ```
   - **ในเครื่อง (Local):** ใส่ในไฟล์ `.env.local` แล้วรัน `npm run dev` หรือ `npm run build` ใหม่
   - **บน Netlify:** ไปที่ **Site configuration → Environment variables** เพิ่ม/แก้ `NEXT_PUBLIC_CV_ENGINE` เป็น `ts` แล้วกด **Trigger deploy → Clear cache and deploy site**
2. **ผลลัพธ์:**
   - เบราว์เซอร์จะ **ไม่โหลด** `/omr-assets/omr-cv.wasm` เลย
   - ฟังก์ชัน `detectLiveFiducialsFast`, `warpCanvasFromFiducialsFast`, `warpAndOrientCanvasFromFiducialsFast`, `orientAndReadCanvasQrFast` และ `readPageQrsFast` ใน `lib/omr/cv-engine.ts` จะส่งต่อให้โค้ด TypeScript เดิม (`capture-quality.ts` + `scan-qr.ts`) ทันที 100%
   - ยังคงได้ความเร็ว Zero-Allocation (เร็วกว่าเดิม 3×) และการแก้ขอบ A4 แนวตั้งใน `capture-quality.ts` อยู่ครบ

> หมายเหตุ: `NEXT_PUBLIC_CV_ENGINE` เป็นค่า build-time ของ Next.js เมื่อเปลี่ยนค่าต้อง **rebuild/redeploy** ทุกครั้ง (และหากไม่ได้ตั้งค่าหรือตั้งเป็น `auto` ระบบจะ fallback ไป TS อัตโนมัติอยู่แล้วหากโหลด `.wasm` ไม่ได้)

---

## วิธีที่ 2: ถอยโค้ดกลับไปก่อนเพิ่ม Rust WASM ด้วย Git

Commit สุดท้ายก่อนเพิ่ม Rust WASM คือ **`828123ba9cf41063ddaa253ccd7586d275c83a37`**

### กรณีที่ 2A: ยังไม่ได้ `git commit` การเปลี่ยนแปลงรอบนี้
รันจากโฟลเดอร์ `OMRScanner`:
```powershell
git checkout -- .env.example .gitignore package.json components/scanner/scanner-camera.tsx lib/omr/capture-quality.ts lib/omr/scan-qr.ts
Remove-Item -Recurse -Force rust, scripts\build-wasm.mjs, lib\omr\cv-engine.ts, public\omr-assets\omr-cv.wasm, tests\cv-wasm-parity.test.ts, docs\RUST_WASM_CV_IMPLEMENTATION.md, docs\RUST_WASM_ROLLBACK.md -ErrorAction SilentlyContinue
```

### กรณีที่ 2B: `git commit` (หรือ push) ไปแล้ว
ใช้ `git revert` เพื่อสร้าง commit ถอยกลับอย่างปลอดภัยโดยไม่เขียนทับประวัติ Git:
```powershell
git log -n 5 --oneline
# นำ <commit-hash> ของรอบ Rust WASM มา revert
git revert <commit-hash>
```

---

## วิธีที่ 3: ถอด Rust WASM ออกถาวรด้วยมือ (Checklist รายไฟล์)

หากมีการแก้ไขโค้ดอื่นทับไปแล้วและต้องการถอดเฉพาะส่วน Rust WASM ออกทีละไฟล์:

1. **ลบไฟล์ที่เพิ่มใหม่:**
   - โฟลเดอร์ `rust/omr-cv/`
   - `public/omr-assets/omr-cv.wasm`
   - `scripts/build-wasm.mjs`
   - `lib/omr/cv-engine.ts`
   - `tests/cv-wasm-parity.test.ts`
   - `docs/RUST_WASM_CV_IMPLEMENTATION.md`
2. **แก้ไฟล์ที่เชื่อมไว้ออก:**
   - `components/scanner/scanner-camera.tsx`:
     - ลบการ import จาก `@/lib/omr/cv-engine` และลบ `void initCvEngine()` / `releaseCvBuffers()`
     - เปลี่ยนกลับไปเรียก `detectLiveFiducials`, `warpCanvasFromFiducials`, `orientAndReadCanvasQr` และตัด argument ตัวที่ 5 (`readPageQrsFast`) ออกจาก `detectBrowserSetQr(...)`
   - `package.json`: ลบบรรทัด `"build:wasm": "node scripts/build-wasm.mjs"`
   - `.env.example`: ลบบรรทัด `NEXT_PUBLIC_CV_ENGINE=auto`
   - `.gitignore`: ลบบรรทัด `rust/omr-cv/target/`
   - *(ไม่บังคับ)* `lib/omr/capture-quality.ts` และ `lib/omr/scan-qr.ts` สามารถเก็บไว้ได้เลยเพราะเป็น TypeScript ล้วนที่เร็วขึ้นและรองรับย้อนหลัง 100%

---

## ขั้นตอนตรวจยืนยันหลัง Rollback

หลังจาก Rollback ด้วยวิธีใดก็ตาม ให้รันชุดตรวจนี้ในโฟลเดอร์ `OMRScanner`:

```powershell
npm run typecheck
npm run lint
npm test
npm run build
```

และตรวจเพิ่มเติมหลังเปิดเว็บ:
- เปิด DevTools → แท็บ **Network** → เปิดหน้าสแกน (`/scan`) ต้องไม่เห็นคำขอโหลด `omr-cv.wasm` (หรือในโหมด `ts` จะไม่มี request นี้เลย)
- ทดลองสแกน/อัปโหลดภาพกระดาษคำตอบ 1 ใบ ตรวจว่าจับมุม อ่าน QR และส่งตรวจคะแนนได้ปกติ

## สิ่งที่ห้ามทำขณะ Rollback

- ห้ามลบภาพสแกนใน Supabase Storage หรือลบคะแนนเพื่อแก้ปัญหาโค้ด
- ห้ามรัน SQL migration ย้อนหลังหรือปิด RLS
- ห้ามรีเพลย์ผลคะแนนที่ยืนยันแล้ว (`confirmed`) เป็นการสแกนใหม่
