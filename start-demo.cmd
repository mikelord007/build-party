@echo off
rem Starts the shared Build Party demo (game server + tunnel) from this PC.
rem Uses its own data folder (.data\share) so local development data is untouched.
rem Needs SHARE_URL in .env. Stop with Ctrl+C. See docs/running.md, "Share from your PC".
cd /d "%~dp0"
set "DATA_DIR=%~dp0.data\share"
call npx pnpm@10.34.10 share
