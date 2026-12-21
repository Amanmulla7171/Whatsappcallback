@echo off
cd /d "%~dp0"
title Stop CB WhatsApp Gateway + n8n Stack
echo Stopping CB WhatsApp Gateway + n8n containers...
docker compose version >nul 2>&1
if %errorlevel% equ 0 (
    docker compose down
) else (
    docker-compose down
)
pause
