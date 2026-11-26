import os from 'node:os';

const SKIP = /vpn|radmin|virtual|vmware|vbox|virtualbox|hyper-v|vethernet|loopback|tailscale|zerotier|hamachi|docker|wsl/i;

/** LAN IPv4 addresses a phone could reach, best guess first. */
export function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (SKIP.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      out.push({ name, ip: a.address });
    }
  }
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
  return out.sort((a, b) => rank(a.ip) - rank(b.ip));
}

export const isLocalHost = (h) => ['127.0.0.1', 'localhost', '::1', '[::1]', ''].includes(String(h || '').trim().toLowerCase());
