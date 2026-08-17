using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace DevCodex.Desktop;

public partial class App : System.Windows.Application
{
    private ProcessSupervisor? _supervisor;
    private TrayIconService? _tray;

    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        var settingsStore = new SettingsStore();
        var settings = settingsStore.Load();
        var backendConfig = new BackendConfigService(settings, new SecretStore());
        backendConfig.ImportLegacySecretsIfNeeded();
        var logs = new LogManager(settings.LogDirectory);
        var uiSmokeTest = e.Args.Contains("--ui-smoke-test", StringComparer.OrdinalIgnoreCase);
        var snapshotArgument = e.Args.FirstOrDefault(x => x.StartsWith("--ui-snapshot=", StringComparison.OrdinalIgnoreCase));
        var uiOnly = uiSmokeTest || snapshotArgument is not null || e.Args.Contains("--ui-only", StringComparer.OrdinalIgnoreCase);
        _supervisor = ProcessSupervisor.Create(settings, backendConfig, logs, lifecycleEnabled: !uiOnly);
        var window = new MainWindow(_supervisor, settingsStore, backendConfig, logs);
        _tray = new TrayIconService(window, _supervisor, logs, ExitAsync);
        window.Show();
        if (uiOnly) await _supervisor.ObserveAllAsync();
        else await _supervisor.StartAllAsync();
        if (uiSmokeTest) await RunUiSmokeTestAsync(window, settingsStore, backendConfig, logs);
        if (snapshotArgument is not null) await SaveUiSnapshotAsync(window, snapshotArgument["--ui-snapshot=".Length..]);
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
            var settings = new SettingsWindow(settingsStore, backendConfig) { Owner = owner };
            settings.Show();
            await Task.Delay(800);
            settings.Close();
            logs["controller"].Write("UI smoke: Settings opened and closed");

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

    private async Task ExitAsync()
    {
        if (_supervisor is not null) await _supervisor.StopAllAsync();
        _tray?.Dispose();
        Shutdown();
    }
}
