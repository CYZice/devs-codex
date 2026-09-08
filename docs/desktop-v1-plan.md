# DevCodex Desktop V1

## Confirmed runtime contract (2026-08-15)

| Component | Direct launch | Configuration | Readiness / status |
| --- | --- | --- | --- |
| DevCodex | `node dist/cli.js serve` in this checkout | `%USERPROFILE%\.devspace\config.json` and `auth.json`; fixed `127.0.0.1:7676`, readonly tools, Mobile bridge `127.0.0.1:5900` | `GET http://127.0.0.1:7676/healthz` |
| Secure MCP Tunnel | `tunnel-client.exe run` v0.0.11 | Existing local tunnel directory containing tunnel ID and Runtime API Key; target `127.0.0.1:7676/mcp`; MCP connection max TTL remains `24h` | `GET http://127.0.0.1:8080/readyz` |
| Codex Mobile | `node codex-mobile/dist-cli/index.js --host 127.0.0.1 --port 5900 --strict-port --no-tunnel --no-open --no-login --password ...` | Password is imported once from the existing `CodexRemote` secret and then stored with Windows DPAPI | `GET http://127.0.0.1:5900/healthz` |
| FRPC | `frpc.exe -c C:\ProgramData\frp-codex\frpc.toml` | Existing TOML; `codex-windows` maps `127.0.0.1:5900` to remote port `15900` | Running process plus established FRPS control connection |

The current `frpc.toml` also carries the unrelated `muzhi-local-web` proxy. V1 preserves that file and process unchanged; stopping FRPC therefore stops every proxy in that shared process. Splitting that unrelated proxy is deliberately outside Desktop V1.

## Existing supervisors to retire at takeover

- `CodexApp Remote`: logon task running a PowerShell infinite restart loop for port 5900.
- `FRP Client for Codex`: boot task running FRPC as SYSTEM.
- `Muzhi FRP Client`: duplicate logon task pointing to the same FRPC configuration (currently not running).
- The DevCodex + Tunnel PowerShell scripts remain only as development/recovery entry points and must not run alongside Desktop ownership.

Desktop takeover is complete only after the duplicate Mobile/FRPC tasks are disabled and the four processes have been restarted under Desktop ownership.

## V1 implementation

1. A .NET 8 WPF tray process owns four direct child processes through four small adapters.
2. The two chains start concurrently: DevCodex then Tunnel; Mobile then FRPC. Stop order is reversed.
3. Startup readiness checks run every 750 ms for a bounded period. Stable health checks run every 10 seconds and never issue MCP or Codex business calls. Tunnel health also requires a successful control-plane poll within the last five minutes.
4. Unhealthy managed processes restart automatically after three failed checks. Tunnel recovery restarts the tunnel twice, then escalates to the DevCodex + Tunnel chain with retry backoff capped at 15 minutes.
5. Settings write the existing backend configuration files. Desktop-only secrets use current-user Windows DPAPI; secrets are never written to controller logs or shown by default.
6. Logs rotate at 5 MB with three retained files; the log window reads only the latest 400 lines.
