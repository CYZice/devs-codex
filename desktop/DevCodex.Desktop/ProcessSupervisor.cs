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
    private readonly Dictionary<ManagedComponent, ComponentRecoveryTracker> _recovery;
    private readonly HashSet<ManagedComponent> _desiredRunning = [];
    private readonly DesktopSettings _settings;
    private readonly object _desiredSync = new();
    private readonly bool _lifecycleEnabled;
    private string? _lastError;
    private string _currentOperation = "Idle";

    private ProcessSupervisor(DevCodexAdapter dev, TunnelAdapter tunnel, MobileAdapter mobile, FrpcAdapter frpc, LogManager logs, bool lifecycleEnabled, DesktopSettings settings)
    {
        _dev = dev;
        _settings = settings;
        _tunnel = tunnel;
        _mobile = mobile;
        _frpc = frpc;
        _controller = logs["controller"];
        _lifecycleEnabled = lifecycleEnabled;
        _recovery = Enum.GetValues<ManagedComponent>().ToDictionary(component => component, _ => new ComponentRecoveryTracker());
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
        var registry = new ManagedProcessRegistry(Path.Combine(AppDiscovery.FindDesktopDataDirectory(), "managed-processes.json"));
        return new(new(settings, runtime, logs, registry), new(settings, config, runtime, logs, registry), new(settings, config, logs, registry), new(settings, config, logs, registry), logs, lifecycleEnabled, settings);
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
    public string OverallCaption => OverallState switch { 3 => "Requested services are ready", 2 => "Some requested services need attention", 1 => "Services are currently unavailable", _ => "Start services when you are ready" };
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
            var requested = Components.Where(x => IsDesiredRunning(x.Status.Component)).ToArray();
            var healthy = Components.Count(x => x.Status.ServiceState is ComponentServiceState.Healthy or ComponentServiceState.Connected);
            return requested.Length > 0 && requested.All(x => x.IsHealthy) ? 3 : healthy > 0 ? 2 : 1;
        }
    }

    public void SubmitStartAll() => Observe(RequestStartAllAsync());
    public void SubmitStartConfigured() => Observe(RequestAsync(LifecycleOperation.StartConfigured, null, token => StartRequestedAsync(StartupComponents(_settings.StartRemoteMcp), token)));
    public void SubmitStart(ManagedComponent component) => Observe(RequestAsync(LifecycleOperation.StartComponent, component, token => StartRequestedAsync(StartOrder(component), token)));
    public void SubmitStop(ManagedComponent component) => Observe(RequestAsync(LifecycleOperation.StopComponent, component, token => StopComponentCoreAsync(component, token)));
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
            var result = (await action(token).ConfigureAwait(false)) with { Operation = operation, Component = component };
            _controller.Write($"Lifecycle {operation}{(component is null ? "" : $" ({component})")} {(result.Succeeded ? "completed" : "failed")}: {result.Message}");
            PublishOperation("Idle", result.Succeeded ? null : result.Message);
            Refresh();
            return result;
        }, _shutdown.Token);
    }

    private async Task<LifecycleResult> StartAllCoreAsync(CancellationToken token)
    {
        return await StartRequestedAsync([ManagedComponent.Mobile, ManagedComponent.DevCodex, ManagedComponent.Frpc, ManagedComponent.Tunnel], token).ConfigureAwait(false);
    }

    internal static ManagedComponent[] StartupComponents(bool remoteMcp) => remoteMcp
        ? [ManagedComponent.Mobile, ManagedComponent.DevCodex, ManagedComponent.Frpc, ManagedComponent.Tunnel]
        : [ManagedComponent.Mobile, ManagedComponent.DevCodex, ManagedComponent.Frpc];
    internal static ManagedComponent[] StartOrder(ManagedComponent component) => component switch
    {
        ManagedComponent.Tunnel => [ManagedComponent.DevCodex, ManagedComponent.Tunnel],
        ManagedComponent.Frpc => [ManagedComponent.Mobile, ManagedComponent.Frpc],
        _ => [component],
    };
    internal static ManagedComponent[] StopOrder(ManagedComponent component) => component switch
    {
        ManagedComponent.DevCodex => [ManagedComponent.Tunnel, ManagedComponent.DevCodex],
        ManagedComponent.Mobile => [ManagedComponent.Frpc, ManagedComponent.Mobile],
        _ => [component],
    };
    private ProcessComponentAdapter Adapter(ManagedComponent component) => Components.Single(x => x.Status.Component == component);
    private async Task<LifecycleResult> StartRequestedAsync(IEnumerable<ManagedComponent> components, CancellationToken token)
    {
        var requested = components.ToArray();
        foreach (var component in requested) SetComponentDesiredRunning(component);
        var errors = new List<string>();
        foreach (var component in requested)
        {
            if (StartOrder(component).Any(dependency => dependency != component && !Adapter(dependency).IsHealthy))
            { errors.Add($"{component} dependency is not ready."); continue; }
            var started = await Adapter(component).StartAsync(token).ConfigureAwait(false);
            if (!started.Succeeded) errors.Add(started.Message);
        }
        return errors.Count == 0
            ? LifecycleResult.Success(LifecycleOperation.StartAll, null, "Requested services are ready.")
            : LifecycleResult.Failure(LifecycleOperation.StartAll, null, string.Join(" ", errors));
    }

    private async Task<LifecycleResult> StopComponentCoreAsync(ManagedComponent component, CancellationToken token)
    {
        foreach (var target in StopOrder(component))
        {
            var desired = IsDesiredRunning(target);
            lock (_desiredSync) _desiredRunning.Remove(target);
            var result = await Adapter(target).StopAsync(token).ConfigureAwait(false);
            if (!result.Succeeded)
            {
                if (desired) SetComponentDesiredRunning(target);
                return LifecycleResult.Failure(LifecycleOperation.StopComponent, component, result.Message);
            }
        }
        return LifecycleResult.Success(LifecycleOperation.StopComponent, component, $"{component} stopped.");
    }

    private async Task<LifecycleResult> StopAllCoreAsync(CancellationToken token)
    {
        await Task.WhenAll(Components.Select(component => component.CheckHealthAsync(token))).ConfigureAwait(false);
        var externalProcesses = Components
            .Where(component => component.IsExternalProcess && component.IsHealthy)
            .Select(component => component.Status.Name)
            .ToArray();
        if (externalProcesses.Length > 0)
        {
            return LifecycleResult.Failure(
                LifecycleOperation.StopAll,
                null,
                $"Stop was not started because these healthy external processes cannot be managed: {string.Join(", ", externalProcesses)}.");
        }

        SetDesiredRunning([]);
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
        ManagedComponent[] desired;
        lock (_desiredSync) desired = StartupComponents(true).Where(_desiredRunning.Contains).ToArray();
        return await LifecycleRestart.RunAsync(StopAllCoreAsync, token => StartRequestedAsync(desired, token), token).ConfigureAwait(false);
    }

    private async Task<LifecycleResult> RestartComponentCoreAsync(ManagedComponent component, CancellationToken token)
    {
        if (StartOrder(component).Any(dependency => dependency != component && !Adapter(dependency).IsHealthy))
            return await StartRequestedAsync(StartOrder(component), token).ConfigureAwait(false);
        SetComponentDesiredRunning(component);
        return component switch
        {
            ManagedComponent.DevCodex => await RestartPrimaryAsync(component, _tunnel, _dev, token).ConfigureAwait(false),
            ManagedComponent.Mobile => await RestartPrimaryAsync(component, _frpc, _mobile, token).ConfigureAwait(false),
            ManagedComponent.Tunnel => await RestartSingleAsync(component, _tunnel, token).ConfigureAwait(false),
            ManagedComponent.Frpc => await RestartSingleAsync(component, _frpc, token).ConfigureAwait(false),
            _ => LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, "Unknown component."),
        };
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

    private async Task<LifecycleResult> RestartPrimaryAsync(ManagedComponent component, ProcessComponentAdapter dependent, ProcessComponentAdapter primary, CancellationToken token)
    {
        var restartDependent = dependent.HasManagedProcess;
        if (restartDependent)
        {
            var dependentStopped = await dependent.StopAsync(token).ConfigureAwait(false);
            if (!dependentStopped.Succeeded) return LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, dependentStopped.Message);
        }

        var primaryStopped = await primary.StopAsync(token).ConfigureAwait(false);
        if (!primaryStopped.Succeeded) return LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, primaryStopped.Message);
        var primaryStarted = await primary.StartAsync(token).ConfigureAwait(false);
        if (!primaryStarted.Succeeded) return LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, primaryStarted.Message);

        if (!IsDesiredRunning(dependent.Status.Component))
            return LifecycleResult.Success(LifecycleOperation.RestartComponent, component, $"{component} restarted.");

        await dependent.CheckHealthAsync(token).ConfigureAwait(false);
        if (!restartDependent && dependent.IsExternalProcess && dependent.IsHealthy)
            return LifecycleResult.Success(LifecycleOperation.RestartComponent, component, $"{component} restarted; the healthy external dependent was preserved.");
        if (!restartDependent && dependent.IsExternalProcess)
            return LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, $"{component} restarted, but its external dependent is unhealthy and was not terminated.");

        var dependentStarted = await dependent.StartAsync(token).ConfigureAwait(false);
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
                await RecoverIfNeededAsync(_dev, ManagedComponent.DevCodex, _shutdown.Token).ConfigureAwait(false);
                if (_dev.IsHealthy) await RecoverIfNeededAsync(_tunnel, ManagedComponent.Tunnel, _shutdown.Token).ConfigureAwait(false);
                await RecoverIfNeededAsync(_mobile, ManagedComponent.Mobile, _shutdown.Token).ConfigureAwait(false);
                // FRPC is an independent process with its own desired-running state.
                // Do not gate its recovery on Mobile's last probe: a transient Mobile
                // failure must not leave a dead tunnel unrecovered indefinitely.
                await RecoverIfNeededAsync(_frpc, ManagedComponent.Frpc, _shutdown.Token).ConfigureAwait(false);
                Refresh();
            }
        }
        catch (OperationCanceledException) { }
    }

    private async Task RecoverIfNeededAsync(ProcessComponentAdapter adapter, ManagedComponent component, CancellationToken token)
    {
        if (!IsDesiredRunning(component)) return;
        var decision = _recovery[component].Observe(adapter.IsHealthy, DateTimeOffset.UtcNow);
        if (!decision.ShouldRecover) return;
        if (adapter.IsExternalProcess)
        {
            _controller.Write($"Auto recovery {component} attempt {decision.Attempt} skipped: external process ownership is not verified");
            return;
        }

        var recoveryScope = component == ManagedComponent.Tunnel && decision.Attempt >= 3
            ? "DevCodex + Tunnel"
            : component.ToString();
        _controller.Write($"Auto recovery {component} attempt {decision.Attempt} started ({recoveryScope})");
        var result = component switch
        {
            ManagedComponent.DevCodex => await RestartPrimaryAsync(component, _tunnel, _dev, token).ConfigureAwait(false),
            ManagedComponent.Mobile => await RestartPrimaryAsync(component, _frpc, _mobile, token).ConfigureAwait(false),
            ManagedComponent.Tunnel when decision.Attempt >= 3 => await RestartPrimaryAsync(ManagedComponent.DevCodex, _tunnel, _dev, token).ConfigureAwait(false),
            ManagedComponent.Tunnel => await RestartSingleAsync(component, _tunnel, token).ConfigureAwait(false),
            ManagedComponent.Frpc => await RestartSingleAsync(component, _frpc, token).ConfigureAwait(false),
            _ => LifecycleResult.Failure(LifecycleOperation.RestartComponent, component, "Unknown component."),
        };
        _controller.Write($"Auto recovery {component} attempt {decision.Attempt} {(result.Succeeded ? "completed" : "failed")}: {result.Message}");
    }

    private bool IsDesiredRunning(ManagedComponent component)
    {
        lock (_desiredSync) return _desiredRunning.Contains(component);
    }

    private void SetDesiredRunning(IEnumerable<ManagedComponent> components)
    {
        lock (_desiredSync)
        {
            _desiredRunning.Clear();
            foreach (var component in components) _desiredRunning.Add(component);
        }
    }

    private void SetComponentDesiredRunning(ManagedComponent component)
    {
        lock (_desiredSync)
        {
            _desiredRunning.Add(component);
        }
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
