@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Petrichor - Remote MCP Bridge (Tailscale Funnel)
call npm run mcp-funnel
echo.
pause
