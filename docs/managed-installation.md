# Managed Desktop installation

The desktop shortcut opens `D:\DevCodex Desktop\DevCodex.Desktop.exe`.
Building or committing the source checkout does not update this installation.
The sidebar Build label identifies the installed Desktop commit.

- `DevCodex.Desktop.*`: active Desktop files.
- `components/`: installed services and dependencies.
- `runtime/`: Node and Codex executables.
- `data/`: configuration, credentials and conversation state.
- `logs/`: service logs.
- `packages/`: release downloads and archived staging files.
- `backups/`: previous installed files for rollback.
- `component-manifest.json`: installed versions and build metadata.
- `managed-layout.json`: managed root discovery marker.

Finish active tasks and exit Desktop from the tray, then run from the source checkout:

```powershell
pwsh -File scripts/deploy-desktop.ps1 -ReleaseDirectory releases/shared-runtime-20261103
```

The updater backs up Desktop and the DevSpace package, reuses installed
dependencies, and records the deployed build in `component-manifest.json`.
It refuses to update while Desktop or Mobile is running. A surviving DevSpace
listener is stopped only if its PID, start time and executable match Desktop's
process registry. Start the same desktop shortcut after installation.

Rollback: stop Desktop, copy its five files back from the timestamped backup,
move the current DevSpace package aside and restore the backup's `devspace/`
to `components/devcodex/node_modules/@waishnav/devspace`. Configuration and
conversation data stay in `data/` throughout.

`packages/archive/` and source `releases/archive/` retain old downloads and
temporary builds. They consume disk, not ongoing process memory. Remove them
only after choosing which rollback versions to retain.
