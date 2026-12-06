@echo off
chcp 65001 >nul
title AI Board
node "%~dp0viewer.js"
pause
