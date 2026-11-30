@echo off
rem VeilRelay 启动脚本：新开一个控制台窗口运行服务，关窗即停
rem 该窗口会实时打印服务日志（VEIL_LOG_CONSOLE=1）；文件日志仍然写入 data\veil.log
rem 端口取自 PORT 环境变量；未设置时使用脚本内置默认值，脚本不打印端口号
cd /d %~dp0
setlocal
if not defined PORT set "PORT=7301"
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if %errorlevel%==0 (
  echo [!] 服务已在运行（服务端口已被监听），如需重启请先运行 stop.bat
  pause
  exit /b 1
)
rem 边缘入口：7301 = Cloudflare Tunnel（按 CF-Connecting-IP 取真实 IP）；7391 = frp（终结器注入）
set "VEIL_EDGE_PROFILE=cloudflare"
set "VEIL_EXTRA_LISTENERS=frp-proxy@127.0.0.1:7391"
rem 前台窗口启动：日志同时打印到该窗口；chcp 65001 让窗口按 UTF-8 显示，避免中文乱码
set "VEIL_LOG_CONSOLE=1"
start "VeilRelay" cmd /k "chcp 65001 >nul && title VeilRelay && node server.js"
echo [i] VeilRelay 已在新窗口启动（关闭该窗口即停止服务，窗口内实时打印日志）。
echo     端口可用 PORT 环境变量指定；静默启动请双击 start-silent.vbs；停止请运行 stop.bat。
endlocal