# Handoff — Iconnex Live (สถานะ ณ 2026-12-02)

เอกสารส่งต่องานสำหรับ session ถัดไป อ่านไฟล์นี้ก่อน แล้วค่อยอ่าน [docs/SPEC.md](docs/SPEC.md), [GLOSSARY.md](GLOSSARY.md), [docs/adr/](docs/adr/) และ [README.md](README.md)

## ผู้ใช้และวิธีทำงานด้วย

- คุยภาษาไทย ชอบคำตอบสั้น ตรง ให้ลงมือทำเลย
- เน้นดีไซน์แบบเรียบ มินิมอล ดูเป็นธุรกิจ น่าเชื่อถือ **ไม่เอา AI slop** (ไล่สีจัด แสงเรือง อีโมจิ)
- ใส่ใจการใช้งานจริง: ต้องไม่งง ไม่ชิด ไม่ล้นขอบ ตัวไทยต้องไม่โดนตัด (line-height 1.45)
- Scene บนจอไลฟ์ใช้สีของ Iconnex World: น้ำเงินรอยัล `#0047AF` + ขาว ส่วน Control Panel เป็นโทนมืด `#0B0B0C` สีเน้นน้ำเงินแบรนด์
- เรียกผู้สนับสนุนว่า **Partner** (ไม่ใช่ Sponsor)
- ทดสอบใน **OBS จริง** ทุกครั้งที่แก้ overlay — บั๊กหลายตัวเจอเฉพาะใน OBS
- ใน PowerShell ของผู้ใช้ `npm` ถูก Execution Policy บล็อก → ใช้ `npm.cmd` หรือ `build.bat` (อย่าไปแก้ Execution Policy)
- อย่าพิมพ์รหัสผ่าน OBS แทนผู้ใช้ ให้ผู้ใช้ใส่เองในหน้า ตั้งค่า

## สถานะตอนนี้

ใช้งานได้จริงแล้วกับ OBS 33.0.1 บนเครื่องผู้ใช้ (Windows 11, Node 26)

| ส่วน | สถานะ |
|---|---|
| เซิร์ฟเวอร์ (`server/`) | ✅ ใช้ได้ |
| ติดตั้ง Scene collection “Iconnex Live” ใน OBS | ✅ ทดสอบใน OBS จริงแล้ว |
| Overlay 6 Scene + Logo Wipe | ✅ ทดสอบใน OBS จริงแล้ว |
| Control Panel iPad / มือถือ / คอม | ✅ ทดสอบในเบราว์เซอร์แล้ว |
| Pairing QR + token | ✅ |
| อัปโหลดโลโก้ Partner | ✅ |
| แท็บ ข้อมูลไลฟ์ (Show Info) | ✅ |
| หน้าคู่มือ `/guide/` | ✅ |
| `.exe` พกพา + ชุด FD Expo (`build.bat` → `dist/FD-Expo-2026-IconnexLive-0.8.0-bundle.zip`, 42 MB) | ✅ build รุ่น `0.8.0` + tag `v0.8.0` แล้ว (มี `IconnexLive.exe`, `start.cmd`, `stop.cmd`, `FD-Expo-2026-show.iconnex.zip`, `README-TH.txt`) |
| เริ่มสตรีมจริง / อัดวิดีโอ | ⚠️ ยังไม่ได้ทดสอบ (ไม่กดเพราะจะออกอากาศจริง) |
| ปุ่ม Safe, มิเตอร์เสียง, ปิดเสียงไมค์ | ⚠️ ยังไม่ได้ทดสอบกับไมค์จริง |
| Studio Mode (Preview → TAKE) | ⚠️ ยังไม่ได้ทดสอบใน OBS |
| รันบนเครื่องอื่นจริง / Mac | ⚠️ ยังไม่ได้ทดสอบ |

`data/show.json` ตอนนี้เป็นข้อมูลงาน **FD Expo 2026** (3–6 ธ.ค. 2569 ไบเทค บางนา, โลโก้ `data/partners/event-1796187304428-2ac6852d.png`, ผู้พูด 3 คน) ส่วนโลโก้ตัวอย่าง SVG อยู่ใน `data/mock-logos/` และรูปสำรองเก่าอยู่ใน `data/partners-backup/`

## โครงสร้างโค้ด (สั้นๆ)

- `server/index.js` — HTTP routes, auth (`?t=` token สำหรับ panel, `?k=` overlayKey สำหรับ overlay), Pairing QR, `/qr.svg`, `/guide/`, เปิดเบราว์เซอร์อัตโนมัติ (`IX_NO_BROWSER=1` ปิด, `IX_DEBUG=1` log ทุก request)
- `server/obs.js` — client obs-websocket v5 บน WebSocket ในตัวของ Node, reconnect เอง
- `server/live.js` — state สด + ทุก action จาก panel (switch scene, wipe, safe, lower third, partner, info…) + โหลด overlay ใหม่ใน OBS ครั้งแรกที่เชื่อมต่อ
- `server/installer.js` — สร้าง/ซ่อม Scene collection (idempotent), วาง transform, ตัวกรองไมค์, layout Talk 1–3 ช่อง, ดึงรายชื่ออุปกรณ์
- `server/scenes.js` — ชื่อ Scene/Source และพิกัดกรอบภาพ **ต้องตรงกับ** `public/overlay/overlay.js` (`talkFrames`, `PRES`)
- `server/hub.js` — ส่ง state ให้ client: panel ใช้ SSE, overlay ใช้ WebSocket
- `server/ws.js` — WebSocket server เขียนเอง (ไม่มี dependency)
- `server/store.js` — `data/show.json` (ย้ายเครื่องได้) และ `data/station.json` (ของเครื่องนี้: รหัส OBS, token — ห้ามแชร์); ใน `.exe` อ่านไฟล์ข้างตัว exe
- `public/overlay/` — หน้าเดียวเรนเดอร์ตาม `?scene=`; แต่ละ region re-render เฉพาะเมื่อข้อมูลของตัวเองเปลี่ยน (marquee จะได้ไม่สะดุด)
- `public/panel/` — Control Panel (vanilla JS, ไม่มี build)
- `public/guide/` — คู่มือ
- `scripts/build.mjs` — esbuild bundle → `node --build-sea` → คัดลอก public/ฟอนต์/โลโก้ → zip

## บทเรียนสำคัญ (อย่าทำพลาดซ้ำ)

1. **OBS (CEF) จำกัด 6 HTTP connection ต่อ host** — overlay 7 ตัวบน SSE ทำให้ Logo Wipe ไม่ทำงานและรูปโหลดไม่ขึ้น → overlay ต้องใช้ WebSocket (`/ws?k=`) ห้ามกลับไปใช้ EventSource
2. แก้ไฟล์ overlay แล้ว OBS ยังรันโค้ดเก่า → รีสตาร์ทเซิร์ฟเวอร์ (มันสั่ง refresh overlay ให้เอง) หรือกดปุ่ม “รีเฟรชกราฟิกใน OBS” ในแท็บตั้งค่า
3. ทดสอบส่งข้อความไทยด้วย `curl` ใน Git Bash จะกลายเป็น `???` (encoding ของ shell) → ใช้สคริปต์ Node `fetch` แทน
4. เคยเจอ 2 ครั้ง: สั่งสลับ Scene แล้ว OBS ไม่เปลี่ยน (เกิดหลังรีเฟรช overlay) — ทำซ้ำไม่ได้ ตอนนี้ `switchProgram` เช็กกับ OBS และ retry 1 ครั้ง (log `[scene] ... retrying`) ถ้าเจออีกให้ดู log นี้
5. Presentation ไม่มี Lower Third (มีชื่อผู้พูดในคอลัมน์ขวาอยู่แล้ว); Promo QR ใน Talk/Presentation มีตำแหน่งเฉพาะ

## วิธีทดสอบที่ใช้

- รันเซิร์ฟเวอร์: `IX_NO_BROWSER=1 node server/index.js` (เพิ่ม `IX_DEBUG=1` เพื่อดู request)
- ทดสอบโดยไม่ยุ่งข้อมูลจริง: `IX_DATA=<โฟลเดอร์ scratch>` (ต้องก๊อป `data/brand/*.png` ไปด้วย) → จะได้พอร์ต 7778 ถ้า 7777 ไม่ว่าง
- ภาพจาก OBS: `GET /api/program.jpg` (header `x-ix-token`) หรือ `GetSourceScreenshot` ผ่าน `ObsClient`
- ส่ง action: `POST /api/action` JSON `{type, ...}` — ดูรายการทั้งหมดใน `Live.action()` (`server/live.js`)
- สร้าง zip: `build.bat` หรือ `npm.cmd run build`

## รอบปรับดีไซน์ + ความเร็ว (2026-11-24 รอบ 2)

ทดสอบใน OBS จริงแล้ว (screenshot ทุก Scene + Logo Wipe กลางทาง)

- **Overlay animation**: ทั้ง Scene เล่น entrance แบบไล่จังหวะ (`#stage.enter .in`, delay ด้วย `--d`) เมื่อ `S.live.program` เปลี่ยนมาเป็น Scene นี้ (`followProgram()`); ตอนไม่ได้ออกจอจะ `armed` (ซ่อน `.in` รอไว้) ยกเว้นเป็น Preview ใน Studio Mode — **`obsSourceActiveChanged` ของ OBS 33 ไม่ยิงมาให้ ใช้ไม่ได้** (ทดสอบด้วยการถ่ายเฟรมแล้ว); region ที่ข้อมูลหายจะเล่น `.leaving` 450ms ก่อนลบ; `.upd` = เล่นทุกครั้งที่ข้อมูลเปลี่ยน
- **ห้ามขยับกรอบภาพ/mask** ใน Talk/Presentation (ต้องตรงกับวิดีโอใน OBS) — animate ได้แค่ป้าย/ข้อความ
- ป้ายชื่อ (Lower Third) เปิด/ปิดเป็นชิ้นเดียวด้วย clip-path บน `.lt-clip` (keyframe ต้องระบุค่า clip ทั้ง from และ to — ถ้าเริ่มจาก `none` เบราว์เซอร์จะกระโดดไม่ไล่ค่า เคยทำให้ป้ายหายวับ) ห้ามใช้ `filter: drop-shadow` กับมัน (ทำเฟรมแรกค้าง ~0.2 วิ); ปุ่มป้ายชื่อใน Panel ห้ามใส่เวลา (`until`) ใน HTML ไม่งั้นปุ่มถูกสร้างใหม่ทุกครั้งที่เซิร์ฟเวอร์ยืนยัน; ใน Talk ถ้าคนนั้นมีกรอบอยู่แล้ว จะไฮไลต์ป้ายในกรอบแทน (`.plate.speaking` ใช้ CSS `scale` เพราะ `transform` ถูก animation fill ทับ)
- Partner Bar: โลโก้ช่องกว้างคงที่ 200px และวนซ้ำจนยาวเกินจอเสมอ (เดิมโลโก้แคบแล้วแถบว่างครึ่งขวา)
- แถบล่าง (Ticker + Partner) ใช้คอลัมน์ label กว้างเท่ากัน 232px; Ticker ขึ้นทีละข้อความ (ข้อความยาวจะเลื่อนให้อ่านจนจบ); ความสูงใหม่ Partner 76 / Ticker 52 (`BAR_H`, `TICK_H`)
- **แถบล่าง = กล่องเดียว (`.dock`)**: Ticker กับ Partner Bar เป็น 2 slot ในกล่องเดียว แต่ละ slot ยืด/หดความสูง 0↔เต็ม (`updateDock()`) — เคยแยกเป็น 2 region แล้วเกิดช่องว่าง/ทับกันตอนเปิดปิด เพราะ Partner Bar ดีเลย์ ~0.3 วิ (รอโหลดรูป) ห้ามแยกกลับ
- ของที่ลอยเหนือแถบล่าง (QR, ป้ายชื่อ, การ์ด Partner) ใช้ `bottom: calc(var(--dock) + Npx)` + `.dock-follow` (timing เดียวกับ slot: `--dock-t`) — ห้ามใส่ค่า bottom ลงใน data ของ region
- Partner แบบ Card: Main มุมขวาล่าง (QR ขึ้นไปอยู่เหนือการ์ด), Talk การ์ดเล็ก (1 ช่อง = คอลัมน์ขวาใต้ QR), **Presentation บังคับเป็น Bar เสมอ** (`pMode()`)
- ทดสอบเลย์เอาต์: รันเซิร์ฟเวอร์แยก `IX_DATA=<สำเนา data> IX_NO_BROWSER=1` (ตั้ง obs port ผิดใน station.json สำเนา) แล้วเปิด overlay ด้วย `?onair` (ทำตัวเหมือนออกจอ) — รอบนี้ตรวจอัตโนมัติด้วย getBoundingClientRect ทุกชุด Bar/Card × Ticker × Partner × Talk 1–3 ทั้งตอนนิ่งและทุก 30ms ระหว่าง animation = 0 ปัญหา
- ภาพ/คลิปสำหรับทีม: `review/` (index.html + mp4) เผยแพร่เป็น artifact https://claude.ai/artifact/MnqiqZzW8i8Xz7hfm75hEM
- Countdown: ตัวเลขหมุนทีละหลัก + แถบเวลา; ถ้ายังไม่กดนับ จะแสดง “อีกสักครู่” แทน 05:00 ค้าง; หมดเวลา = “กำลังจะเริ่มแล้ว”
- Starting Soon มีคอลัมน์ “ผู้ร่วมรายการ”; BRB การ์ด Partner เปลี่ยนแบบเลื่อน + ชื่อ Partner; Logo Wipe เป็น 2 ชั้น (ขาวนำ น้ำเงินตาม) ยังปิดจอเต็มที่ 420–580ms
- **Control Panel กดแล้วเปลี่ยนทันที**: `optimistic()` ใน panel.js เปลี่ยน state ในเครื่องก่อน แล้ว re-apply ทุกครั้งที่ state ใหม่มาจนเซิร์ฟเวอร์ยืนยัน (หมดอายุ 4 วิ, ถ้า error ดึง `/api/state` คืน) — วัดได้ UI 1ms, OBS ยืนยัน ~0.5 วิ
- ภาพจอ monitor รีเฟรชทุก 0.7 วิ และยิงเพิ่มทันทีหลังกดสลับ Scene; server cache screenshot 250ms
- ปุ่ม Scene มีภาพย่อ layout + คีย์ลัด 1–6 (T = TAKE); ตัวนับถอยหลังย้ายมาอยู่ใต้ปุ่ม Scene; ป้ายชื่อมีแถบเวลาที่เหลือ; แท็บข้อมูลไลฟ์แบ่งกลุ่ม; ตั้งค่ามีเลขขั้นตอน 1–4
- Safe: ปิดไมค์ทุกตัวพร้อมกันก่อน แล้วค่อยไป BRB ด้วย transition ที่เลือก (เดิม Cut) — ต้องรีสตาร์ทเซิร์ฟเวอร์
- เปิดซ้ำ (single instance): ตอนสตาร์ตถ้าพอร์ตไม่ว่าง จะถาม `GET /api/instance` (id = sha256 ของ token) ถ้าเป็นชุดเดียวกัน → เปิด Panel ของตัวที่รันอยู่แล้วปิดตัวเองใน 2.5 วิ; ถ้าเป็นชุดอื่น → ไปพอร์ตถัดไปตามเดิม
- server: cache ชื่อ transition ของ OBS (ไม่ถามทุกครั้งที่สลับ) — **ต้องรีสตาร์ทเซิร์ฟเวอร์ถึงจะมีผล** (รอบนี้ปิดเซิร์ฟเวอร์เดิมไม่ได้ ยังไม่ได้ทดสอบส่วนนี้)

## รอบอุปกรณ์เพิ่ม/ลบได้ (2026-11-26)

- กล้อง/จอ/ไมค์/แขก เป็นรายการ (`server/devices.js`, ADR 0007, SPEC หัวข้ออุปกรณ์) · ข้อมูล v1 แปลงเองพร้อมสำรอง `*-before-v2.json`
- Mixer: Gain, ตัดเสียงรบกวน, Compressor ปิด/พูด/ดัง, ชดเชยเสียง, ฟังในหูฟัง, ซ่อนช่อง
- สลับกล้อง (ตัดทันที), Talk 1–4 กรอบ + ป้ายชื่อต่อกรอบ, กล้องหลุด → พื้นน้ำเงิน+โลโก้ + แถบแดงในแผง
- ทดสอบใน OBS จริงแล้ว: migration, เพิ่ม/ลบ, สลับกล้อง/จอ, Talk 3 กรอบ, fx, ภาพสำรอง (เครื่องนี้ไม่มีกล้องต่อ จึงขึ้นภาพสำรองตลอด)
- ยังไม่ทดสอบ: ถอดสายกล้องจริงกลางไลฟ์, ความละเอียด 1080/720 กับกล้องจริง
- git: local repo, remote `origin` = github.com/iconnexWorld/Iconnex-Live (ยังไม่ push จนกว่าผู้ใช้สั่ง)

## รอบ Show Package (2026-11-26 บ่าย)

- `server/show-package.js`: `GET /api/show-package` ส่ง zip แบบ stored (ไม่บีบ, มี Content-Length) = `iconnex.json` + `show.json` + `partners/*` + `waiting-clips/*` ที่ show ใช้อยู่; `PUT` รับ zip → ตรวจ CRC/ขนาด → แตกเฉพาะไฟล์ที่ show อ้างถึง (ชื่อไฟล์ต้องผ่าน regex) → `store.replaceShow(show, 'import')` (สำรอง `show-before-import-*.json`) → `live.showReplaced()` (ใช้ร่วมกับปุ่มเทมเพลต)
- อ่าน zip ที่ Windows บีบใหม่ (deflate, มีโฟลเดอร์ครอบ) ได้ · ไม่มี zip64 = สูงสุด 4 GB · ไม่รวมเพลงรอ (`data/music` ต้องติดตั้ง Scene ใหม่อยู่แล้ว) และ `station.json`
- ไฟล์ที่ชื่อซ้ำกับที่มีในเครื่องจะไม่เขียนทับ (ชื่อมี id อยู่แล้ว) · คลิป/โลโก้ที่ไม่มีทั้งในไฟล์และในเครื่องถูกตัดออกจาก show
- Panel: แท็บข้อมูลไลฟ์ → กลุ่ม “ย้ายข้อมูลไลฟ์ (Show Package)” · คู่มือมีหัวข้อ `#move` · เทสต์ `tests/show-package.test.js`
- ทดสอบแล้ว: unit test, round-trip ผ่าน HTTP บนเซิร์ฟเวอร์ scratch, แตก/บีบใหม่ด้วย .NET ZipFile · ยังไม่ทดสอบ: ไฟล์คลิปใหญ่หลาย GB, อัปโหลดจาก iPad จริง

## รอบ Presentation สไลด์เต็มจอ (2026-11-26 เย็น)

- `show.presLayout` = `split` | `full` · action `presLayout` · panel แท็บเครื่องมือ “จัดจอ” (เดิมชื่อ “สนทนา”) มีปุ่ม แบ่งจอ / สไลด์เต็มจอ
- OBS: กล้องใน Presentation ไม่ได้ใส่ตรงๆ แล้ว แต่อยู่ใน Scene ซ้อน `IX · Presentation Camera` (ตอนซ่อม Scene ระบบลบ camera item เก่าออกจาก Presentation ให้เอง) · Scene ซ้อนนี้มีฟิลเตอร์ `IX Circle Mask` (`mask_filter_v2`, alpha) อ่านรูป `data/presentation-circle-mask.png` ที่ `server/png.js` วาด · full = เปิด mask + จอแชร์เต็ม canvas + กล้อง crop 1:1 ที่ `PRES_FULL.camera` (1560,596,320) · split = ปิด mask + กลับพิกัดเดิม
- ลำดับตอนสลับ: ไป full → OBS ก่อนแล้วค่อยบอก overlay; กลับ split → overlay ก่อน (พื้นหลังบังไว้) แล้วค่อย OBS
- Overlay full: วงแหวนขาว + ป้ายชื่อใต้วง + pill โลโก้/LIVE มุมขวาบน + QR ซ้ายของวง; ซ่อนคอลัมน์ขวาและหัวข้อย่อย · ตำแหน่งวงอยู่ 3 ที่ต้องตรงกัน: `server/scenes.js PRES_FULL`, `overlay.js PRES_CIRCLE`, `overlay.css .pres-ring`
- ข้อจำกัด: ถ้า OBS อยู่คนละเครื่อง รูป mask ไม่มีบนเครื่อง OBS → กล้องเป็นสี่เหลี่ยม (`shortcut:` ใน installer.js) · Ticker/Partner Bar ทับขอบล่างสไลด์
- ทดสอบใน OBS 33 จริงแล้ว: ซ่อม Scene ย้ายกล้องเข้า Scene ซ้อนถูก, ลำดับ layer จอแชร์ → กล้อง → overlay ถูก, mask ตัดวงกลมตรงกับวงแหวนขาวพอดี, สลับ full ↔ split ได้ (ใช้ color source ชั่วคราวแทนกล้องแล้วลบออกแล้ว เพราะเครื่องนี้ไม่มีกล้อง) · ยังไม่ทดสอบ: กล้องจริง, สลับรูปแบบขณะ Presentation ออกจอ (จะเห็นกระตุกสั้นๆ)
- build ใหม่แล้วเป็น **0.3.0** (`dist/IconnexLive-0.3.0-windows.zip`, 40 MB) รวม Show Package + สไลด์เต็มจอ · smoke test: ต่อ OBS ได้, ส่งออก Show Package ได้ (ของจริงใน dist มีคลิปหน้ารอ ไฟล์ ~685 MB)

## ข้อมูลทดสอบ (2026-11-26)

- `dist/IconnexLive/data` ตอนนี้เป็นข้อมูลทดสอบ (นำเข้าผ่าน Show Package, ของเดิมสำรองใน `show-before-import-f52b5a53.json`): Partner สมมติ 6 ราย โลโก้จาก DiceBear shapes (CC0) + ชื่อ, คลิปหน้ารอ = คลิปเดิม 3 + Big Buck Bunny / Sintel 10 วิ (Blender, CC-BY, จาก test-videos.co.uk), แขก 2 คนลิงก์ไปคลิปเดียวกัน, เพลงรอ “Carefree” Kevin MacLeod (CC-BY 4.0) ใน `data/music`, สไลด์หน้ารอ 5 หน้า
- ทดสอบแล้วเจอบั๊ก 2 ตัว แก้แล้ว: โลโก้ SVG ที่มีแค่ viewBox หายจากแถบ Partner หน้า Starting Soon (`.plogo img` ใช้ height แทน max-height) · Export ที่มีไฟล์ > 10 ไฟล์เตือน MaxListeners และค้างถ้าผู้ใช้ยกเลิกดาวน์โหลด (`send()` ใน show-package.js)
- CSS ก๊อปเข้า `dist/IconnexLive/public` แล้ว แต่ exe ยังเป็นตัวก่อนแก้ show-package.js → build ใหม่ตอนปิด exe

## รอบฉากบูธ (2026-11-26 ค่ำ)

- ดีไซน์ 4 ฉากบูธอยู่ใน Claude Design canvas แถว “โหมดออกบูธ” (ลิงก์ด้านล่าง)
- ฉาก `IX · Booth A/B` มี Browser Source เดียวกันชื่อ `IX Overlay · Booth` (`?scene=booth`) ซึ่ง `prepareBooth()` วางทับคลิป และวาง `IX Transition` ไว้บนสุด · overlay อ่าน `live.booth` จาก `BoothPlayback.onAir()` (`current ?? cueing` ที่ตั้งค่าไว้ก่อนตัดภาพ ฉากจึงขึ้นพร้อมภาพ) แสดง insert = โลโก้คู่ + LIVE + การ์ดชื่อคลิป/เวลาที่เหลือ/แถบเวลา (`startedAt`/`duration` จาก `GetMediaInputStatus`), loop = โลโก้คู่เล็กมุมขวาล่าง
- `show.booth.location` (action `boothLocation`) แสดงแทนนาฬิกาในป้าย LIVE ของ Main/Talk/คลิปแทรก · ปุ่ม สัมภาษณ์ = Main (เดิม Talk) และฉากที่กลับไปเมื่อเริ่มจากฉากบูธก็เป็น Main
- Logo Wipe มีโลโก้ Partner ของบูธ (`setSponsor` ใน `public/shared/wipe.js`) · booth `cut(name, wipe)` เรียก `live.startWipe()` เฉพาะสัมภาษณ์ ↔ คลิป ส่วนคลิป → คลิปตัดทันที
- ทดสอบใน OBS 33.0.3 จริงแล้ว (ใช้ข้อมูล scratch, คลิป Sintel/Big Buck Bunny): wipe ปิดจอตอนตัด, การ์ดคลิป, โลโก้มุมขวาล่างตอนวนคลิป, คลิปจบแล้วกลับ Main เอง · ยังไม่ทดสอบ: กล้องจริง, เปิดเสียงคลิปออกลำโพงบูธ
- ข้อจำกัดที่พบ: ถ้ารีสตาร์ทเซิร์ฟเวอร์ระหว่างเล่นคลิปบูธ Program จะค้างที่ฉาก Booth (สถานะคลิปหาย) ต้องกด สัมภาษณ์ เอง

## รอบหน้าคุมบูธใน Control Panel (2026-11-26 ดึก)

- ดีไซน์ใน canvas แถว “Control Panel โหมดบูธ” (BoothPanel / BoothSetup) · โค้ด `boothLive()` / `boothSetup()` ใน `public/panel/panel.js` (`ui.boothSetup` สลับหน้า) · ตั้งค่าบูธย้ายออกจากแท็บข้อมูลไลฟ์มาไว้ที่นี่ (แท็บนั้นเหลือคลังคลิป + ปุ่มลิงก์ `boothSettings`)
- การ์ด “บนจอตอนนี้” อ่าน `live.booth` (`mode`, `file`, `startedAt`, `duration`) · ไมค์อ่านจาก `live.audio` จริง · ขั้น 4 จอใหญ่ไม่บังคับ และจำได้แค่ใน session ของหน้า (`ui.boothScreen`)
- **OBS 33: Media Source ไม่เดิน cursor ตอนฉากยังไม่ขึ้นจอ** และบางครั้งค้างที่เฟรมแรกหลังตัดภาพ (สถานะ PLAYING แต่ cursor ไม่ขยับ) → `BoothPlayback.poll()` สั่ง RESTART 1 ครั้งถ้าค้างตอนต้นคลิป (<1 วิ) และข้ามคลิปถ้าค้างเกิน 2.5 วิ (`คลิปค้างใน OBS`) · ห้ามรอให้ cursor เดินก่อนตัดภาพ (จะไม่มีวันเดิน)
- ทดสอบใน OBS 33.0.3 จริงผ่าน Panel ขนาดมือถือ: คลิปแทรก → กลับเอง, วนคลิป 1/2 → 2/2, กลับสัมภาษณ์ทันที · ยังไม่ทดสอบขนาด iPad

## รอบ v0.7.0–0.8.0 (2026-11-30 ถึง 2026-12-02)

- **v0.7.0–0.7.4** (tag `v0.7.4` ที่ commit `009fe3a`):
  - ซ้อมออกงาน (`server/rehearsal.js`), วางลำดับรายการ (`server/rundown.js`), เพลงประจำฉาก + เพลงต่อเนื่องข้ามฉาก (`server/scene-music.js`), จอบูธแยกไม่ปนเสียงเข้าไลฟ์ (`IX · Booth Screen`), แสดงคอมเมนต์ขึ้นจอ, Preset รายการ 1–5, แก้ชื่อผู้พูดสดหน้า Live, เช็กลิสต์ก่อนออกอากาศใน `/guide/`, แก้ปุ่มกดค้างบน iPhone และกัน iOS zoom
  - `data/show.json` และ `public/templates/show.json` เป็นข้อมูลงาน **FD Expo 2026** (3–6 ธ.ค. 2569 ไบเทค บางนา)
- **v0.8.0** (tag `v0.8.0`, build เป็น `dist/IconnexLive/` และ `dist/FD-Expo-2026-IconnexLive-0.8.0-bundle.zip` 42.08 MB):
  - **ZIP64 Show Package** (`server/show-package.js`): รองรับไฟล์ Show Package เกิน 4 GB ทั้ง export/import อัตโนมัติ (เพดานความปลอดภัย 64 GB) · เทสต์ใน `tests/show-package.test.js` + ตรวจกับ `.NET ZipFile`
  - **กล้องวงกลม Presentation เต็มจอสำหรับ OBS คนละเครื่อง** (`server/installer.js`, `public/overlay/circle-mask.html`): เมื่อ OBS ไม่ใช่เครื่องเดียวกัน ใช้ Browser Source matte (`IX Circle Mask Matte`) + `color_key_filter_v2` แทนไฟล์ PNG บนดิสก์ ส่วนเครื่องเดียวกันยังใช้ `mask_filter_v2` ตามเดิม · เทสต์ใน `tests/devices.test.js`
  - **ดึงคอมเมนต์สด YouTube / Facebook** (`server/live-chat.js`, แท็บ `คอมเมนต์` ใน Panel): รองรับ YouTube ไลฟ์สาธารณะ (InnerTube) / Data API v3 และ Facebook Graph API (เก็บ key/token ไว้ใน `station.json` ไม่ส่งออกใน Show Package) กดขึ้นจอได้ในแตะเดียว พร้อมป้ายแพลตฟอร์มบน Overlay · เทสต์ใน `tests/live-chat.test.js`
  - **Replay (OBS Replay Buffer)** (`server/replay.js`, ฉาก `IX · Replay`, แท็บ `Replay` ใน Panel): เปิด/ปิด Buffer, กดบันทึก, เลือกความเร็ว 1× / 0.5× และเสียงคลิป เล่นผ่าน Logo Wipe แล้วกลับฉากเดิมเองเมื่อจบ (ต้องเปิด Replay Buffer ใน OBS → Settings → Output) · เทสต์ใน `tests/replay.test.js`
  - **แนวตั้ง 9:16 (TikTok / Reels)** (`server/scenes.js`, `server/installer.js`, `public/overlay/`, `public/panel/`): สลับ 16:9 (`1920×1080`) ↔ 9:16 (`1080×1920`) ในแท็บ `ตั้งค่า` (บล็อกระหว่างไลฟ์/อัด) ปรับขนาดจอ OBS, พิกัด Talk 1–4 / Presentation, Overlay ทุกฉาก และจอ Monitor ใน Panel · เทสต์ใน `tests/vertical-format.test.js`
  - **แทรก / แก้คิวลำดับรายการระหว่างกำลังรัน** (`server/rundown.js` `updateQueue`, action `rundownUpdateQueue`, `public/panel/panel.js` & `panel.css`): ปลดล็อกขั้นที่ยังไม่ถึง (`i > run.index`) ให้แทรกฉาก/คลิปถัดไปหรือท้ายคิว, แก้เวลา, `เลือกช่วง`, สลับลำดับ, ลบ, และอัปโหลดคลิปใหม่ (หรือลากวาง) ได้ระหว่างไลฟ์โดยไม่ขัดจังหวะขั้นที่กำลังออกอากาศ พร้อมยกเลิก/รี-prefetch เด็คสำรองอัตโนมัติ, ตรวจ `expectedIndex` (`409`), และกันลบไฟล์คลิปที่ยังอยู่ในคิว (`409`) · เทสต์ใน `tests/rundown.test.js`
  - **เปิด/ปิดโปรแกรมแบบ CMD** (`start.cmd`, `stop.cmd` ทั้งในโฟลเดอร์โปรเจกต์และในชุด Portable + `data/.runtime.json` เก็บ `pid`/`port` ใน `server/index.js`): เปิดหน้าต่างแยกและปิดอย่างปลอดภัยผ่าน `/api/shutdown` (รองรับ `--force`, ปิดได้แม้พอร์ตขยับเป็น 7778+)
  - **Whole-App Audit**: ตรวจทั้งแอปและแก้ครบ 18 จุดหลัก + 6 จุดย่อย (กัน XSS/validate สีและ id, เคลียร์โฟกัส iOS Safari, SSE reconnect backoff, ตัด MJPEG ตอนรีเซ็ต token, แก้ race ใน Booth/Rundown/Rehearsal/Safe/Devices/SceneAudio) · เพิ่ม regression tests ใน `tests/audit-regressions.test.js`
  - **ปรับ UX มือถือ (ปุ่มเริ่มซ้อม + จอดูไลฟ์) และกันเสียงจอบูธหลุดสองชั้น**: จัดแถวปุ่ม `ดูจอไลฟ์` / `เริ่มซ้อมออกงาน` ให้เต็มแถว `44px`, เพิ่มป้าย `ปิดจอ` + ชื่อฉากบนหน้าจอดูไลฟ์เต็มจอ, แก้การ์ดซ้อมบนมือถือไม่บีบข้อความ + ตัดปุ่มอัดวิดีโอซ้ำ + ปิดช่องลอดใต้แถบล่าง; ฝั่งจอบูธแยกบังคับ `reroute_audio: true`, รัน `boothScreenAudio()` ทุกครั้งที่ต่อ OBS / กดเล่นวน และปิดเสียงที่ `<video muted>` ควบคู่กับ OBS tracks 1–6 = `false`
  - **การทดสอบที่ผ่านแล้ว**: `npm.cmd test` ผ่าน **104 / 104 เทส**, E2E บนตัว build `IconnexLive.exe` 0.8.0 + `stop.cmd` กับ Mock OBS WebSocket v5 ผ่านทุกเคส, ทดสอบ UI ลำดับรายการสด + ปุ่มเริ่มซ้อม/จอดูไลฟ์บนมือถือ (`390×844`) และเดสก์ท็อป (`1280×800`) ใน Chromium จริง 0 console/page error, 0 overflow

## งานที่เหลือ (เรียงตามความสำคัญ)

1. ทดสอบหน้างานกับอุปกรณ์จริงและ OBS จริง: Safe mode, mute, มิเตอร์เสียง, Studio Mode/TAKE, อัดวิดีโอ/สตรีมจริง, โหมดแนวตั้ง 9:16, Replay Buffer, แชตสด YT/FB, กล้องวงกลม OBS คนละเครื่อง, แตก `dist/FD-Expo-2026-IconnexLive-0.8.0-bundle.zip` บนเครื่องอื่น + สแกน QR จากมือถือ (เช็ก Firewall / Wi‑Fi Client Isolation)
2. Code signing สำหรับ `.exe` และ build สำหรับ macOS (ต้องสั่งบน Mac)

## ลิงก์

- ดีไซน์ (Claude Design canvas): https://claude.ai/artifact/7MyEtnCMbKXRekmhugCEqD
- เพจลูกค้า: https://www.facebook.com/IconnexWorld
- ไฟล์โลโก้ต้นฉบับ: `data/brand/logo-full-*.webp`, `logo-blue-bg.jpg`
