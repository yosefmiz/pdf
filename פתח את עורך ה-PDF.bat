@echo off
rem Opens the PDF editor in its own window (Microsoft Edge "app" mode).
rem Everything runs locally - no internet connection is needed.
set "APP=%~dp0index.html"
set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if exist "%EDGE%" (
  start "" "%EDGE%" --app="file:///%APP%"
) else (
  start "" "%APP%"
)
