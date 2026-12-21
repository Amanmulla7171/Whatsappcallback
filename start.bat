@echo off
cd /d "%~dp0"
title CB WhatsApp Gateway + n8n Stack
echo ========================================================
echo   CB WhatsApp Gateway (Baileys QR) + n8n - Starting...
echo ========================================================
echo.

docker info >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Docker Desktop is not running. Please start Docker Desktop first.
    pause
    exit /b 1
)

if not exist ".env" (
    copy ".env.example" ".env" >nul
)

docker compose version >nul 2>&1
if %errorlevel% equ 0 (
    docker compose up -d --build
) else (
    docker-compose up -d --build
)

if %errorlevel% equ 0 (
    echo.
    echo [SUCCESS] Stack is running!
    echo   WhatsApp QR & Control Panel : http://localhost:3000
    echo   n8n Automation UI           : http://localhost:5678
    echo.
    timeout /t 3 >nul
    start http://localhost:3000
    pause
) else (
    echo.
    echo [ERROR] Failed to start containers. Check if ports 3000 or 5678 are already in use.
    pause
)
