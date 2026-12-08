# Sapo Direct Print Agent 2.3.2 (Windows)

See `../PRINT-AGENT-HUONG-DAN.md` for full setup.

Quick start:
1. Install Node.js 22+.
2. Run `setup.ps1` in PowerShell to create `config.json` and install all required libraries.
3. Run `run-agent.bat`. It automatically installs `ws`, `@napi-rs/canvas` and `pdfjs-dist` if missing, then starts the Agent.
4. For silent startup, use `start-agent-hidden.vbs`.

The agent preloads the PDF renderer at startup and transfers original Sapo PDFs in binary WebSocket frames (no Base64 expansion). It auto-installs all required dependencies when launched with `run-agent.bat` or `start-agent-hidden.vbs`. It has no print queue. Keep the Agent running while you need to print. First startup may take longer while npm downloads the PDF renderer dependencies.
