using System.ComponentModel;

namespace DevCodex.Desktop;

public sealed class ProcessSupervisor : INotifyPropertyChanged, IDisposable
{
    private readonly DevCodexAdapter _dev;
    private readonly TunnelAdapter _tunnel;
    private readonly MobileAdapter _mobile;
    private readonly FrpcAdapter _frpc;
    private readonly RollingLog _controller;
    private readonly CancellationTokenSource _shutdown = new();
    private readonly PeriodicTimer _healthTimer = new(TimeSpan.FromSeconds(10));
    private readonly LifecycleScheduler _scheduler = new();
    private readonly bool _lifecycleEnabled;
    private string? _lastError;
    private string _currentOperation = "Idle";

    private ProcessSupervisor(DevCodexAdapter dev, TunnelAdapter tunnel, MobileAdapter mobile, FrpcAdapter frpc, LogManager logs, bool lifecycleEnabled)
    {
        _dev = dev;
        _tunnel = tunnel;
        _mobile = mobile;
        _frpc = frpc;
        _controller = logs["controller"];
        _lifecycleEnabled = lifecycleEnabled;
        foreach (var component in Components) component.Status.PropertyChanged += ComponentChanged;
        _scheduler.BusyChanged += (_, _) => UiThread.Post(() =>
        {
            PropertyChanged?.Invoke(this, new(nameof(IsBusy)));
            PropertyChanged?.Invoke(this, new(nameof(LifecycleEnabled)));
        });
        _ = MonitorAsync();
    }

    public static ProcessSupervisor Create(DesktopSettings settings, BackendConfigService config, LogManager logs, bool lifecycleEnabled = true)
    {
        var runtime = new RuntimeSecrets(config.Secrets);
        return new(new(settings, runtime, logs), new(settings, config, runtime, logs), new(settings, config, logs), new(settings, config, logs), logs, lifecycleEnabled);
    }

    private ProcessComponentAdapter[] Components => [_dev, _tunnel, _mobile, _frpc];
    public ComponentStatus DevCodex => _dev.Status;
    public ComponentStatus Tunnel => _tunnel.Status;
    public ComponentStatus Mobile => _mobile.Status;
    public ComponentStatus Frpc => _frpc.Status;
    public bool IsBusy => _scheduler.IsBusy;
    public bool LifecycleEnabled => _lifecycleEnabled && !IsBusy;
    public string CurrentOperation { get => _currentOperation; private set { _currentOperation = value; PropertyChanged?.Invoke(this, new(nameof(CurrentOperation))); } }
    public string OverallStatusLabel => OverallState switch { 3 => "All systems operational", 2 => "Partially available", 1 => "Attention required", _ => "All services stopped" };
    public string OverallCaption => OverallState switch { 3 => "Both access paths are ready", 2 => "One access path needs attention", 1 => "Services are currently unavailable", _ => "Start services when you are ready" };
    public System.Windows.Media.Brush OverallStatusBrush => OverallState switch
    {
        3 => System.Windows.Media.Brushes.SeaGreen,
        2 => System.Windows.Media.Brushes.DarkGoldenrod,
        1 => System.Windows.Media.Brushes.Firebrick,
        _ => System.Windows.Media.Brushes.Gray,
    };
    public string? LastError { get => _lastError; private set { _lastError = value; PropertyChanged?.Invoke(this, new(nameof(LastError))); } }
    public int OverallState
    {
        get
        {
            if (Components.All(x => x.Status.ProcessState == ComponentProcessState.Stopped)) return 0;
            var healthy = Components.Count(x => x.Status.ServiceState is ComponentServiceState.Healthy or ComponentServiceState.Connected);
            return healthy == 4 ? 3 : healthy > 0 ? 2 : 1;
        }
    }

    public void SubmitStartAll() => Observe(RequestStartAllAsync());
    public void SubmitStopAll() => Observe(RequestStopAllAsync());
    public void SubmitRestartAll() => Observe(RequestRestartAllAsync());
    public void SubmitRestart(ManagedComponent component) => Observe(RequestRestartAsync(component));
    public Task<LifecycleResult> RequestStartAllAsync() => RequestAsync(LifecycleOperation.StartAll, null, StartAllCoreAsync);
    public Task<LifecycleResult> RequestStopAllAsync() => RequestAsync(LifecycleOperation.StopAll, null, StopAllCoreAsync);
    public Task<LifecycleResult> RequestRestartAllAsync() => RequestAsync(LifecycleOperation.RestartAll, null, RestartAllCoreAsync);
    public Task<LifecycleResult> RequestRestartAsync(ManagedComponent component) => RequestAsync(LifecycleOperation.RestartComponent, component, token => RestartComponentCoreAsync(component, token));
    public Task ObserveAllAsync() => Task.WhenAll(Components.Select(x => x.ObserveAsync(_shutdown.Token)));

    private Task<LifecycleResult> RequestAsync(LifecycleOperation operation, ManagedComponent? component, Func<CancellationToken, Task<LifecycleResult>> action)
    {
        if (!_lifecycleEnabled) return Task.FromResult(LifecycleResult.Failure(operation, component, "Lifecycle controls are disabled in UI-only mode."));
        return _scheduler.RunAsync(operation, component, async token =>
        {
            PublishOperation(Describe(operation, component));
            _controller.Write($"Lifecycle {operation}{(component is null ? "" : $" ({component})")} started");
            var result = await action(token).ConfigureAwait(false);
            _controller.Write($"Lifecycle {operation}{(component is null ? "" : $" ({component})")} {(result.Succeeded ? "completed" : "failed")}: {result.Message}");
            PublishOperation("Idle", result.Succeeded ? null : result.Message);
            Refresh();
            return result;
        }, _shutdown.Token);
    }

    private async Task<LifecycleResult> StartAllCoreAsync(CancellationToken token)
    {
        var errors = new List<string>();
        if (!await StartChainAsync(_dev, _tunnel, token).ConfigureAwait(false)) errors.Add("ChatGPT access path did not start.");
        if (!await StartChainAsync(_mobile, _frpc, token).ConfigureAwait(false)) errors.Add("Remote Codex path did not start.");
        return errors.Count == 0
            ? LifecycleResult.Success(LifecycleOperation.StartAll, null, "All service paths are ready.")
            : LifecycleResult.Failure(LifecycleOperation.StartAll, null, string.Join(" ", errors));
    }

    private async Task<LifecycleResult> StopAllCoreAsync(CancellationToken token)
    {
        var failures = new List<string>();
        foreach (var component in new ProcessComponentAdapter[] { _tunnel, _dev, _frpc, _mobile })
        {
            var result = await component.StopAsync(token).ConfigureAwait(false);
            if (!result.Succeeded) failures.Add(result.Message);
        }
        return failures.Count == 0
            ? LifecycleResult.Success(LifecycleOperation.StopAll, null, "All managed services are stopped.")
            : LifecycleResult.Failure(LifecycleOperation.StopAll, null, string.Join(" ", failures));
    }

    private async Task<LifecycleResult> RestartAllCoreAsync(CancellationToken token)
    {
        var stopped = await StopAllCoreAsync(token).ConfigureAwait(false);
        if (!stopped.Succeeded) return LifecycleResult.Failure(LifecycleOperation.RestartAll, null, $"Restart was not started because stop failed. {stopped.Message}");
        var started = await StartAllCoreAsync(token).ConfigureAwait(false);
        return started.Succeeded
            ? LifecycleResult.Success(LifecycleOperation.RestartAll, null, "All service paths were restarted.")
            : LifecycleResult.Failure(LifecycleOperation.RestartAll, null, started.Message);
    }

    private async Task<LifecycleResult> RestartComponentCoreAsync(ManagedComponent component, CancellationToken token) => component switch
    {
        ManagedComponent.DevCodex => await RestartChainAsync(component, _tunnel, _dev, _tunnel, token).ConfigureAwait(false),
        ManagedComponent.Mobile => await RestartChainAsync(component, _frpc, _mobile, _frpc, token).ConfigureAwait(false),
        ManagedComponent.Tunnel => await RestartSingleAsync(component, _tunnel, token).ConfigureAwait(false),
        ManagedComponent.Frpc => await RestartSingleAsync(component, _frpc, token).ConfigureAwait(false),
        _ => LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, "Unknown component."),
    };

    private static async Task<bool> StartChainAsync(ProcessComponentAdapter first, ProcessComponentAdapter second, CancellationToken token)
    {
        var firstResult = await first.StartAsync(token).ConfigureAwait(false);
        if (!firstResult.Succeeded) return false;
        var secondResult = await second.StartAsync(token).ConfigureAwait(false);
        return secondResult.Succeeded;
    }

    private static async Task<LifecycleResult> RestartSingleAsync(ManagedComponent component, ProcessComponentAdapter adapter, CancellationToken token)
    {
        var stopped = await adapter.StopAsync(token).ConfigureAwait(false);
        if (!stopped.Succeeded) return LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, stopped.Message);
        var started = await adapter.StartAsync(token).ConfigureAwait(false);
        return started.Succeeded
            ? LifecycleResult.Success(LifecycleOperation.RestartComponent, component, $"{component} restarted.")
            : LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, started.Message);
    }

    private static async Task<LifecycleResult> RestartChainAsync(ManagedComponent component, ProcessComponentAdapter dependent, ProcessComponentAdapter primary, ProcessComponentAdapter restartDependent, CancellationToken token)
    {
        var dependentStopped = await dependent.StopAsync(token).ConfigureAwait(false);
        if (!dependentStopped.Succeeded) return LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, dependentStopped.Message);
        var primaryStopped = await primary.StopAsync(token).ConfigureAwait(false);
        if (!primaryStopped.Succeeded) return LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, primaryStopped.Message);
        var primaryStarted = await primary.StartAsync(token).ConfigureAwait(false);
        if (!primaryStarted.Succeeded) return LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, primaryStarted.Message);
        var dependentStarted = await restartDependent.StartAsync(token).ConfigureAwait(false);
        return dependentStarted.Succeeded
            ? LifecycleResult.Success(LifecycleOperation.RestartComponent, component, $"{component} and its dependent access path restarted.")
            : LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, dependentStarted.Message);
    }

    private async Task MonitorAsync()
    {
        try
        {
            while (await _healthTimer.WaitForNextTickAsync(_shutdown.Token).ConfigureAwait(false))
            {
                if (_scheduler.IsBusy) continue;
                await Task.WhenAll(Components.Select(x => x.CheckHealthAsync(_shutdown.Token))).ConfigureAwait(false);
                Refresh();
            }
        }
        catch (OperationCanceledException) { }
    }

    private void Observe(Task<LifecycleResult> task)
    {
        _ = task.ContinueWith(completed =>
        {
            if (completed.IsFaulted) PublishOperation("Idle", completed.Exception?.GetBaseException().Message);
            else if (completed.Result.WasRejected) PublishOperation(CurrentOperation, completed.Result.Message);
        }, TaskScheduler.Default);
    }

    private void ComponentChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(ComponentStatus.Error) or nameof(ComponentStatus.ServiceState) or nameof(ComponentStatus.ProcessState)) Refresh();
    }

    private void Refresh()
    {
        UiThread.Post(() =>
        {
            LastError = Components.Select(x => x.Status.Error).FirstOrDefault(x => !string.IsNullOrWhiteSpace(x));
            PropertyChanged?.Invoke(this, new(nameof(OverallState)));
            PropertyChanged?.Invoke(this, new(nameof(OverallStatusLabel)));
            PropertyChanged?.Invoke(this, new(nameof(OverallCaption)));
            PropertyChanged?.Invoke(this, new(nameof(OverallStatusBrush)));
        });
    }

    private void PublishOperation(string operation, string? error = null)
    {
        UiThread.Post(() =>
        {
            CurrentOperation = operation;
            if (!string.IsNullOrWhiteSpace(error)) LastError = error;
        });
    }

    private static string Describe(LifecycleOperation operation, ManagedComponent? component) => component is null ? operation.ToString() : $"{operation}: {component}";
    public event PropertyChangedEventHandler? PropertyChanged;
    public void Dispose()
    {
        _shutdown.Cancel();
        _healthTimer.Dispose();
        _scheduler.Dispose();
        _shutdown.Dispose();
    }
}
