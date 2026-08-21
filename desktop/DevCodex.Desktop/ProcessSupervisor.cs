using System.ComponentModel;

namespace DevCodex.Desktop;

public sealed class ProcessSupervisor : INotifyPropertyChanged, IDisposable
{
    private readonly DevCodexAdapter _dev; private readonly TunnelAdapter _tunnel; private readonly MobileAdapter _mobile; private readonly FrpcAdapter _frpc;
    private readonly RollingLog _controller; private readonly CancellationTokenSource _shutdown = new(); private readonly PeriodicTimer _healthTimer = new(TimeSpan.FromSeconds(10));
    private readonly bool _lifecycleEnabled;
    private string? _lastError;
    private ProcessSupervisor(DevCodexAdapter dev, TunnelAdapter tunnel, MobileAdapter mobile, FrpcAdapter frpc, LogManager logs, bool lifecycleEnabled)
    {
        _dev = dev; _tunnel = tunnel; _mobile = mobile; _frpc = frpc; _controller = logs["controller"]; _lifecycleEnabled = lifecycleEnabled;
        foreach (var component in Components) component.Status.PropertyChanged += ComponentChanged; _ = MonitorAsync();
    }
    public static ProcessSupervisor Create(DesktopSettings settings, BackendConfigService config, LogManager logs, bool lifecycleEnabled = true)
    {
        var runtime = new RuntimeSecrets(config.Secrets); return new(new(settings, runtime, logs), new(settings, config, runtime, logs), new(settings, config, logs), new(settings, config, logs), logs, lifecycleEnabled);
    }
    private ProcessComponentAdapter[] Components => [_dev, _tunnel, _mobile, _frpc];
    public ComponentStatus DevCodex => _dev.Status; public ComponentStatus Tunnel => _tunnel.Status; public ComponentStatus Mobile => _mobile.Status; public ComponentStatus Frpc => _frpc.Status;
    public bool LifecycleEnabled => _lifecycleEnabled;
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
    public async Task StartAllAsync() { if (!_lifecycleEnabled) return; _controller.Write("Start All requested"); await Task.WhenAll(StartChainAsync(_dev, _tunnel), StartChainAsync(_mobile, _frpc)); Refresh(); }
    public async Task StopAllAsync() { if (!_lifecycleEnabled) return; _controller.Write("Stop All requested"); await Task.WhenAll(StopChainAsync(_tunnel, _dev), StopChainAsync(_frpc, _mobile)); Refresh(); }
    public async Task RestartAllAsync() { if (!_lifecycleEnabled) return; _controller.Write("Restart All requested"); await StopAllAsync(); await StartAllAsync(); }
    public async Task ObserveAllAsync() { await Task.WhenAll(Components.Select(x => x.ObserveAsync(_shutdown.Token))); Refresh(); }
    private static async Task StartChainAsync(ProcessComponentAdapter first, ProcessComponentAdapter second)
    {
        await first.StartAsync(); if (first.Status.ServiceState is ComponentServiceState.Healthy or ComponentServiceState.Connected) await second.StartAsync();
    }
    private static async Task StopChainAsync(ProcessComponentAdapter first, ProcessComponentAdapter second) { await first.StopAsync(); await second.StopAsync(); }
    private async Task MonitorAsync()
    {
        try
        {
            while (await _healthTimer.WaitForNextTickAsync(_shutdown.Token))
            {
                await Task.WhenAll(Components.Select(x => x.CheckHealthAsync(_shutdown.Token)));
                var stoppedUnexpectedly = Components.Where(x =>
                    x.Status.ProcessState != ComponentProcessState.Stopped &&
                    x.Status.ServiceState is ComponentServiceState.Unhealthy or ComponentServiceState.Disconnected);
                await Task.WhenAll(stoppedUnexpectedly.Select(x => x.StartAsync(_shutdown.Token)));
                Refresh();
            }
        }
        catch (OperationCanceledException) { }
    }
    private void ComponentChanged(object? sender, PropertyChangedEventArgs e) { if (e.PropertyName is nameof(ComponentStatus.Error) or nameof(ComponentStatus.ServiceState)) Refresh(); }
    private void Refresh()
    {
        LastError = Components.Select(x => x.Status.Error).FirstOrDefault(x => !string.IsNullOrWhiteSpace(x));
        PropertyChanged?.Invoke(this, new(nameof(OverallState)));
        PropertyChanged?.Invoke(this, new(nameof(OverallStatusLabel)));
        PropertyChanged?.Invoke(this, new(nameof(OverallCaption)));
        PropertyChanged?.Invoke(this, new(nameof(OverallStatusBrush)));
    }
    public event PropertyChangedEventHandler? PropertyChanged;
    public void Dispose() { _shutdown.Cancel(); _healthTimer.Dispose(); _shutdown.Dispose(); }
}
