@echo off
REM ============================================================
REM  Hypertension Digital Twin - Windows 10 启动脚本
REM  用法：双击本文件，或在命令行执行 start.bat
REM  指定端口：set PORT=8080 && start.bat
REM  密钥：在 .env 文件中配置 DEEPSEEK_API_KEY（参考 .env.example）
REM ============================================================
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本：https://nodejs.org/
  pause
  exit /b 1
)

if not exist ".env" (
  echo [提示] 未找到 .env，将使用环境变量 DEEPSEEK_API_KEY（如未设置则进入本地规则模式）
)

echo 正在启动服务（HTTPS）...
node server.js

echo.
echo 服务已停止。
pause
