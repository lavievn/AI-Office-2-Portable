@echo off
chcp 65001 >nul
cd /d "%~dp0"
title AI Office 2.0 - Remote MCP Bridge (Tailscale Funnel)
call npm run mcp-funnel
echo.
pause
