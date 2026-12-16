using System.Windows;
using System.Windows.Controls;

namespace DevCodex.Desktop;

public partial class SettingsView : System.Windows.Controls.UserControl
{
    private readonly SettingsStore _store;
    private readonly BackendConfigService _config;
    private readonly DesktopSettings _settings;

    public SettingsView(SettingsStore store, BackendConfigService config)
    {
        InitializeComponent();
        _store = store;
        _config = config;
        _settings = config.Settings;
        OwnerCredential.IsEditable = false;
        Reload();
    }

    public event EventHandler? CloseRequested;

    public void Reload()
    {
        AllowedRoots.Text = string.Join(Environment.NewLine, _config.LoadAllowedRoots());
        OwnerCredential.Value = _config.GetOwnerCredential() ?? "";
        TunnelId.Text = _config.LoadTunnelId();
        TunnelApiKey.Value = _config.GetTunnelApiKey() ?? "";
        StartWithWindows.IsChecked = _settings.StartWithWindows;
        StartRemoteMcp.IsChecked = _settings.StartRemoteMcp;
        ManagedRoot.Text = _settings.ManagedRoot;
        NodePath.Text = _settings.NodeExecutable;
        DevRoot.Text = _settings.DevCodexRoot;
        DevConfig.Text = _settings.DevspaceConfigDirectory;
        TunnelExe.Text = _settings.TunnelExecutable;
        TunnelConfig.Text = _settings.TunnelConfigDirectory;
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
            _settings.DevCodexRoot = DevRoot.Text.Trim();
            _settings.DevspaceConfigDirectory = DevConfig.Text.Trim();
            _settings.TunnelExecutable = TunnelExe.Text.Trim();
            _settings.TunnelConfigDirectory = TunnelConfig.Text.Trim();
            _config.Save(
                AllowedRoots.Text.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries),
                TunnelId.Text,
                TunnelApiKey.Value);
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
