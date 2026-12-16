@echo off
cd /d "%~dp0"
title CB WhatsApp Automation Stack
echo ============================================================
echo   CB WhatsApp Automation (Postgres + Gateway + n8n + UI)
echo ============================================================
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
    echo [SUCCESS] All containers are starting on cb_automation_net!
    echo   Client Portal & QR Signup : http://localhost:8080
    echo   WhatsApp Gateway Admin    : http://localhost:3000
    echo   n8n Workflow Engine       : http://localhost:5678
    echo.
    echo First start initializes Postgres & imports CB-01..CB-05 (~20s).
    timeout /t 5 >nul
    start http://localhost:8080
    pause
) else (
    echo.
    echo [ERROR] Failed to start containers. Check if ports 8080, 3000, or 5678 are busy in .env.
    pause
)
