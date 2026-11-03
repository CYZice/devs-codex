using System.ComponentModel;
using System.Windows;
using System.Windows.Input;

namespace DevCodex.Desktop;

public partial class MainWindow : Window
{
    public string BuildLabel { get; } = BuildVersionLabel();
    private static string BuildVersionLabel()
    {
        var version = System.Reflection.CustomAttributeExtensions.GetCustomAttribute<System.Reflection.AssemblyInformationalVersionAttribute>(typeof(MainWindow).Assembly)?.InformationalVersion ?? "local";
        var revision = version.Split('+').Last();
        return $"Build {revision[..Math.Min(7, revision.Length)]}";
    }
    private readonly ProcessSupervisor _supervisor; private readonly SettingsStore _settingsStore; private readonly BackendConfigService _backendConfig; private readonly LogManager _logs; private bool _allowClose; private SettingsView? _settingsView;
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
    private void ComponentStart_Click(object? sender, ComponentStatus component) => _supervisor.SubmitStart(component.Component);
    private void ComponentStop_Click(object? sender, ComponentStatus component) => _supervisor.SubmitStop(component.Component);
    private void Logs_Click(object sender, RoutedEventArgs e) => new LogsWindow(_logs) { Owner = this }.Show();
    private void Overview_Click(object sender, RoutedEventArgs e) => ShowOverviewPage();
    private void Settings_Click(object sender, RoutedEventArgs e) => ShowSettingsPage();
    public void ShowSettingsPage()
    {
        _settingsView ??= CreateSettingsView();
        _settingsView.Reload();
        SettingsHost.Content = _settingsView;
        OverviewPage.Visibility = Visibility.Collapsed;
        SettingsHost.Visibility = Visibility.Visible;
        OverviewNavButton.Tag = null;
        SettingsNavButton.Tag = "Active";
    }
    public void ShowOverviewPage()
    {
        SettingsHost.Visibility = Visibility.Collapsed;
        OverviewPage.Visibility = Visibility.Visible;
        SettingsNavButton.Tag = null;
        OverviewNavButton.Tag = "Active";
    }
    private SettingsView CreateSettingsView()
    {
        var view = new SettingsView(_settingsStore, _backendConfig);
        view.CloseRequested += (_, _) => ShowOverviewPage();
        return view;
    }
    private void Minimize_Click(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;
    private void Close_Click(object sender, RoutedEventArgs e) => Close();
    private void TitleBar_MouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        if (e.ClickCount == 2) WindowState = WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;
        else DragMove();
    }
}
