using DevCodex.Desktop;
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
}
