using System.ComponentModel;
using System.Windows;
using System.Windows.Input;

namespace DevCodex.Desktop;

public partial class MainWindow : Window
{
    private readonly ProcessSupervisor _supervisor; private readonly SettingsStore _settingsStore; private readonly BackendConfigService _backendConfig; private readonly LogManager _logs; private bool _allowClose;
    public MainWindow(ProcessSupervisor supervisor, SettingsStore settingsStore, BackendConfigService backendConfig, LogManager logs)
    {
        InitializeComponent(); _supervisor = supervisor; _settingsStore = settingsStore; _backendConfig = backendConfig; _logs = logs; DataContext = supervisor;
    }
    public void ShowAndActivate() { Show(); WindowState = WindowState.Normal; Activate(); }
    protected override void OnClosing(CancelEventArgs e) { if (!_allowClose) { e.Cancel = true; Hide(); } base.OnClosing(e); }
    public void AllowClose() => _allowClose = true;
    private void StartAll_Click(object sender, RoutedEventArgs e) => _supervisor.SubmitStartAll();
    private void StopAll_Click(object sender, RoutedEventArgs e) => _supervisor.SubmitStopAll();
    private void RestartAll_Click(object sender, RoutedEventArgs e) => _supervisor.SubmitRestartAll();
    private void ComponentRestart_Click(object? sender, ComponentStatus component) => _supervisor.SubmitRestart(component.Component);
    private void Logs_Click(object sender, RoutedEventArgs e) => new LogsWindow(_logs) { Owner = this }.Show();
    private void Settings_Click(object sender, RoutedEventArgs e) => new SettingsWindow(_settingsStore, _backendConfig) { Owner = this }.ShowDialog();
    private void Minimize_Click(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;
    private void Close_Click(object sender, RoutedEventArgs e) => Close();
    private void TitleBar_MouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        if (e.ClickCount == 2) WindowState = WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;
        else DragMove();
    }
}
