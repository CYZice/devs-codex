# DevCodex lightweight interface

The supervisor manages DevSpace, Secure MCP Tunnel, Pocket and FRPC. Desktop
starts DevSpace, Pocket and FRPC by default; the remote MCP tunnel stays off
until requested. Settings → Secure MCP Tunnel → **Start MCP tunnel with Desktop**
opts into automatic tunnel startup on the next launch. FRPC remains the separate
Mobile relay and can also carry other configured sites.

Each component has compact start, stop and restart icons. The tray's **MCP tunnel**
menu provides start/stop without opening Settings. Stopping the MCP tunnel leaves
Mobile and FRPC running. Stopping a backend first stops its dependent tunnel.
Health recovery and Restart All preserve the requested component selection;
opening Desktop again only shows the window. **Start All** explicitly enables
all four components, including the MCP tunnel.

The tunnel client's embedded Codex assistant can create its own App Server when
the tunnel runs. The installed binary exposes no supported disable flag for that
assistant. Keeping the tunnel off avoids its whole process tree; reusing Mobile
for DevSpace agents does not remove the tunnel's embedded assistant.

Codex subagents now reuse Pocket's App Server through the existing loopback API.
Their local clients start on demand and expire after two idle minutes; the agent
daemon then exits when otherwise idle. Pi file tools continue to execute directly.

The tray has **Open Pocket** and **Release Pocket interface (keep background)**. Open Pocket creates an independent Chrome/Edge app window. The page presents a temporary unique title, then the controller claims its HWND, browser PID/start time and a window ownership property. The title returns to normal after the claim. Release asks the page to save its composer and browsing state; only its successful, matching acknowledgment permits closing the owned HWND. There is no browser/process termination and no automatic release in this version.

Reopen restores the route, draft and message anchor. Fresh-page recovery uses the existing state snapshot path; it does not assume the previous page's in-memory replay cursor survived closing. Recording/transcription, unfinished uploads/submissions, dialogs, review/settings surfaces and storage failures prevent release. A manually opened tab or PWA is not silently adopted; use the tray's Open Pocket action for managed release.

The native controller subscribes to a local-only Pocket SSE endpoint. Frames contain readiness/approval counts, thread IDs, completion/failure notices and interface handshake fields. It does not download conversation history or command contents. The connection retries independently and has header/heartbeat timeouts. Reconnecting reports existing pending approvals. Clicking a notification opens Pocket; approvals remain in the backend until handled.

Pocket bounds reconstructed snapshot, pagination, stream and live-state caches to a combined 64 MiB of estimated serialized payload plus per-cache thread limits. This is not a JS heap/RSS limit: references, object overhead, protected tool repair copies, task state and active search indexes also occupy memory. Idle sweeps release stale entries; full-text indexes expire after 5 minutes without searches. Repair copies are reclaimed only after a raw persisted read confirms their data, with serial idle reconciliation and retry backoff. Hidden pages defer heavy realtime state handling and resync on foreground.

Verification must include both updated Desktop and Pocket packages. Older installed executables do not gain the tray actions from source changes. Build/test independently first; deploying the backend or restarting Desktop can affect active tasks because normal Desktop exit stops its four components. Interface release itself must not call any supervisor lifecycle action.

Manual test: `../codex-mobile/tests/thread-loading-state/lightweight-interface-release.md` in the companion repository. Backend unit tests exercise 1,000-thread retention, idle sweeps, protected result acknowledgment, save failures and release timeouts. Desktop tests verify that a matching save acknowledgment is required, including acknowledgment arriving before its HTTP response.

Shared-runtime and component-control checks: [manual steps](../tests/runtime/shared-codex.md).

Performance evidence: one real shared-provider turn completed in 12,684 ms and
returned `DEVSPACE_SHARED_RUNTIME_OK`, with identical Codex process IDs before
and after. It issued two startup RPCs, six serialized status polls at two-second
intervals, then one result read. There is no polling fanout within one client,
and idle clients issue no requests. The status handler itself may read thread
state, so cost grows with active agents and histories. The new adapter adds no
browser bundle dependency. Desktop adds no timer; its existing ten-second health
checks remain. Installed-version memory savings have not been measured because
the running services have not been replaced. Raw evidence lives under
`releases/shared-runtime-verification/`.

Cleanup order: stop the MCP tunnel when remote MCP is unused; release the managed
Pocket window when its UI is unused; let agent clients and the daemon expire.
**Release Pocket** closes the saved UI window and keeps background work running.
It does not unload the Mobile backend. Old release archives and staging folders
consume disk rather than ongoing process memory; after a successful upgrade,
keep one working rollback version and move obsolete copies to the Recycle Bin.
Conversation history, credentials, active dependencies and task state are retained.
