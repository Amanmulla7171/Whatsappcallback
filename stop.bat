@echo off
cd /d "%~dp0"
title Stop CB WhatsApp Automation Stack
echo Stopping CB WhatsApp Automation containers...
docker compose version >nul 2>&1
if %errorlevel% equ 0 (
    docker compose down
) else (
    docker-compose down
)
pause
