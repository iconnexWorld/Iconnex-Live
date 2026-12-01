// Swap Node's icon and file details in a Windows .exe for Iconnex Live's
// (Explorer, taskbar, "Properties → Details"). Usage: node scripts/brand-exe.mjs <file.exe> [version]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ResEdit from 'resedit';

const ICON = fileURLToPath(new URL('IconnexLive.ico', import.meta.url));

export function brandExe(file, version) {
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);
  const icon = ResEdit.Data.IconFile.from(fs.readFileSync(ICON));
  const group = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)[0];
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group?.id ?? 1, group?.lang ?? 1033, icon.icons.map((i) => i.data));
  const [info] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (info && version) {
    const [major, minor, patch] = version.split('.').map(Number);
    info.setFileVersion(major, minor, patch, 0);
    info.setProductVersion(major, minor, patch, 0);
    for (const lang of info.getAllLanguagesForStringValues()) {
      info.setStringValues(lang, {
        FileDescription: 'Iconnex Live', ProductName: 'Iconnex Live', CompanyName: 'Iconnex World',
        OriginalFilename: path.basename(file), InternalName: 'IconnexLive', FileVersion: version, ProductVersion: version, LegalCopyright: ''
      });
    }
    info.outputToResourceEntries(res.entries);
  }
  res.outputResource(exe);
  fs.writeFileSync(file, Buffer.from(exe.generate()));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) brandExe(process.argv[2], process.argv[3]);
