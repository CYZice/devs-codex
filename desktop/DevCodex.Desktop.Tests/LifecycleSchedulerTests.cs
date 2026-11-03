using DevCodex.Desktop;
using System.Diagnostics;
using Xunit;

namespace DevCodex.Desktop.Tests;

public sealed class LifecycleSchedulerTests
{
    [Fact]
    public void Default_startup_keeps_mcp_tunnel_off_and_mobile_relay_available()
    {
        Assert.False(new DesktopSettings().StartRemoteMcp);
        var startup = ProcessSupervisor.StartupComponents(false);
        Assert.DoesNotContain(ManagedComponent.Tunnel, startup);
        Assert.Contains(ManagedComponent.Mobile, startup);
        Assert.Contains(ManagedComponent.Frpc, startup);
        Assert.Contains(ManagedComponent.Tunnel, ProcessSupervisor.StartupComponents(true));
    }

    [Fact]
    public void Stopping_mcp_preserves_mobile_and_stopping_a_backend_stops_its_tunnel_first()
    {
        Assert.Equal(new[] { ManagedComponent.Tunnel }, ProcessSupervisor.StopOrder(ManagedComponent.Tunnel));
        Assert.Equal(new[] { ManagedComponent.Tunnel, ManagedComponent.DevCodex }, ProcessSupervisor.StopOrder(ManagedComponent.DevCodex));
        Assert.Equal(new[] { ManagedComponent.Frpc, ManagedComponent.Mobile }, ProcessSupervisor.StopOrder(ManagedComponent.Mobile));
        Assert.Equal(new[] { ManagedComponent.DevCodex, ManagedComponent.Tunnel }, ProcessSupervisor.StartOrder(ManagedComponent.Tunnel));
    }

    [Fact]
    public async Task Rejects_a_second_request_while_an_operation_is_running()
    {
        using var scheduler = new LifecycleScheduler();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var first = scheduler.RunAsync(LifecycleOperation.RestartAll, null, async _ =>
        {
            entered.SetResult();
            await release.Task;
            return LifecycleResult.Success(LifecycleOperation.RestartAll, null, "done");
        });
        await entered.Task;

        var second = await scheduler.RunAsync(LifecycleOperation.StartAll, null, _ => Task.FromResult(LifecycleResult.Success(LifecycleOperation.StartAll, null, "unexpected")));

        Assert.True(second.WasRejected);
        release.SetResult();
        Assert.True((await first).Succeeded);
    }

    [Fact]
    public async Task Converts_worker_exceptions_to_a_failure_result()
    {
        using var scheduler = new LifecycleScheduler();

        var result = await scheduler.RunAsync(LifecycleOperation.RestartComponent, ManagedComponent.DevCodex, _ => throw new InvalidOperationException("boom"));

        Assert.False(result.Succeeded);
        Assert.False(result.WasRejected);
        Assert.Equal("boom", result.Message);
    }

    [Fact]
    public async Task Restart_all_restores_services_when_stopping_hits_a_conflict()
    {
        var startCalls = 0;
        var result = await LifecycleRestart.RunAsync(
            _ => Task.FromResult(LifecycleResult.Failure(LifecycleOperation.StopAll, null, "FRPC is external.")),
            _ =>
            {
                startCalls++;
                return Task.FromResult(LifecycleResult.Success(LifecycleOperation.StartAll, null, "Restored."));
            },
            CancellationToken.None);

        Assert.False(result.Succeeded);
        Assert.Contains("FRPC is external.", result.Message);
        Assert.Contains("All service paths were restored", result.Message);
        Assert.Equal(1, startCalls);
    }

    [Fact]
    public async Task Restart_all_reports_when_recovery_after_a_stop_conflict_also_fails()
    {
        var result = await LifecycleRestart.RunAsync(
            _ => Task.FromResult(LifecycleResult.Failure(LifecycleOperation.StopAll, null, "FRPC is external.")),
            _ => Task.FromResult(LifecycleResult.Failure(LifecycleOperation.StartAll, null, "DevCodex would not start.")),
            CancellationToken.None);

        Assert.False(result.Succeeded);
        Assert.Contains("FRPC is external.", result.Message);
        Assert.Contains("Service restoration also failed: DevCodex would not start.", result.Message);
    }

    [Fact]
    public void Recovery_requires_consecutive_failures_and_respects_backoff()
    {
        var tracker = new ComponentRecoveryTracker(3, TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(30));
        var now = DateTimeOffset.UtcNow;

        Assert.False(tracker.Observe(false, now).ShouldRecover);
        Assert.False(tracker.Observe(false, now.AddSeconds(1)).ShouldRecover);
        Assert.Equal(new RecoveryDecision(true, 1), tracker.Observe(false, now.AddSeconds(2)));
        Assert.False(tracker.Observe(false, now.AddSeconds(9)).ShouldRecover);
        Assert.Equal(new RecoveryDecision(true, 2), tracker.Observe(false, now.AddSeconds(12)));
        Assert.Equal(new RecoveryDecision(true, 3), tracker.Observe(false, now.AddSeconds(43)));
        Assert.False(tracker.Observe(false, now.AddSeconds(72)).ShouldRecover);
        Assert.Equal(new RecoveryDecision(true, 4), tracker.Observe(false, now.AddSeconds(74)));
    }

    [Fact]
    public void Healthy_observation_resets_recovery_budget()
    {
        var tracker = new ComponentRecoveryTracker(2, TimeSpan.Zero);
        var now = DateTimeOffset.UtcNow;

        Assert.False(tracker.Observe(false, now).ShouldRecover);
        Assert.True(tracker.Observe(false, now).ShouldRecover);
        Assert.False(tracker.Observe(true, now).ShouldRecover);
        Assert.False(tracker.Observe(true, now).ShouldRecover);
        Assert.False(tracker.Observe(true, now).ShouldRecover);
        Assert.False(tracker.Observe(false, now).ShouldRecover);
        Assert.Equal(new RecoveryDecision(true, 1), tracker.Observe(false, now));
    }

    [Fact]
    public void Recovery_budget_resets_only_after_three_healthy_observations()
    {
        var tracker = new ComponentRecoveryTracker(1, TimeSpan.Zero);
        var now = DateTimeOffset.UtcNow;

        Assert.Equal(new RecoveryDecision(true, 1), tracker.Observe(false, now));
        tracker.Observe(true, now);
        tracker.Observe(true, now);
        Assert.Equal(new RecoveryDecision(true, 2), tracker.Observe(false, now));
        tracker.Observe(true, now);
        tracker.Observe(true, now);
        tracker.Observe(true, now);
        Assert.Equal(new RecoveryDecision(true, 1), tracker.Observe(false, now));
    }

    [Fact]
    public void Tunnel_metrics_require_a_recent_control_plane_success()
    {
        var now = DateTimeOffset.FromUnixTimeSeconds(1_800_000_000);
        var recent = $"commands_poll_last_successful_timestamp_seconds{{source=\"controlplane\"}} {now.AddMinutes(-4).ToUnixTimeSeconds()}";
        var stale = $"commands_poll_last_successful_timestamp_seconds{{source=\"controlplane\"}} {now.AddMinutes(-6).ToUnixTimeSeconds()}";

        Assert.True(TunnelMetrics.Evaluate(recent, now, TimeSpan.FromMinutes(5)).Healthy);
        var staleStatus = TunnelMetrics.Evaluate(stale, now, TimeSpan.FromMinutes(5));
        Assert.False(staleStatus.Healthy);
        Assert.Contains("6m", staleStatus.Message);
    }

    [Fact]
    public void Tunnel_metrics_reject_missing_invalid_and_future_timestamps()
    {
        var now = DateTimeOffset.FromUnixTimeSeconds(1_800_000_000);

        Assert.False(TunnelMetrics.Evaluate(null, now, TimeSpan.FromMinutes(5)).Healthy);
        Assert.False(TunnelMetrics.Evaluate("unrelated_metric 1", now, TimeSpan.FromMinutes(5)).Healthy);
        Assert.False(TunnelMetrics.Evaluate("commands_poll_last_successful_timestamp_seconds invalid", now, TimeSpan.FromMinutes(5)).Healthy);
        var future = $"commands_poll_last_successful_timestamp_seconds {now.AddMinutes(2).ToUnixTimeSeconds()}";
        Assert.False(TunnelMetrics.Evaluate(future, now, TimeSpan.FromMinutes(5)).Healthy);
    }

    [Fact]
    public void System_proxy_resolver_normalizes_common_windows_values()
    {
        Assert.Equal("http://127.0.0.1:7897", SystemProxyResolver.NormalizeProxy("127.0.0.1:7897"));
        Assert.Equal("http://127.0.0.1:7897", SystemProxyResolver.NormalizeProxy("http=127.0.0.1:7897;https=127.0.0.1:7897"));
        Assert.Equal("http://proxy.example:8080", SystemProxyResolver.NormalizeProxy("http://proxy.example:8080/"));
        Assert.Null(SystemProxyResolver.NormalizeProxy("localhost;127.*"));
    }

    [Fact]
    public void Tunnel_proxy_selection_prefers_direct_path_and_falls_back_to_proxy()
    {
        Assert.Null(TunnelProxySelector.Choose(directReachable: true, proxyReachable: true, "http://127.0.0.1:7897"));
        Assert.Equal("http://127.0.0.1:7897", TunnelProxySelector.Choose(directReachable: false, proxyReachable: true, "http://127.0.0.1:7897"));
        Assert.Null(TunnelProxySelector.Choose(directReachable: false, proxyReachable: false, "http://127.0.0.1:7897"));
        Assert.Null(TunnelProxySelector.Choose(directReachable: false, proxyReachable: true, null));
    }

    [Fact]
    public void Managed_process_registry_round_trips_and_removes_exact_pid()
    {
        var root = Path.Combine(Path.GetTempPath(), $"devcodex-registry-{Guid.NewGuid():N}");
        var path = Path.Combine(root, "managed-processes.json");
        try
        {
            using var process = Process.GetCurrentProcess();
            var registry = new ManagedProcessRegistry(path);
            registry.Record(ManagedComponent.DevCodex, process);

            var reloaded = new ManagedProcessRegistry(path);
            Assert.True(reloaded.TryGet(ManagedComponent.DevCodex, out var record));
            Assert.Equal(process.Id, record.ProcessId);
            Assert.Equal(Path.GetFullPath(process.MainModule!.FileName), record.ExecutablePath, ignoreCase: true);

            reloaded.Remove(ManagedComponent.DevCodex, process.Id + 1);
            Assert.True(reloaded.TryGet(ManagedComponent.DevCodex, out _));
            reloaded.Remove(ManagedComponent.DevCodex, process.Id);
            Assert.False(reloaded.TryGet(ManagedComponent.DevCodex, out _));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }
}
