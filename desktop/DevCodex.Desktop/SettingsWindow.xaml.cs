using System.Windows;
using System.Windows.Input;

namespace DevCodex.Desktop;

public partial class SettingsWindow : Window
{
    private readonly SettingsStore _store; private readonly BackendConfigService _config; private readonly DesktopSettings _settings; private FrpcValues _frpc;
    public SettingsWindow(SettingsStore store, BackendConfigService config)
    {
        InitializeComponent(); _store = store; _config = config; _settings = config.Settings; _frpc = config.LoadFrpc();
        AllowedRoots.Text = string.Join(Environment.NewLine, config.LoadAllowedRoots()); OwnerState.Text = $"Owner credential: {(config.OwnerCredentialConfigured ? "Configured" : "Not configured")}";
        TunnelId.Text = config.LoadTunnelId(); FrpsServer.Text = _frpc.Server; FrpsPort.Text = _frpc.Port.ToString(); RemotePort.Text = _frpc.RemotePort.ToString(); StartWithWindows.IsChecked = _settings.StartWithWindows;
        ManagedRoot.Text = _settings.ManagedRoot; NodePath.Text = _settings.NodeExecutable; CodexPath.Text = _settings.CodexExecutable; DevRoot.Text = _settings.DevCodexRoot; DevConfig.Text = _settings.DevspaceConfigDirectory; TunnelExe.Text = _settings.TunnelExecutable; TunnelConfig.Text = _settings.TunnelConfigDirectory; MobileEntry.Text = _settings.MobileEntry; FrpcExe.Text = _settings.FrpcExecutable; FrpcConfig.Text = _settings.FrpcConfig;
    }
    private void Save_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            _settings.StartWithWindows = StartWithWindows.IsChecked == true; _settings.ManagedRoot = ManagedRoot.Text.Trim(); _settings.NodeExecutable = NodePath.Text.Trim(); _settings.CodexExecutable = CodexPath.Text.Trim(); _settings.DevCodexRoot = DevRoot.Text.Trim(); _settings.DevspaceConfigDirectory = DevConfig.Text.Trim(); _settings.TunnelExecutable = TunnelExe.Text.Trim(); _settings.TunnelConfigDirectory = TunnelConfig.Text.Trim(); _settings.MobileEntry = MobileEntry.Text.Trim(); _settings.FrpcExecutable = FrpcExe.Text.Trim(); _settings.FrpcConfig = FrpcConfig.Text.Trim();
            _frpc = new(FrpsServer.Text.Trim(), int.Parse(FrpsPort.Text), string.IsNullOrWhiteSpace(FrpToken.Password) ? _frpc.Token : FrpToken.Password, int.Parse(RemotePort.Text));
            _config.Save(AllowedRoots.Text.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries), TunnelId.Text, TunnelApiKey.Password, MobilePassword.Password, _frpc); _store.Save(_settings); Result.Text = "Configuration updated · Restart required";
        }
        catch (Exception ex) { Result.Text = ex.Message; }
    }
    private void Minimize_Click(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;
    private void Close_Click(object sender, RoutedEventArgs e) => Close();
    private void TitleBar_MouseLeftButtonDown(object sender, MouseButtonEventArgs e) { if (e.LeftButton == MouseButtonState.Pressed) DragMove(); }
}
