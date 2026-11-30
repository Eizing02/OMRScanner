# Rust WebAssembly CV Core (ScanSob)

## ขอบเขตและหลักการออกแบบ (Non-Breaking Hybrid Architecture)

โมดูล `rust/omr-cv` (`scansob-omr-cv`) คอมไพล์เป็นไฟล์ WebAssembly สำเร็จรูป `public/omr-assets/omr-cv.wasm` (~263 KB uncompressed) เพื่อเร่งความเร็วเฉพาะงานประมวลผลภาพฝั่งกล้องที่เป็นคอขวดจริง โดย**ไม่แตะต้อง** ฐานข้อมูล SQL (001–027), Supabase Auth/RLS, API routes, ระบบพิมพ์ PDF (Geometry v2–v7), หรือ `lib/omr/detect-bubbles.ts` ฝั่งเซิร์ฟเวอร์

### ฟังก์ชันที่เร่งด้วย Rust WASM (`lib/omr/cv-engine.ts`)
1. **`detectLiveFiducialsFast`** — หาจุดดำ 4 มุมในกล้องสด (ใช้ reusable scratch buffers ใน WASM linear memory ไม่สร้างขยะ GC)
2. **`warpCanvasFromFiducialsFast` / `warpAndOrientCanvasFromFiducialsFast`** — refine จุดดำ 4 มุม + ปรับมุม projective warp (`900×1273` / `1800×1273`) + อ่าน QR และกลับภาพ 180° อัตโนมัติใน WASM buffer เดียวก่อน copy ลง Canvas ครั้งเดียว
3. **`orientAndReadCanvasQrFast` / `readPageQrsFast`** — อ่าน QR `SAS2:<64-hex>` ด้วย crate `rqrr` เป็นด่านแรก และ cascade ไป `jsQR` อัตโนมัติหากไม่พบ เพื่อให้ความแม่นยำไม่ต่ำกว่าของเดิมในทุกกรณี

นอกจากนี้ยังปรับปรุงโค้ด TypeScript fallback ใน `lib/omr/capture-quality.ts` ให้ไม่สร้าง Object/Array ในลูป (`findLiveFiducialInZone`) และแก้ขอบเขต `refineFiducialsOnRaster` ให้ไม่ล้นออกนอกขอบกระดาษ A4 แนวตั้ง (รุ่น 7) บนโต๊ะสีเข้มทั้งใน TS และ Rust

## ผลวัดเวลาจริงในเครื่อง (Synthetic Fixtures, AMD Ryzen 5 5600, Node v22.16.0)

ตัวเลขรวมเวลา copy พิกเซลข้าม JS ↔ WASM แล้ว:

| ฟังก์ชัน | TS เดิม (median) | TS Zero-Alloc (median) | Rust WASM (median / p95) | เร็วขึ้นเทียบ TS เดิม |
|---|---:|---:|---:|---:|
| `detectLiveFiducials` (`640×853`) | 115.36 ms | 38.69 ms | **19.01 ms** / 20.19 ms | **6.07×** |
| `detectLiveFiducials` (`1200×1600`) | 530.99 ms | 195.44 ms | **89.18 ms** / 122.68 ms | **5.95×** |
| `readPageQrs` (`1800×1273` 2-up) | 186.92–237.01 ms | 237.01 ms | **79.14 ms** / 84.22 ms | **2.36×–2.99×** |
| `readPageQrs` (`900×1273` full+split) | 80.76 ms | 81.00 ms | **45.02 ms** / 56.98 ms | **1.80×** |
| `orientAndReadFlattenedQr` (กลับหัว 180°) | 25.11 ms | 25.11 ms | **14.91 ms** / 20.06 ms | **1.68×** |
| `refine + warp` (`900×1273`) | 34.40 ms | 34.40 ms | **27.27 ms** / 33.99 ms | **1.26×** |
| `refine + warp` (`1800×1273`) | 76.10 ms | 76.10 ms | **55.47 ms** / 61.47 ms | **1.37×** |

> หมายเหตุ: ตัวเลขนี้เป็นผลวัดบนเครื่องเดสก์ท็อปและภาพสังเคราะห์ ยังไม่ใช่การรับรองประสิทธิภาพหรือความแม่นยำบนกระดาษ/มือถือจริง

## การบิลด์ใหม่และการ Rollback

- **Deploy ปกติ / Netlify:** ไม่ต้องติดตั้ง Rust เพราะไฟล์ `public/omr-assets/omr-cv.wasm` ถูกคอมไพล์เก็บไว้ในรีโพแล้ว รัน `npm run build` ได้ตามปกติ
- **เมื่อแก้ไขโค้ดใน `rust/omr-cv/`:** ต้องมี `rustup` + target `wasm32-unknown-unknown` แล้วรัน:
  ```powershell
  npm run build:wasm
  ```
- **Rollback ทันที (ไม่ต้องแก้โค้ด):** ตั้งค่า env `NEXT_PUBLIC_CV_ENGINE=ts` แล้ว rebuild/redeploy เพื่อกลับไปใช้ TypeScript ล้วน 100% (และหากเบราว์เซอร์ใดโหลด `.wasm` ไม่สำเร็จ ระบบจะ fallback ไป TypeScript อัตโนมัติโดยไม่หยุดทำงาน) ดูขั้นตอนละเอียดทุกวิธีใน [docs/RUST_WASM_ROLLBACK.md](RUST_WASM_ROLLBACK.md)
