// Builds the portable app: dist/IconnexLive/ (+ .zip) with a single executable.
// Run on the OS you are building for:  npm run build
//   Windows → IconnexLive.exe     macOS → IconnexLive (run on a Mac)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { brandExe } from './brand-exe.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST = path.join(ROOT, 'dist');
const PORTABLE = path.join(DIST, 'IconnexLive');
const isWin = process.platform === 'win32';
const exeName = isWin ? 'IconnexLive.exe' : 'IconnexLive';
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const step = (m) => console.log('•', m);

if (!process.allowedNodeEnvironmentFlags.has('--build-sea') && !execFileSync(process.execPath, ['--help'], { encoding: 'utf8' }).includes('--build-sea')) {
  throw new Error('ใช้ Node.js ที่รองรับ --build-sea เพื่อสร้างไฟล์ Portable');
}
fs.mkdirSync(DIST, { recursive: true });
const WORK = fs.mkdtempSync(path.join(DIST, '.ix-build-'));

try {
  await packagePortable(WORK);
} finally {
  if (path.dirname(WORK) === DIST && path.basename(WORK).startsWith('.ix-build-')) {
    fs.rmSync(WORK, { recursive: true, force: true });
  }
}

async function packagePortable(work) {
  const OUT = path.join(work, 'IconnexLive');
  fs.mkdirSync(OUT);
  step('รวมโค้ดเซิร์ฟเวอร์เป็นไฟล์เดียว');
  await build({
    entryPoints: [path.join(ROOT, 'server/index.js')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile: path.join(work, 'server.cjs'),
    logLevel: 'warning',
    // import.meta.url is only used outside the exe (see store.js)
    logOverride: { 'empty-import-meta': 'silent' }
  });

  step(`สร้าง ${exeName}`);
  const seaConfig = {
    main: path.join(work, 'server.cjs'),
    output: path.join(OUT, exeName),
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    useSnapshot: false
  };
  fs.writeFileSync(path.join(work, 'sea.json'), JSON.stringify(seaConfig, null, 2));
  execFileSync(process.execPath, ['--build-sea', path.join(work, 'sea.json')], { stdio: 'inherit' });
  if (isWin) {
    step('ใส่ไอคอนและชื่อโปรแกรมใน .exe');
    brandExe(path.join(OUT, exeName), pkg.version);
  }
  if (!isWin) fs.chmodSync(path.join(OUT, exeName), 0o755);
  if (process.platform === 'darwin') {
    try { execFileSync('codesign', ['--sign', '-', '--force', path.join(OUT, exeName)]); } catch {}
  }

  step('คัดลอกหน้าเว็บ ฟอนต์ และโลโก้');
  fs.cpSync(path.join(ROOT, 'public'), path.join(OUT, 'public'), { recursive: true });
  const fontsCss = fs.readFileSync(path.join(ROOT, 'public/shared/fonts.css'), 'utf8');
  const fontFiles = [...fontsCss.matchAll(/\/fonts\/([\w.-]+\.woff2)/g)].map((m) => m[1]);
  const fontSrc = ['@fontsource/inter/files', '@fontsource/ibm-plex-sans-thai/files'].map((d) => path.join(ROOT, 'node_modules', d));
  fs.mkdirSync(path.join(OUT, 'public/fonts'), { recursive: true });
  for (const f of new Set(fontFiles)) {
    const src = fontSrc.map((d) => path.join(d, f)).find((p) => fs.existsSync(p));
    if (!src) throw new Error('ไม่พบฟอนต์ ' + f);
    fs.copyFileSync(src, path.join(OUT, 'public/fonts', f));
  }
  fs.mkdirSync(path.join(OUT, 'data/brand'), { recursive: true });
  for (const f of fs.readdirSync(path.join(ROOT, 'data/brand'))) {
    if (/^(mark|wordmark)-(white|blue)\.png$/.test(f)) fs.copyFileSync(path.join(ROOT, 'data/brand', f), path.join(OUT, 'data/brand', f));
  }
  fs.mkdirSync(path.join(OUT, 'data/music'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'data/music/ใส่เพลงรอที่นี่.txt'), 'วางไฟล์เพลงรอ (mp3, m4a, wav) 1 ไฟล์ในโฟลเดอร์นี้ แล้วกด "ติดตั้งใหม่ / ซ่อม Scene" ใน Control Panel\n');

  fs.writeFileSync(path.join(OUT, 'วิธีใช้.txt'), [
    `Iconnex Live ${pkg.version}`,
    '',
    `1. ดับเบิลคลิก ${exeName}`,
    isWin ? '   ถ้า Windows ขึ้น "Windows protected your PC" ให้กด More info → Run anyway (ครั้งแรกครั้งเดียว)' : '   ถ้า Mac ไม่ยอมเปิด: คลิกขวา → Open → Open (ครั้งแรกครั้งเดียว)',
    '   ถ้า Windows ถามเรื่อง Firewall ให้กด Allow (Private networks) เพื่อให้มือถือเชื่อมต่อได้',
    '2. เบราว์เซอร์จะเปิด Control Panel ให้เอง ไปที่แท็บ "ตั้งค่า"',
    '3. ใน OBS: Tools → WebSocket Server Settings → ติ๊ก Enable WebSocket server → Show Connect Info → คัดลอกรหัสผ่าน',
    '4. ใส่รหัสผ่านใน Control Panel → บันทึกและเชื่อมต่อ → ติดตั้ง Scene',
    '5. เลือกกล้อง/จอ/ไมค์ → บันทึกอุปกรณ์ → ติดตั้งใหม่ / ซ่อม Scene',
    '6. สแกน Pairing QR ด้วยมือถือหรือ iPad ที่ต่อ Wi-Fi วงเดียวกัน',
    '',
    'คู่มือฉบับเต็ม: กดปุ่ม "คู่มือ" ใน Control Panel (หรือเปิด http://localhost:7777/guide/ ขณะโปรแกรมเปิดอยู่)',
    'ปิดหน้าต่างดำ = ปิดระบบ (ปิด OBS ได้ Control Panel ยังใช้ได้ และต่อ OBS กลับเองเมื่อเปิดใหม่)',
    `อยากเปิด Control Panel อีกครั้ง: ดับเบิลคลิก ${exeName} ซ้ำได้เลย ระบบจะเปิด Panel ของตัวที่รันอยู่ให้ ไม่เปิดซ้อน`,
    'หรือบุ๊กมาร์ก http://localhost:7777/panel/ ไว้ในเบราว์เซอร์ที่เคยเปิดแล้ว',
    'ข้อมูลทั้งหมดอยู่ในโฟลเดอร์ data (ห้ามแชร์ data/station.json เพราะมีรหัสผ่าน OBS)',
    'คลิปใหญ่: วางไฟล์ไว้ใน data/import-clips แล้วกด "ดึงคลิปจากโฟลเดอร์" ในหน้าข้อมูลไลฟ์',
    ''
  ].join(isWin ? '\r\n' : '\n'));

  step('บีบเป็นไฟล์ zip');
  const filename = `IconnexLive-${pkg.version}-${isWin ? 'windows' : process.platform === 'darwin' ? 'mac' : process.platform}.zip`;
  const stagingZip = path.join(work, filename);
  if (isWin) {
    const pack = 'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:IX_PACKAGE_SOURCE, $env:IX_PACKAGE_ARCHIVE, [System.IO.Compression.CompressionLevel]::Optimal, $true, [System.Text.Encoding]::UTF8)';
    execFileSync('powershell.exe', ['-NoProfile', '-Command', pack], {
      env: { ...process.env, IX_PACKAGE_SOURCE: OUT, IX_PACKAGE_ARCHIVE: stagingZip }, stdio: 'inherit'
    });
  } else if (process.platform === 'darwin') {
    execFileSync('ditto', ['-c', '-k', '--keepParent', OUT, stagingZip]);
  } else {
    execFileSync('zip', ['-qr', stagingZip, 'IconnexLive'], { cwd: work });
  }
  const zip = path.join(DIST, filename);
  fs.renameSync(stagingZip, zip);
  const refreshed = updatePortable(OUT);
  const mb = (fs.statSync(zip).size / 1e6).toFixed(0);
  console.log(`\nเสร็จแล้ว\n  ${refreshed ? `โฟลเดอร์: ${PORTABLE}\n  ` : ''}ไฟล์ zip: ${zip} (${mb} MB)`);
}

function updatePortable(staged) {
  if (!fs.existsSync(PORTABLE)) {
    fs.renameSync(staged, PORTABLE);
    return true;
  }
  try {
    fs.renameSync(path.join(staged, exeName), path.join(PORTABLE, exeName));
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
    console.warn(`ZIP พร้อมใช้แล้ว · ปิด ${exeName} ก่อนอัปเดตโฟลเดอร์ ${PORTABLE}`);
    return false;
  }
  fs.cpSync(path.join(staged, 'public'), path.join(PORTABLE, 'public'), { recursive: true });
  fs.cpSync(path.join(staged, 'data'), path.join(PORTABLE, 'data'), { recursive: true, force: false });
  fs.copyFileSync(path.join(staged, 'วิธีใช้.txt'), path.join(PORTABLE, 'วิธีใช้.txt'));
  return true;
}
