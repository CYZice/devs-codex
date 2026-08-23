using DevCodex.Desktop;
using System.Diagnostics;
using Xunit;

namespace DevCodex.Desktop.Tests;

public sealed class LifecycleSchedulerTests
{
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
    public void Recovery_requires_consecutive_failures_and_respects_backoff()
    {
        var tracker = new ComponentRecoveryTracker(3, TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(30));
        var now = DateTimeOffset.UtcNow;

        Assert.False(tracker.Observe(false, now).ShouldRecover);
        Assert.False(tracker.Observe(false, now.AddSeconds(1)).ShouldRecover);
        Assert.Equal(new RecoveryDecision(true, 1), tracker.Observe(false, now.AddSeconds(2)));
        Assert.False(tracker.Observe(false, now.AddSeconds(9)).ShouldRecover);
        Assert.Equal(new RecoveryDecision(true, 2), tracker.Observe(false, now.AddSeconds(12)));
        Assert.False(tracker.Observe(false, now.AddMinutes(10)).ShouldRecover);
    }

    [Fact]
    public void Healthy_observation_resets_recovery_budget()
    {
        var tracker = new ComponentRecoveryTracker(2, TimeSpan.Zero);
        var now = DateTimeOffset.UtcNow;

        Assert.False(tracker.Observe(false, now).ShouldRecover);
        Assert.True(tracker.Observe(false, now).ShouldRecover);
        Assert.False(tracker.Observe(true, now).ShouldRecover);
        Assert.False(tracker.Observe(false, now).ShouldRecover);
        Assert.Equal(new RecoveryDecision(true, 1), tracker.Observe(false, now));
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
