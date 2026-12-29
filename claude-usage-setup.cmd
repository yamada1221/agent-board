@echo off
chcp 65001 >nul
node "%~dp0usage-dashboard\claude-setup.js" --apply
pause
