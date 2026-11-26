# Iconnex Live

ระบบกราฟิกและแผงควบคุมสำหรับไลฟ์สดผ่าน OBS ของช่อง Iconnex World (และแบรนด์อื่นแบบ white-label) — จัดหน้าจอไลฟ์ให้ดูเป็นมืออาชีพ แสดงโลโก้ Partner และให้ทีมงานคุมทุกอย่างจากมือถือหรือ iPad ในวงเครือข่ายเดียวกัน

## เครื่องและผู้ใช้

**Station**:
คอมพิวเตอร์หนึ่งเครื่องที่รัน OBS และระบบ Iconnex Live สำหรับไลฟ์หนึ่งครั้ง จะย้ายไปเครื่องไหนก็ได้
_Avoid_: Server, Host, PC

**Operator**:
คนที่คุมไลฟ์ผ่าน Control Panel มีได้หลายคนพร้อมกัน
_Avoid_: Admin, User, Producer

**Control Panel**:
หน้าเว็บที่ Operator เปิดบนมือถือหรือ iPad เพื่อสลับ Scene และคุมทุกอย่างระหว่างไลฟ์
_Avoid_: Dock, Switch dock, Remote (คำว่า "Dock" ใน OBS หมายถึงแผงที่อยู่ในหน้าต่าง OBS เอง)

**Pairing QR**:
QR code ที่แสดงบน Station ใช้สแกนเพื่อเปิด Control Panel ได้ทันที โดยไม่ต้องพิมพ์รหัส
_Avoid_: Login QR

**Access Token**:
กุญแจที่ฝังอยู่ใน Pairing QR ใช้ยืนยันว่าเครื่องนั้นมีสิทธิ์คุมไลฟ์ ถ้ารีเซ็ต token เครื่องที่เคยเชื่อมต่อทุกเครื่องจะหลุดออก
_Avoid_: Password, PIN

## แบรนด์และข้อมูล

**Brand Kit**:
ชุดตัวตนของช่องที่ใช้กับทุก Overlay ได้แก่ ชื่อช่อง โลโก้ สี และช่องทางโซเชียล เปลี่ยนได้โดยไม่ต้องแก้โค้ด
_Avoid_: Theme, Skin

**Show Info**:
ข้อความประจำไลฟ์แต่ละครั้ง ได้แก่ หัวข้อไลฟ์, หัวข้อย่อย, ข้อความระหว่างพัก, Ticker, Promo QR และรายชื่อ Speaker แก้ได้ในแท็บ "ข้อมูลไลฟ์" ของ Control Panel
_Avoid_: Content, Metadata

**Show Package**:
ไฟล์ไฟล์เดียวที่รวม Brand Kit, Partner, Speaker และข้อความทั้งหมด ใช้ย้ายการตั้งค่าไปยัง Station อื่น
_Avoid_: Backup, Profile (คำว่า "Profile" ใน OBS มีความหมายอื่น)

## หน้าจอ

**Scene**:
หน้าจอที่ผู้ชมเห็นในแต่ละช่วงของไลฟ์ มี 6 แบบ ได้แก่ Starting Soon, Main, Talk, Presentation, BRB และ Ending

**Program**:
Scene ที่กำลังออกอากาศจริงอยู่ตอนนี้
_Avoid_: Live scene, Output

**Preview**:
Scene ที่เลือกเตรียมไว้แต่ยังไม่ออกอากาศ ใช้เฉพาะตอนเปิด Studio Mode

**Take**:
คำสั่งส่ง Preview ขึ้นเป็น Program
_Avoid_: Go, Cut, Switch

**Transition**:
ลูกเล่นตอนเปลี่ยนจาก Scene หนึ่งไปอีก Scene หนึ่ง ค่าเริ่มต้นคือ Logo Wipe
_Avoid_: Effect

**Logo Wipe**:
Transition ที่ให้โลโก้ช่องกวาดผ่านจอ แล้วเปลี่ยน Scene ตรงจังหวะกลางแอนิเมชัน

**Overlay**:
กราฟิกชิ้นหนึ่งที่ซ้อนอยู่บนภาพกล้องหรือภาพจอ เช่น โลโก้ช่อง, Live Badge, Partner Bar หรือ Lower Third เปิดปิดแยกกันได้ทีละชิ้น
_Avoid_: Graphic, Layer, Widget

**Live Badge**:
Overlay ป้าย 🔴 LIVE พร้อมนาฬิกา อยู่ที่มุมบนขวาของจอ

**Guest Slot**:
ช่องภาพหนึ่งช่องใน Scene Talk ใส่ได้ทั้งกล้องในเครื่องหรือแขกที่อยู่ไกลผ่านลิงก์ URL
_Avoid_: Box, Window

## พันธมิตร

**Partner**:
แบรนด์หรือธุรกิจที่เป็นพันธมิตรของช่องและได้แสดงโลโก้บนจอ มี 2 ระดับคือ Main Partner และ Partner ทั่วไป
_Avoid_: Sponsor, Advertiser, ผู้สนับสนุน

**Main Partner**:
Partner ระดับสูงสุด โลโก้จะใหญ่ที่สุด ขึ้นใน Partner Card และเด่นที่สุดในหน้า Ending

**Partner Bar**:
แถบล่างสุดของจอที่มีโลโก้ Partner เลื่อนต่อเนื่องไปเรื่อยๆ มีป้ายกำกับ "Our Partners · พันธมิตรของเรา"
_Avoid_: Ticker, Marquee, Footer

**Partner Card**:
การ์ดที่มุมล่างขวาของจอ สลับโชว์โลโก้ Partner ทีละตัว ใช้แทน Partner Bar ได้

## ข้อความบนจอ

**Lower Third**:
ป้ายชื่อและตำแหน่งของผู้พูด ขึ้นมาที่ด้านล่างซ้ายของจอแล้วซ่อนเอง
_Avoid_: Name tag, Caption, Title bar

**Speaker**:
ผู้พูดที่บันทึกชื่อและตำแหน่งไว้ล่วงหน้า เพื่อให้เรียก Lower Third ขึ้นได้ด้วยการแตะครั้งเดียว
_Avoid_: Guest, Host (ใช้ Speaker คำเดียวไม่ว่าจะเป็นพิธีกรหรือแขก)

**Ticker**:
ข้อความที่วิ่งผ่านจอ แก้ได้สดระหว่างไลฟ์
_Avoid_: Crawl, Running text (และอย่าสับสนกับ Partner Bar)

**Promo QR**:
Overlay ที่เป็น QR code สำหรับโปรโมต เช่น LINE OA หรือลิงก์สมัคร เปิดขึ้นที่มุมจอได้ใน Scene ไหนก็ได้
_Avoid_: Pairing QR (เป็นคนละอันกัน ผู้ชมเห็น Promo QR แต่ไม่เคยเห็น Pairing QR)

**Countdown**:
ตัวนับถอยหลังที่แสดงใน Scene Starting Soon และ BRB

## ความปลอดภัยระหว่างไลฟ์

**Pre-flight Check**:
รายการตรวจความพร้อมก่อนเริ่มไลฟ์ ได้แก่ การเชื่อมต่อ OBS, ภาพกล้อง, สัญญาณไมค์, การตั้งค่าบริการสตรีม และพื้นที่ดิสก์ ข้อไหนไม่ผ่านจะเตือน แต่ไม่ห้ามเริ่มไลฟ์

**Hold-to-Confirm**:
การกดค้าง 1.5 วินาทีเพื่อยืนยันคำสั่งที่ย้อนกลับไม่ได้ ได้แก่ GO LIVE, END LIVE และหยุดอัด

**Safe Mode**:
สถานะฉุกเฉินที่ตัดไปหน้า BRB ทันทีและปิดเสียงไมค์ทุกตัว เมื่อออกจาก Safe Mode จะกลับไป Scene เดิมและเปิดไมค์คืน
_Avoid_: Panic, Emergency
