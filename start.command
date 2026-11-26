#!/bin/sh
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "ต้องติดตั้ง Node.js 22 ขึ้นไปก่อน: https://nodejs.org"; read _; exit 1; }
[ -d node_modules ] || npm install --omit=dev
node server/index.js
