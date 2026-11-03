namespace DevCodex.Desktop;

public enum ManagedComponent
{
    DevCodex,
    Tunnel,
    Mobile,
    Frpc,
}

public enum LifecycleOperation
{
    StartConfigured,
    StartComponent,
    StopComponent,
    StartAll,
    StopAll,
    RestartAll,
    RestartComponent,
}

public sealed record LifecycleResult(LifecycleOperation Operation, ManagedComponent? Component, bool Succeeded, bool WasRejected, string Message)
{
    public static LifecycleResult Success(LifecycleOperation operation, ManagedComponent? component, string message) => new(operation, component, true, false, message);
    public static LifecycleResult Failure(LifecycleOperation operation, ManagedComponent? component, string message) => new(operation, component, false, false, message);
    public static LifecycleResult Rejected(LifecycleOperation operation, ManagedComponent? component) => new(operation, component, false, true, "Another lifecycle operation is already running.");
}

public sealed class LifecycleScheduler : IDisposable
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private int _busy;

    public bool IsBusy => Volatile.Read(ref _busy) == 1;
    public event EventHandler? BusyChanged;

    public Task<LifecycleResult> RunAsync(
        LifecycleOperation operation,
        ManagedComponent? component,
        Func<CancellationToken, Task<LifecycleResult>> action,
        CancellationToken cancellationToken = default)
    {
        if (Interlocked.CompareExchange(ref _busy, 1, 0) != 0)
            return Task.FromResult(LifecycleResult.Rejected(operation, component));

        BusyChanged?.Invoke(this, EventArgs.Empty);
        return Task.Run(async () =>
        {
            try
            {
                await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
                try { return await action(cancellationToken).ConfigureAwait(false); }
                finally { _gate.Release(); }
            }
            catch (OperationCanceledException) { return LifecycleResult.Failure(operation, component, "Lifecycle operation was cancelled."); }
            catch (Exception ex) { return LifecycleResult.Failure(operation, component, ex.Message); }
            finally
            {
                Interlocked.Exchange(ref _busy, 0);
                BusyChanged?.Invoke(this, EventArgs.Empty);
            }
        }, CancellationToken.None);
    }

    public void Dispose() => _gate.Dispose();
}

internal static class LifecycleRestart
{
    public static async Task<LifecycleResult> RunAsync(
        Func<CancellationToken, Task<LifecycleResult>> stopAll,
        Func<CancellationToken, Task<LifecycleResult>> startAll,
        CancellationToken cancellationToken)
    {
        var stopped = await stopAll(cancellationToken).ConfigureAwait(false);
        if (stopped.Succeeded)
        {
            var started = await startAll(cancellationToken).ConfigureAwait(false);
            return started.Succeeded
                ? LifecycleResult.Success(LifecycleOperation.RestartAll, null, "All service paths were restarted.")
                : LifecycleResult.Failure(LifecycleOperation.RestartAll, null, started.Message);
        }

        var restored = await startAll(cancellationToken).ConfigureAwait(false);
        var recovery = restored.Succeeded
            ? "All service paths were restored to their running state."
            : $"Service restoration also failed: {restored.Message}";
        return LifecycleResult.Failure(
            LifecycleOperation.RestartAll,
            null,
            $"Restart stopped before completion: {stopped.Message} {recovery}");
    }
}

public sealed record RecoveryDecision(bool ShouldRecover, int Attempt)
{
    public static readonly RecoveryDecision None = new(false, 0);
}

public sealed class ComponentRecoveryTracker
{
    private readonly int _failureThreshold;
    private readonly int _healthyThreshold;
    private readonly TimeSpan[] _retryDelays;
    private int _consecutiveFailures;
    private int _consecutiveHealthy;
    private int _attempts;
    private DateTimeOffset _nextAttemptAt = DateTimeOffset.MinValue;

    public ComponentRecoveryTracker(int failureThreshold = 3, params TimeSpan[] retryDelays)
    {
        if (failureThreshold < 1) throw new ArgumentOutOfRangeException(nameof(failureThreshold));
        _failureThreshold = failureThreshold;
        _healthyThreshold = 3;
        _retryDelays = retryDelays.Length == 0
            ? [TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(2), TimeSpan.FromMinutes(15)]
            : retryDelays;
    }

    public RecoveryDecision Observe(bool healthy, DateTimeOffset now)
    {
        if (healthy)
        {
            _consecutiveFailures = 0;
            _consecutiveHealthy++;
            if (_consecutiveHealthy >= _healthyThreshold) Reset();
            return RecoveryDecision.None;
        }

        _consecutiveHealthy = 0;
        _consecutiveFailures++;
        if (_consecutiveFailures < _failureThreshold || now < _nextAttemptAt)
            return RecoveryDecision.None;

        var attempt = ++_attempts;
        _nextAttemptAt = now + _retryDelays[Math.Min(attempt - 1, _retryDelays.Length - 1)];
        return new(true, attempt);
    }

    public void Reset()
    {
        _consecutiveFailures = 0;
        _consecutiveHealthy = 0;
        _attempts = 0;
        _nextAttemptAt = DateTimeOffset.MinValue;
    }
}

internal static class UiThread
{
    public static void Post(Action action)
    {
        var dispatcher = System.Windows.Application.Current?.Dispatcher;
        if (dispatcher is null || dispatcher.HasShutdownStarted || dispatcher.HasShutdownFinished) return;
        if (dispatcher.CheckAccess()) action();
        else _ = dispatcher.BeginInvoke(action);
    }
}
