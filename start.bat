@echo off
chcp 65001 >nul
title XSMB Analytics & Probabilistic Predictor
echo ========================================================
echo   KHOI DONG HE THONG THONG KE ^& DU DOAN XO SO MIEN BAC
echo   Truy cap trinh duyet tai: http://localhost:3000
echo ========================================================
start "" http://localhost:3000
node server.js
pause
