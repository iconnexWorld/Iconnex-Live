@echo off
chcp 65001 >nul
title Iconnex Live - Build
cd /d "%~dp0"
where node >nul 2>nul || (echo Need Node.js 22+ : https://nodejs.org & pause & exit /b 1)
if not exist node_modules call npm.cmd install
node scripts/build.mjs
echo.
pause
