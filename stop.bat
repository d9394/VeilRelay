@echo off
rem VeilRelay 停止脚本：service.pid 优先，其次按端口，最后收尾控制台窗口（均不打印端口号）
rem 端口取自 PORT 环境变量；未设置时使用脚本内置默认值
setlocal
cd /d %~dp0
if not defined PORT set "PORT=7301"
set FOUND=0
if exist data\service.pid (
  for /f %%p in (data\service.pid) do (
    powershell -NoProfile -Command "Stop-Process -Id %%p -Force -ErrorAction SilentlyContinue"
    echo [i] 已停止服务进程（service.pid）
    set FOUND=1
  )
  del data\service.pid >nul 2>&1
)
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%PORT%" ^| findstr "LISTENING"') do (
  powershell -NoProfile -Command "Stop-Process -Id %%p -Force -ErrorAction SilentlyContinue"
  echo [i] 已释放服务端口
  set FOUND=1
)
powershell -NoProfile -Command "Get-Process cmd -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like 'VeilRelay*' } | Stop-Process -Force -ErrorAction SilentlyContinue"
if "%FOUND%"=="0" echo [i] 未发现正在运行的 VeilRelay。
endlocal
