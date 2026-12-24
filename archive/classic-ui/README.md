# Archived Classic UI

This directory preserves the legacy terminal-first Classic UI (`index.html`, `app.js`, `styles.css`, `mobile.css`, and Classic-only UI modules) archived during ConclaveHub v2 unification.

## Why Archived

ConclaveHub now ships as **one unified workspace UI** under `src/web/public/conclavehub/` (with a standalone zero-Classic-dependency interactive terminal shell at `src/web/public/conclavehub/terminal.html` for `/session/:id`, and `/index.html` redirecting to `/`).

All active capabilities that previously lived only in Classic UI have been natively re-integrated into ConclaveHub:
- Automations / Cron jobs (`Settings → Automations`)
- External Channels: Discord, Telegram, Webhooks (`Settings → Channels`)
- MCP Catalog, Cross-CLI MCP Sync, Remote HTTP MCP & IDE ACP (`Settings → MCP & IDEs`)
- Local Model Hardware Advisor (`Settings → Models`)
- System Health & Doctor diagnostics (`Settings → System health`)
- Parallel Git Worktree Diff/Merge & Verification Command Recipes (`Workspace → Settings`)
- Interactive agent & worker terminals (`/session/:id` via `conclavehub/terminal.html` + `/ws/sessions/:id/terminal`)

Do not import or serve files from `archive/classic-ui/` in active runtime code.
