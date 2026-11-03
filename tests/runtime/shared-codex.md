# Shared Codex runtime and on-demand MCP

Setup: use the updated Desktop and DevSpace builds, with Mobile running on
`127.0.0.1:5900`. Save active work before testing backend stop/restart controls.
Use the default provider; leave `DEVSPACE_STANDALONE_CODEX_PROVIDER` unset.

1. Leave **Start MCP tunnel with Desktop** unchecked and launch Desktop. Mobile,
   DevSpace and FRPC start; the MCP tunnel stays stopped. Reopening Desktop only
   shows its window.
2. Start the MCP tunnel from its row or tray menu, then stop it. Mobile and FRPC
   keep running. Wait through several health checks: the MCP tunnel stays stopped.
   Restart DevSpace or use Restart All: the stopped tunnel stays off.
3. Hover the component icons: start, stop and restart have tooltips and compact
   hit targets. Names and status remain readable at the supported window sizes.
   Settings retains the tunnel startup checkbox after saving and reopening.
4. Run `devspace agents run codex "Reply with SHARED_CODEX_OK"`, inspect its result,
   then `devspace agents continue <id> "Repeat your previous reply"`. Both turns
   use the stored thread. Compare Codex process trees: the agent adds no App Server.
   A read-only profile retains read-only permissions.
5. After the task and clients finish, allow two idle minutes plus the daemon's
   idle window. DevSpace's client/daemon can exit; Mobile and its App Server remain.

Cleanup: archive only test threads, restore the desired tunnel startup setting
and start any backend deliberately stopped during the check. Existing chat data
is retained. The tunnel's embedded assistant can still launch its own App Server
when the MCP tunnel is enabled.
