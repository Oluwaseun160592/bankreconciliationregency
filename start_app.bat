@echo off
title SmartBank Reconciliation System
echo ========================================================
echo Starting SmartBank Reconciliation System...
echo ERP: Infoware ERP ^| Bank: GTBank (GAPS & Mobile)
echo ========================================================
echo.
start http://localhost:4000
node server/index.js
pause
