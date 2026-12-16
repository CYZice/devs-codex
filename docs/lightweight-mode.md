# DevCodex desktop services

Desktop starts DevSpace for local MCP access. **Settings → Secure MCP Tunnel →
Start MCP tunnel with Desktop** controls whether the remote tunnel starts with
it. Use the tray's **MCP tunnel** menu to start or stop remote access while
keeping DevSpace running.

Each service has its own start, stop and restart controls. **Start All** starts
both services. Stopping DevSpace also stops its dependent tunnel. Health
recovery and **Restart All** preserve the current service selection. Reopening
the window from the tray does not restart the services.

For Codex conversations, [connect Codex Desktop through Orbis](chatgpt-coding-workflow.md#read-codex-conversations-through-orbis).
DevSpace reads through the Desktop backend that Orbis already connected; it
does not launch a Codex process to read a conversation.

If you only use local MCP, turn off the tunnel. The tunnel client's embedded
assistant can start its own Codex App Server when the tunnel runs. DevSpace's
optional Codex subagents are separate: the local agent daemon starts their
clients on demand and releases them after two idle minutes. Pi file tools
continue to execute directly.
