@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title AI Office 2.0 - All-in-One Launcher
cd /d "%~dp0"

echo ============================================================
echo   AI Office 2.0 - Khoi dong ^& Kiem tra toan bo dich vu
echo ============================================================
echo.

:: 1. Check Node.js
where node >nul 2>nul || (
  echo [LOI] Chua cai Node.js ^>= 22.13 LTS. Tai tai https://nodejs.org
  pause
  exit /b 1
)
for /f "delims=" %%v in ('node -v') do echo [OK]   Node.js %%v

:: 2. Ensure .env & node_modules
if not exist ".env" (
  if exist ".env.example" (
    copy /y ".env.example" ".env" >nul
    echo [INFO] Da tao file .env tu .env.example
  )
)

if not exist "node_modules" (
  echo [INFO] Dang cai thu vien lan dau ^(npm install^)...
  call npm install || (pause & exit /b 1)
)

:: Read selected non-secret settings from .env (safe defaults for 8GB VRAM / 16GB RAM)
set "PORT=4800"
set "ALLOW_TAILSCALE="
set "HAS_DASH_PASS=0"
set "LM_STUDIO_AUTOLOAD_MODEL="
set "LM_STUDIO_CONTEXT_LENGTH=12288"
set "LM_STUDIO_ON_DEMAND=0"

if exist ".env" (
  for /f "usebackq tokens=1,* delims==" %%a in (".env") do (
    set "K=%%a"
    set "V=%%b"
    if /i "!K!"=="PORT" if not "!V!"=="" set "PORT=!V!"
    if /i "!K!"=="ALLOW_TAILSCALE" set "ALLOW_TAILSCALE=!V!"
    if /i "!K!"=="DASHBOARD_PASSWORD" if not "!V!"=="" set "HAS_DASH_PASS=1"
    if /i "!K!"=="LM_STUDIO_AUTOLOAD_MODEL" if not "!V!"=="" set "LM_STUDIO_AUTOLOAD_MODEL=!V!"
    if /i "!K!"=="LM_STUDIO_CONTEXT_LENGTH" if not "!V!"=="" set "LM_STUDIO_CONTEXT_LENGTH=!V!"
    if /i "!K!"=="LM_STUDIO_ON_DEMAND" if not "!V!"=="" set "LM_STUDIO_ON_DEMAND=!V!"
  )
)

:: 3. Check & Start LM Studio local server (port 1234)
echo.
echo [1/4] Kiem tra LM Studio Local Server ^(port 1234^)...
set "LMS_BIN="
where lms >nul 2>nul && set "LMS_BIN=lms"
if not defined LMS_BIN if exist "%USERPROFILE%\.lmstudio\bin\lms.exe" set "LMS_BIN=%USERPROFILE%\.lmstudio\bin\lms.exe"
if not defined LMS_BIN if exist "%USERPROFILE%\.cache\lm-studio\bin\lms.exe" set "LMS_BIN=%USERPROFILE%\.cache\lm-studio\bin\lms.exe"

curl.exe -sf --max-time 2 http://127.0.0.1:1234/v1/models >nul 2>nul
if !errorlevel! equ 0 (
  echo [OK]   LM Studio Server dang chay tai http://127.0.0.1:1234/v1
) else (
  if defined LMS_BIN (
    echo [INFO] Dang khoi dong LM Studio daemon ^& server qua lms CLI...
    call "!LMS_BIN!" daemon up >nul 2>nul
    call "!LMS_BIN!" server start --port 1234 >nul 2>nul
    timeout /t 2 /nobreak >nul
  ) else if exist "%LOCALAPPDATA%\Programs\LM Studio\LM Studio.exe" (
    echo [INFO] Dang mo ung dung LM Studio...
    start "" "%LOCALAPPDATA%\Programs\LM Studio\LM Studio.exe"
    timeout /t 5 /nobreak >nul
  ) else (
    echo [WARN] Khong tim thay lms CLI hoac LM Studio.exe - bo qua local model.
  )

  curl.exe -sf --max-time 2 http://127.0.0.1:1234/v1/models >nul 2>nul
  if !errorlevel! equ 0 (
    echo [OK]   LM Studio Server da san sang ^(http://127.0.0.1:1234/v1^)
  ) else (
    echo [WARN] LM Studio Server chua mo port 1234 ^(hay bat Local Server trong LM Studio neu can dung model local^).
  )
)

:: Smart auto-load model via lms CLI (skipped when LM_STUDIO_ON_DEMAND=1 so full GPU VRAM stays free until needed)
if defined LMS_BIN (
  if /i "!LM_STUDIO_ON_DEMAND!"=="1" (
    echo [OK]   LM Studio che do On-Demand VRAM ^(chi nap model khi creative/researcher co viec, giu tron VRAM cho Unity^).
  ) else if /i "!LM_STUDIO_ON_DEMAND!"=="true" (
    echo [OK]   LM Studio che do On-Demand VRAM ^(chi nap model khi creative/researcher co viec, giu tron VRAM cho Unity^).
  ) else if defined LM_STUDIO_AUTOLOAD_MODEL (
    call "!LMS_BIN!" ps 2>nul | findstr /i /c:"!LM_STUDIO_AUTOLOAD_MODEL!" >nul 2>nul
    if !errorlevel! neq 0 (
      echo [INFO] Dang nap model: !LM_STUDIO_AUTOLOAD_MODEL! ^(ctx=!LM_STUDIO_CONTEXT_LENGTH!^)...
      call "!LMS_BIN!" load "!LM_STUDIO_AUTOLOAD_MODEL!" --context-length !LM_STUDIO_CONTEXT_LENGTH! --gpu max -y
    ) else (
      echo [OK]   Model !LM_STUDIO_AUTOLOAD_MODEL! da nap san.
    )
  ) else (
    :: Auto-pick best coding/tool model for 8GB VRAM if nothing is loaded yet
    call "!LMS_BIN!" ps 2>nul | findstr /i "No models" >nul 2>nul
    if !errorlevel! equ 0 (
      set "PICKED_MODEL="
      for %%m in (qwen2.5-coder-7b-instruct qwen2.5-coder-7b qwen3-8b qwen3.5-9b-uncensored-hauhaucs-aggressive gemma-4-e4b-uncensored-hauhaucs-aggressive) do (
        if not defined PICKED_MODEL (
          call "!LMS_BIN!" ls 2>nul | findstr /i /c:"%%m" >nul 2>nul && set "PICKED_MODEL=%%m"
        )
      )
      if defined PICKED_MODEL (
        echo [INFO] Tu dong nap model toi uu 8GB VRAM: !PICKED_MODEL! ^(ctx=!LM_STUDIO_CONTEXT_LENGTH!^)...
        call "!LMS_BIN!" load "!PICKED_MODEL!" --context-length !LM_STUDIO_CONTEXT_LENGTH! --gpu max -y
      ) else (
        echo [INFO] Chua co model nao duoc nap tu dong ^(co the nap thu cong trong LM Studio^).
      )
    ) else (
      echo [OK]   LM Studio da co model nap san trong bo nho.
    )
  )
)

:: 4. Check Codex CLI & GitHub CLI
echo.
echo [2/4] Kiem tra Codex CLI ^& GitHub CLI...
where codex >nul 2>nul
if !errorlevel! equ 0 (
  for /f "delims=" %%c in ('codex --version 2^>nul') do echo [OK]   Codex CLI: %%c
) else (
  echo [WARN] Chua thay Codex CLI trong PATH.
)

gh auth status >nul 2>nul
if !errorlevel! equ 0 (
  echo [OK]   GitHub CLI ^(gh^): da xac thuc
) else (
  echo [WARN] GitHub CLI ^(gh^) chua dang nhap ^(chay: gh auth login^).
)

:: 5. Check & Start Tailscale Serve (port 8444 tailnet-only for Dashboard, preserving port 443 Funnel for /mcp/)
echo.
echo [3/4] Kiem tra Tailscale ^& bat HTTPS tu xa...
where tailscale >nul 2>nul
if !errorlevel! equ 0 (
  tailscale status >nul 2>nul
  if !errorlevel! equ 0 (
    tailscale serve --bg --https=8444 !PORT! >nul 2>nul
    echo [OK]   Tailscale da ket noi ^& tro Dashboard HTTPS :8444 -^> http://127.0.0.1:!PORT! ^(giu nguyen Funnel 443 /mcp/^)
    for /f "delims=" %%t in ('tailscale serve status 2^>nul ^| findstr /i "https://"') do echo        URL: %%t
    if /i not "!ALLOW_TAILSCALE!"=="1" if /i not "!ALLOW_TAILSCALE!"=="true" (
      echo [WARN] .env chua co ALLOW_TAILSCALE=1 ^(truy cap tu xa co the bi 403^).
    )
    if "!HAS_DASH_PASS!"=="0" (
      echo [WARN] .env chua dat DASHBOARD_PASSWORD ^(nen dat mat khau khi dung Tailscale^).
    )
  ) else (
    echo [WARN] Tailscale chua ket noi. Hay mo app Tailscale va Connect roi chay lai.
  )
) else (
  echo [INFO] Chua cai Tailscale CLI - chi chay cuc bo tren http://localhost:!PORT!.
)

:: 6. Start AI Office 2.0
echo.
echo [4/4] Khoi dong AI Office 2.0 Dashboard tai http://localhost:!PORT! ...
echo ============================================================
start "" cmd /c "timeout /t 3 /nobreak >nul & start http://localhost:!PORT!"
call npm start
if !errorlevel! equ 3 (
  echo [INFO] Cong !PORT! da dang chay san. Dang mo trinh duyet...
  start http://localhost:!PORT!
  timeout /t 4 >nul
  exit /b 0
)
echo.
echo AI Office 2.0 da dung. Nhan phim bat ky de dong cua so nay.
pause
