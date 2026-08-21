using System.Diagnostics;
using System.Net.Http;
using System.Security.Cryptography;

namespace DevCodex.Desktop;

public sealed class RuntimeSecrets
{
    public string TunnelAuthToken { get; }

    public RuntimeSecrets(SecretStore secrets)
    {
        var existing = secrets.Get("TunnelAuthToken");
        if (string.IsNullOrWhiteSpace(existing))
        {
            existing = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
            secrets.Set("TunnelAuthToken", existing);
        }
        TunnelAuthToken = existing;
    }
}

public abstract class ProcessComponentAdapter
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    protected Process? Process;
    protected readonly RollingLog Log;
    protected readonly RollingLog Controller;
    public ComponentStatus Status { get; }

    protected ProcessComponentAdapter(ComponentStatus status, RollingLog log, RollingLog controller)
    {
        Status = status; Log = log; Controller = controller;
    }
    protected abstract ProcessStartInfo CreateStartInfo();
    protected abstract Task<bool> ProbeAsync(CancellationToken cancellationToken);
    protected virtual int ReadinessSeconds => 25;
    protected virtual int? ExistingPid() => null;

    public async Task StartAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken);
        try
        {
            if (Process is { HasExited: false }) return;
            if (await ProbeAsync(cancellationToken))
            {
                AttachExisting(); SetProcess(ComponentProcessState.Running); SetService(true); return;
            }

            SetProcess(ComponentProcessState.Starting); SetService(null);
            Process = new Process { StartInfo = CreateStartInfo(), EnableRaisingEvents = true };
            Process.OutputDataReceived += (_, e) => { if (e.Data is not null) Log.Write(e.Data); };
            Process.ErrorDataReceived += (_, e) => { if (e.Data is not null) Log.Write("stderr " + e.Data); };
            Process.Exited += (_, _) => System.Windows.Application.Current.Dispatcher.Invoke(() =>
            {
                SetProcess(ComponentProcessState.Exited); SetService(false);
                Status.Error = $"{Status.Name} exited with code {SafeExitCode()}.";
                Controller.Write($"{Status.Name}: Running -> Exited ({SafeExitCode()})");
            });
            if (!Process.Start()) throw new InvalidOperationException($"Unable to start {Status.Name}.");
            Process.BeginOutputReadLine(); Process.BeginErrorReadLine();
            Controller.Write($"{Status.Name}: Stopped -> Starting (PID {Process.Id})");

            var deadline = DateTime.UtcNow.AddSeconds(ReadinessSeconds);
            while (DateTime.UtcNow < deadline && !Process.HasExited)
            {
                if (await ProbeAsync(cancellationToken))
                {
                    SetProcess(ComponentProcessState.Running); SetService(true); Status.Error = null;
                    Controller.Write($"{Status.Name}: Starting -> Running, service ready"); return;
                }
                await Task.Delay(750, cancellationToken);
            }
            SetProcess(Process.HasExited ? ComponentProcessState.Exited : ComponentProcessState.Running); SetService(false);
            Status.Error = $"{Status.Name} did not become ready within {ReadinessSeconds} seconds."; Controller.Write(Status.Error);
        }
        catch (Exception ex)
        {
            SetProcess(ComponentProcessState.Exited); SetService(false); Status.Error = ex.Message; Controller.Write($"{Status.Name}: start failed: {ex.Message}");
        }
        finally { _gate.Release(); }
    }

    public async Task StopAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken);
        try
        {
            AttachExisting();
            if (Process is { HasExited: false })
            {
                Controller.Write($"{Status.Name}: stopping PID {Process.Id}");
                Process.Kill(true);
                await Task.WhenAny(Process.WaitForExitAsync(cancellationToken), Task.Delay(TimeSpan.FromSeconds(8), cancellationToken));
            }
            Process?.Dispose(); Process = null; SetProcess(ComponentProcessState.Stopped); SetService(null); Status.Error = null;
        }
        catch (Exception ex) { Status.Error = ex.Message; Controller.Write($"{Status.Name}: stop failed: {ex.Message}"); }
        finally { _gate.Release(); }
    }

    public async Task CheckHealthAsync(CancellationToken cancellationToken = default)
    {
        if (Status.ProcessState == ComponentProcessState.Stopped) return;
        var old = Status.ServiceState; SetService(await ProbeAsync(cancellationToken));
        if (old != Status.ServiceState) Controller.Write($"{Status.Name}: {old} -> {Status.ServiceState}");
    }

    public async Task ObserveAsync(CancellationToken cancellationToken = default)
    {
        var healthy = await ProbeAsync(cancellationToken);
        if (healthy) { AttachExisting(); SetProcess(ComponentProcessState.Running); SetService(true); }
        else { SetProcess(ComponentProcessState.Stopped); SetService(null); }
    }

    private void AttachExisting()
    {
        if (Process is { HasExited: false }) return;
        var pid = ExistingPid(); if (pid is null) return;
        try { Process = System.Diagnostics.Process.GetProcessById(pid.Value); Process.EnableRaisingEvents = true; }
        catch { Process = null; }
    }
    private int SafeExitCode() { try { return Process?.ExitCode ?? -1; } catch { return -1; } }
    private void SetProcess(ComponentProcessState state) => System.Windows.Application.Current.Dispatcher.Invoke(() => Status.ProcessState = state);
    private void SetService(bool? healthy) => System.Windows.Application.Current.Dispatcher.Invoke(() => Status.ServiceState = healthy switch
    {
        true when Status.ConnectionStyle => ComponentServiceState.Connected,
        true => ComponentServiceState.Healthy,
        false when Status.ConnectionStyle => ComponentServiceState.Disconnected,
        false => ComponentServiceState.Unhealthy,
        null => ComponentServiceState.Unknown,
    });
}

public sealed class DevCodexAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings; private readonly RuntimeSecrets _runtime;
    public DevCodexAdapter(DesktopSettings settings, RuntimeSecrets runtime, LogManager logs) : base(new("DevCodex", "D"), logs["devcodex"], logs["controller"]) { _settings = settings; _runtime = runtime; }
    protected override ProcessStartInfo CreateStartInfo()
    {
        var info = BaseInfo(_settings.NodeExecutable, _settings.DevCodexRoot);
        info.ArgumentList.Add("dist/cli.js"); info.ArgumentList.Add("serve");
        info.Environment["HOST"] = "127.0.0.1"; info.Environment["PORT"] = "7676";
        info.Environment["DEVSPACE_TOOL_MODE"] = "codex"; info.Environment["DEVSPACE_WIDGETS"] = "changes";
        info.Environment["DEVSPACE_CODEX_MOBILE_URL"] = "http://127.0.0.1:5900";
        info.Environment["DEVSPACE_TUNNEL_AUTH_TOKEN"] = _runtime.TunnelAuthToken;
        info.Environment["DEVSPACE_CONFIG_DIR"] = _settings.DevspaceConfigDirectory;
        info.Environment["DEVSPACE_STATE_DIR"] = _settings.DevspaceStateDirectory;
        info.Environment["DEVSPACE_WORKTREE_ROOT"] = Path.Combine(_settings.DevspaceStateDirectory, "worktrees");
        return info;
    }
    protected override Task<bool> ProbeAsync(CancellationToken token) => Health.HttpAsync("http://127.0.0.1:7676/healthz", token);
    protected override int? ExistingPid() => ProcessDiscovery.ListeningPid(7676);
    internal static ProcessStartInfo BaseInfo(string file, string working) => new(file) { WorkingDirectory = working, UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
}

public sealed class TunnelAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings; private readonly BackendConfigService _config; private readonly RuntimeSecrets _runtime;
    public TunnelAdapter(DesktopSettings settings, BackendConfigService config, RuntimeSecrets runtime, LogManager logs) : base(new("Secure MCP Tunnel", "↗", true), logs["tunnel"], logs["controller"]) { _settings = settings; _config = config; _runtime = runtime; }
    protected override ProcessStartInfo CreateStartInfo()
    {
        var apiKey = _config.GetTunnelApiKey() ?? throw new InvalidOperationException("Tunnel Runtime API Key is not configured.");
        var id = _config.LoadTunnelId(); if (string.IsNullOrWhiteSpace(id)) throw new InvalidOperationException("Tunnel ID is not configured.");
        var info = DevCodexAdapter.BaseInfo(_settings.TunnelExecutable, Path.GetDirectoryName(_settings.TunnelExecutable)!);
        foreach (var value in new[] { "run", "--control-plane.api-key", "env:CONTROL_PLANE_API_KEY", "--control-plane.tunnel-id", id, "--health.listen-addr", "127.0.0.1:8080", "--mcp.server-url", "url=http://127.0.0.1:7676/mcp,channel=main", "--mcp.connection-max-ttl", "24h", "--mcp.extra-headers=X-DevSpace-Tunnel-Token:env:DEVSPACE_TUNNEL_AUTH_TOKEN", "--log.level", "info", "--log.format", "json" }) info.ArgumentList.Add(value);
        info.Environment["CONTROL_PLANE_API_KEY"] = apiKey; info.Environment["DEVSPACE_TUNNEL_AUTH_TOKEN"] = _runtime.TunnelAuthToken;
        return info;
    }
    protected override Task<bool> ProbeAsync(CancellationToken token) => Health.HttpAsync("http://127.0.0.1:8080/readyz", token);
    protected override int? ExistingPid() => ProcessDiscovery.ByName("tunnel-client");
}

public sealed class MobileAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings; private readonly BackendConfigService _config;
    public MobileAdapter(DesktopSettings settings, BackendConfigService config, LogManager logs) : base(new("Codex Mobile", "M"), logs["mobile"], logs["controller"]) { _settings = settings; _config = config; }
    protected override ProcessStartInfo CreateStartInfo()
    {
        var password = _config.GetMobilePassword() ?? throw new InvalidOperationException("Codex Mobile password is not configured.");
        var info = DevCodexAdapter.BaseInfo(_settings.NodeExecutable, Path.GetDirectoryName(_settings.MobileEntry)!);
        foreach (var value in new[] { _settings.MobileEntry, "--host", "127.0.0.1", "--port", "5900", "--strict-port", "--no-tunnel", "--no-open", "--no-login", "--password", password, "--sandbox-mode", "workspace-write", "--approval-policy", "on-request" }) info.ArgumentList.Add(value);
        if (File.Exists(_settings.CodexExecutable)) info.Environment["CODEXUI_CODEX_COMMAND"] = _settings.CodexExecutable;
        info.Environment.Remove("CODEX_HOME");
        return info;
    }
    protected override Task<bool> ProbeAsync(CancellationToken token) => Health.HttpAsync("http://127.0.0.1:5900/healthz", token);
    protected override int? ExistingPid() => ProcessDiscovery.ListeningPid(5900);
}

public sealed class FrpcAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings; private readonly BackendConfigService _config;
    public FrpcAdapter(DesktopSettings settings, BackendConfigService config, LogManager logs) : base(new("FRPC", "F", true), logs["frpc"], logs["controller"]) { _settings = settings; _config = config; }
    protected override ProcessStartInfo CreateStartInfo()
    {
        var info = DevCodexAdapter.BaseInfo(_settings.FrpcExecutable, Path.GetDirectoryName(_settings.FrpcExecutable)!);
        info.ArgumentList.Add("-c"); info.ArgumentList.Add(_settings.FrpcConfig); return info;
    }
    protected override Task<bool> ProbeAsync(CancellationToken token)
    {
        var pid = Process is { HasExited: false } ? Process.Id : ExistingPid();
        return Task.FromResult(pid is not null && ProcessDiscovery.HasEstablishedConnection(pid.Value));
    }
    protected override int? ExistingPid() => ProcessDiscovery.ByName("frpc");
}

internal static class Health
{
    private static readonly HttpClient Client = new() { Timeout = TimeSpan.FromSeconds(3) };
    public static async Task<bool> HttpAsync(string url, CancellationToken token)
    {
        try { using var response = await Client.GetAsync(url, token); return response.IsSuccessStatusCode; } catch { return false; }
    }
}

internal static class ProcessDiscovery
{
    public static int? ByName(string name)
    {
        foreach (var process in System.Diagnostics.Process.GetProcessesByName(name))
        {
            try
            {
                if (!process.HasExited) return process.Id;
            }
            catch (System.ComponentModel.Win32Exception)
            {
                // Elevated legacy processes can deny access to HasExited, but their PID is
                // still usable for read-only netstat-based health detection.
                return process.Id;
            }
        }
        return null;
    }
    public static int? ListeningPid(int port)
    {
        foreach (var line in RunNetstat())
        {
            var parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length >= 5 && parts[1].EndsWith(":" + port, StringComparison.Ordinal) && parts[3].Equals("LISTENING", StringComparison.OrdinalIgnoreCase) && int.TryParse(parts[4], out var pid)) return pid;
        }
        return null;
    }
    public static bool HasEstablishedConnection(int pid) => RunNetstat().Any(line =>
    {
        var parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        return parts.Length >= 5 && parts[3].Equals("ESTABLISHED", StringComparison.OrdinalIgnoreCase) && parts[4] == pid.ToString();
    });
    private static string[] RunNetstat()
    {
        try
        {
            var p = System.Diagnostics.Process.Start(new ProcessStartInfo("netstat.exe", "-ano -p tcp") { UseShellExecute = false, RedirectStandardOutput = true, CreateNoWindow = true });
            var text = p!.StandardOutput.ReadToEnd(); p.WaitForExit(3000); return text.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries);
        }
        catch { return []; }
    }
}
