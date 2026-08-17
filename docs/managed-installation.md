# Managed Desktop installation

The prepared managed bundle lives at `D:\DevCodex Desktop`.

```text
D:\DevCodex Desktop\
├── app-next\
├── runtime\
│   ├── node\
│   └── codex\
├── components\
│   ├── devcodex\
│   ├── tunnel\
│   ├── codex-mobile\
│   └── frpc\
├── data\
│   ├── desktop\
│   ├── devcodex\
│   ├── tunnel\
│   ├── mobile\
│   └── frpc\
├── logs\
├── packages\
├── component-manifest.json
└── managed-layout.json
```

`managed-layout.json` is the activation boundary. While its state is `prepared-not-active`, the existing desktop shortcut, scheduled tasks, and live backend processes remain authoritative.

The next Desktop build discovers this marker from `app-next` and uses only managed paths for Node, Codex CLI, DevCodex, Tunnel Client, Codex Mobile, FRPC, configuration, encrypted Desktop secrets, and logs.

The managed FRPC configuration contains only the `codex-windows` proxy. The unrelated `muzhi-local-web` proxy remains outside Desktop ownership.

Before cutover:

1. Take a consistent snapshot of the active DevCodex state directory.
2. Stop the legacy process chain in reverse dependency order.
3. Start the managed chains and verify all three HTTP readiness endpoints plus the FRPC control connection.
4. Update the desktop shortcut only after managed health passes.
5. Keep legacy files and scheduled tasks available for rollback until a later cleanup window.
