using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace DevCodex.Desktop;

public partial class App : System.Windows.Application
{
    private const string InstanceMutexName = @"Local\DevCodex.Desktop.Singleton";
    private const string ActivationEventName = @"Local\DevCodex.Desktop.Activate";
    private ProcessSupervisor? _supervisor;
    private TrayIconService? _tray;
    private PocketInterfaceController? _pocket;
    private Mutex? _instanceMutex;
    private EventWaitHandle? _activationEvent;
    private CancellationTokenSource? _activationCancellation;
    private Task? _activationWatcher;

    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        _instanceMutex = new Mutex(true, InstanceMutexName, out var isPrimaryInstance);
        if (!isPrimaryInstance)
        {
            try { EventWaitHandle.OpenExisting(ActivationEventName).Set(); }
            catch (WaitHandleCannotBeOpenedException) { }
            _instanceMutex.Dispose();
            _instanceMutex = null;
            Shutdown();
            return;
        }

        _activationEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ActivationEventName);
        _activationCancellation = new CancellationTokenSource();
        var settingsStore = new SettingsStore();
        var settings = settingsStore.Load();
        var backendConfig = new BackendConfigService(settings, new SecretStore());
        backendConfig.ImportLegacySecretsIfNeeded();
        var logs = new LogManager(settings.LogDirectory);
        var uiSmokeTest = e.Args.Contains("--ui-smoke-test", StringComparer.OrdinalIgnoreCase);
        var lifecycleSmokeTest = e.Args.Contains("--lifecycle-smoke-test", StringComparer.OrdinalIgnoreCase);
        var snapshotArgument = e.Args.FirstOrDefault(x => x.StartsWith("--ui-snapshot=", StringComparison.OrdinalIgnoreCase));
        var uiOnly = uiSmokeTest || snapshotArgument is not null || e.Args.Contains("--ui-only", StringComparer.OrdinalIgnoreCase);
        _supervisor = ProcessSupervisor.Create(settings, backendConfig, logs, lifecycleEnabled: !uiOnly);
        var window = new MainWindow(_supervisor, settingsStore, backendConfig, logs);
        if (!uiOnly) _pocket = new PocketInterfaceController(new ManagedPocketWindow());
        _tray = new TrayIconService(window, _supervisor, logs, ExitAsync, _pocket);
        _pocket?.Start();
        window.Show();
        WatchForActivation(window, _supervisor, _activationCancellation.Token);
        if (uiOnly) await _supervisor.ObserveAllAsync();
        else if (lifecycleSmokeTest) await RunLifecycleSmokeTestAsync(_supervisor, logs);
        else _supervisor.SubmitStartAll();
        if (uiSmokeTest) await RunUiSmokeTestAsync(window, settingsStore, backendConfig, logs);
        if (snapshotArgument is not null) await SaveUiSnapshotAsync(window, snapshotArgument["--ui-snapshot=".Length..]);
    }

    private void WatchForActivation(MainWindow window, ProcessSupervisor supervisor, CancellationToken token)
    {
        var activationEvent = _activationEvent!;
        _activationWatcher = Task.Run(() =>
        {
            var handles = new WaitHandle[] { activationEvent, token.WaitHandle };
            while (WaitHandle.WaitAny(handles) == 0)
            {
                UiThread.Post(() =>
                {
                    window.ShowAndActivate();
                    supervisor.SubmitStartAll();
                });
            }
        }, CancellationToken.None);
    }

    private static async Task SaveUiSnapshotAsync(Window window, string path)
    {
        await Task.Delay(400);
        window.UpdateLayout();
        var dpi = VisualTreeHelper.GetDpi(window);
        var bitmap = new RenderTargetBitmap(
            Math.Max(1, (int)Math.Ceiling(window.ActualWidth * dpi.DpiScaleX)),
            Math.Max(1, (int)Math.Ceiling(window.ActualHeight * dpi.DpiScaleY)),
            96 * dpi.DpiScaleX,
            96 * dpi.DpiScaleY,
            PixelFormats.Pbgra32);
        bitmap.Render(window);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        await using var output = File.Create(path);
        encoder.Save(output);
    }

    private static async Task RunUiSmokeTestAsync(MainWindow owner, SettingsStore settingsStore, BackendConfigService backendConfig, LogManager logs)
    {
        try
        {
            var windowCountBeforeSettings = System.Windows.Application.Current.Windows.Count;
            owner.ShowSettingsPage();
            await Task.Delay(800);
            var windowCountAfterSettings = System.Windows.Application.Current.Windows.Count;
            if (windowCountAfterSettings != windowCountBeforeSettings)
            {
                throw new InvalidOperationException($"Settings navigation opened a new window ({windowCountBeforeSettings} -> {windowCountAfterSettings}).");
            }
            owner.ShowOverviewPage();
            logs["controller"].Write("UI smoke: Settings opened inline and returned to overview");

            var logWindow = new LogsWindow(logs) { Owner = owner };
            logWindow.Show();
            await Task.Delay(800);
            logWindow.Close();
            logs["controller"].Write("UI smoke: Logs opened and closed");
        }
        catch (Exception ex)
        {
            logs["controller"].Write($"UI smoke failed: {ex.Message}");
        }
    }

    private static async Task RunLifecycleSmokeTestAsync(ProcessSupervisor supervisor, LogManager logs)
    {
        var controller = logs["controller"];
        var start = await supervisor.RequestStartAllAsync();
        if (!start.Succeeded) throw new InvalidOperationException($"Lifecycle smoke start failed: {start.Message}");

        foreach (var component in new[] { ManagedComponent.DevCodex, ManagedComponent.Tunnel, ManagedComponent.Mobile, ManagedComponent.Frpc })
        {
            var restart = await supervisor.RequestRestartAsync(component);
            if (!restart.Succeeded) throw new InvalidOperationException($"Lifecycle smoke restart {component} failed: {restart.Message}");
            controller.Write($"Lifecycle smoke: {component} restart passed");
        }

        var restartAll = await supervisor.RequestRestartAllAsync();
        if (!restartAll.Succeeded) throw new InvalidOperationException($"Lifecycle smoke restart all failed: {restartAll.Message}");
        controller.Write("Lifecycle smoke: all checks passed");
    }

    private async Task ExitAsync()
    {
        _pocket?.Dispose();
        if (_supervisor is not null) await _supervisor.RequestStopAllAsync().ConfigureAwait(false);
        _activationCancellation?.Cancel();
        if (_activationWatcher is not null) await _activationWatcher.ConfigureAwait(false);
        UiThread.Post(() =>
        {
            _activationEvent?.Dispose();
            _activationCancellation?.Dispose();
            _instanceMutex?.ReleaseMutex();
            _instanceMutex?.Dispose();
            _tray?.Dispose();
            Shutdown();
        });
    }
}
