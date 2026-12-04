@echo off
rem pi-transcript — Windows launcher for pi-transcript.mjs (see ../README.md, "Install").
rem
rem %~dp0 is the directory of THIS .cmd, with a trailing backslash. That is why the shim belongs
rem beside the .mjs and the repo's bin\ goes on PATH: a symlink or hardlink copied elsewhere would
rem make %~dp0 point at the link, not at the code. Node needs no shebang handling, and .cmd is what
rem cmd.exe will run from PATH — an extensionless file will not execute there.
node "%~dp0pi-transcript.mjs" %*
