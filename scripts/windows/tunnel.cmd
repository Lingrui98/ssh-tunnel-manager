@echo off
rem ssh-tunnel-manager Windows CLI wrapper. Keep pure ASCII (cmd.exe parses OEM code page).
rem Usage: tunnel.cmd start | open | run | status | check | restart | stop | logs | ports | add | remove
setlocal
node "%~dp0..\..\tunnel.js" %*
exit /b %ERRORLEVEL%
