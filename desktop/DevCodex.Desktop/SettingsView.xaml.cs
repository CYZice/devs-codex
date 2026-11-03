using System.Windows;
using System.Windows.Controls;

namespace DevCodex.Desktop;

public partial class SettingsView : System.Windows.Controls.UserControl
{
    private readonly SettingsStore _store;
    private readonly BackendConfigService _config;
    private readonly DesktopSettings _settings;
    private FrpcValues _frpc;

    public SettingsView(SettingsStore store, BackendConfigService config)
    {
        InitializeComponent();
        _store = store;
        _config = config;
        _settings = config.Settings;
        _frpc = config.LoadFrpc();
        OwnerCredential.IsEditable = false;
        Reload();
    }

    public event EventHandler? CloseRequested;

    public void Reload()
    {
        _frpc = _config.LoadFrpc();
        AllowedRoots.Text = string.Join(Environment.NewLine, _config.LoadAllowedRoots());
        OwnerCredential.Value = _config.GetOwnerCredential() ?? "";
        TunnelId.Text = _config.LoadTunnelId();
        TunnelApiKey.Value = _config.GetTunnelApiKey() ?? "";
        MobilePassword.Value = _config.GetMobilePassword() ?? "";
        FrpsServer.Text = _frpc.Server;
        FrpsPort.Text = _frpc.Port.ToString();
        FrpToken.Value = _frpc.Token;
        RemotePort.Text = _frpc.RemotePort.ToString();
        StartWithWindows.IsChecked = _settings.StartWithWindows;
        StartRemoteMcp.IsChecked = _settings.StartRemoteMcp;
        ManagedRoot.Text = _settings.ManagedRoot;
        NodePath.Text = _settings.NodeExecutable;
        CodexPath.Text = _settings.CodexExecutable;
        DevRoot.Text = _settings.DevCodexRoot;
        DevConfig.Text = _settings.DevspaceConfigDirectory;
        TunnelExe.Text = _settings.TunnelExecutable;
        TunnelConfig.Text = _settings.TunnelConfigDirectory;
        MobileEntry.Text = _settings.MobileEntry;
        FrpcExe.Text = _settings.FrpcExecutable;
        FrpcConfig.Text = _settings.FrpcConfig;
        Result.Text = "";
    }

    private void Save_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            _settings.StartWithWindows = StartWithWindows.IsChecked == true;
            _settings.StartRemoteMcp = StartRemoteMcp.IsChecked == true;
            _settings.ManagedRoot = ManagedRoot.Text.Trim();
            _settings.NodeExecutable = NodePath.Text.Trim();
            _settings.CodexExecutable = CodexPath.Text.Trim();
            _settings.DevCodexRoot = DevRoot.Text.Trim();
            _settings.DevspaceConfigDirectory = DevConfig.Text.Trim();
            _settings.TunnelExecutable = TunnelExe.Text.Trim();
            _settings.TunnelConfigDirectory = TunnelConfig.Text.Trim();
            _settings.MobileEntry = MobileEntry.Text.Trim();
            _settings.FrpcExecutable = FrpcExe.Text.Trim();
            _settings.FrpcConfig = FrpcConfig.Text.Trim();
            _frpc = new(
                FrpsServer.Text.Trim(),
                int.Parse(FrpsPort.Text),
                string.IsNullOrWhiteSpace(FrpToken.Value) ? _frpc.Token : FrpToken.Value,
                int.Parse(RemotePort.Text));
            _config.Save(
                AllowedRoots.Text.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries),
                TunnelId.Text,
                TunnelApiKey.Value,
                MobilePassword.Value,
                _frpc);
            _store.Save(_settings);
            Result.Text = "Configuration updated · Restart required";
        }
        catch (Exception ex)
        {
            Result.Text = ex.Message;
        }
    }

    private void Back_Click(object sender, RoutedEventArgs e) => CloseRequested?.Invoke(this, EventArgs.Empty);
}
