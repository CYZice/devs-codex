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
