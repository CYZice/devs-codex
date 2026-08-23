using System.Diagnostics;
using System.Net.Http;
using System.Security.Cryptography;

namespace DevCodex.Desktop;

public sealed record ComponentOperationResult(bool Succeeded, string Message, bool IsExternal = false)
{
    public static ComponentOperationResult Success(string message, bool isExternal = false) => new(true, message, isExternal);
    public static ComponentOperationResult Failure(string message) => new(false, message);
}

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
    public bool HasManagedProcess => Process is { HasExited: false };

    protected ProcessComponentAdapter(ComponentStatus status, RollingLog log, RollingLog controller)
    {
        Status = status;
        Log = log;
        Controller = controller;
    }

    protected abstract ProcessStartInfo CreateStartInfo();
    protected abstract Task<bool> ProbeAsync(CancellationToken cancellationToken);
    // DevCodex can take slightly longer than 25 seconds on a cold Node.js start.
    protected virtual int ReadinessSeconds => 35;

    public async Task<ComponentOperationResult> StartAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (Process is { HasExited: false })
            {
                var healthy = await ProbeAsync(cancellationToken).ConfigureAwait(false);
                Publish(ComponentProcessState.Running, healthy, healthy ? null : $"{Status.Name} is still starting or unhealthy.");
                return healthy
                    ? ComponentOperationResult.Success($"{Status.Name} is already running.")
                    : ComponentOperationResult.Failure($"{Status.Name} is already running but is unhealthy.");
            }

            if (await ProbeAsync(cancellationToken).ConfigureAwait(false))
            {
                const string externalMessage = "A healthy external process was detected and will not be adopted or terminated.";
                Publish(ComponentProcessState.External, true, externalMessage);
                Controller.Write($"{Status.Name}: external process detected; start skipped");
                return ComponentOperationResult.Success(externalMessage, isExternal: true);
            }

            Publish(ComponentProcessState.Starting, null, null);
            var started = new Process { StartInfo = CreateStartInfo(), EnableRaisingEvents = true };
            started.OutputDataReceived += (_, e) => { if (e.Data is not null) Log.Write(e.Data); };
            started.ErrorDataReceived += (_, e) => { if (e.Data is not null) Log.Write("stderr " + e.Data); };
            started.Exited += (_, _) => HandleExit(started);
            Process = started;

            if (!started.Start()) throw new InvalidOperationException($"Unable to start {Status.Name}.");
            started.BeginOutputReadLine();
            started.BeginErrorReadLine();
            Controller.Write($"{Status.Name}: Stopped -> Starting (PID {started.Id})");

            var deadline = DateTime.UtcNow.AddSeconds(ReadinessSeconds);
            while (DateTime.UtcNow < deadline && !started.HasExited)
            {
                if (await ProbeAsync(cancellationToken).ConfigureAwait(false))
                {
                    Publish(ComponentProcessState.Running, true, null);
                    Controller.Write($"{Status.Name}: Starting -> Running, service ready");
                    return ComponentOperationResult.Success($"{Status.Name} is ready.");
                }
                await Task.Delay(750, cancellationToken).ConfigureAwait(false);
            }

            var message = $"{Status.Name} did not become ready within {ReadinessSeconds} seconds.";
            Publish(started.HasExited ? ComponentProcessState.Exited : ComponentProcessState.Running, false, message);
            Controller.Write(message);
            return ComponentOperationResult.Failure(message);
        }
        catch (Exception ex)
        {
            var message = $"{Status.Name} failed to start: {ex.Message}";
            Publish(ComponentProcessState.Exited, false, message);
            Controller.Write(message);
            return ComponentOperationResult.Failure(message);
        }
        finally { _gate.Release(); }
    }

    public async Task<ComponentOperationResult> StopAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (Process is not { HasExited: false } process)
            {
                if (await ProbeAsync(cancellationToken).ConfigureAwait(false))
                {
                    const string message = "A healthy external process was detected and will not be terminated.";
                    Publish(ComponentProcessState.External, true, message);
                    Controller.Write($"{Status.Name}: stop refused for external process");
                    return ComponentOperationResult.Failure(message);
                }

                Publish(ComponentProcessState.Stopped, null, null);
                return ComponentOperationResult.Success($"{Status.Name} is already stopped.");
            }

            Controller.Write($"{Status.Name}: stopping managed PID {process.Id}");
            process.Kill(entireProcessTree: true);
            var waitForExit = process.WaitForExitAsync(cancellationToken);
            var completed = await Task.WhenAny(waitForExit, Task.Delay(TimeSpan.FromSeconds(8), cancellationToken)).ConfigureAwait(false);
            if (completed != waitForExit)
            {
                var message = $"{Status.Name} did not exit within 8 seconds.";
                Publish(ComponentProcessState.Running, false, message);
                Controller.Write(message);
                return ComponentOperationResult.Failure(message);
            }

            process.Dispose();
            if (ReferenceEquals(Process, process)) Process = null;
            Publish(ComponentProcessState.Stopped, null, null);
            Controller.Write($"{Status.Name}: stopped");
            return ComponentOperationResult.Success($"{Status.Name} stopped.");
        }
        catch (Exception ex)
        {
            var message = $"{Status.Name} failed to stop: {ex.Message}";
            Publish(ComponentProcessState.Running, false, message);
            Controller.Write(message);
            return ComponentOperationResult.Failure(message);
        }
        finally { _gate.Release(); }
    }

    public async Task CheckHealthAsync(CancellationToken cancellationToken = default)
    {
        var healthy = await ProbeAsync(cancellationToken).ConfigureAwait(false);
        if (Process is { HasExited: false }) Publish(ComponentProcessState.Running, healthy, healthy ? null : Status.Error);
        else if (healthy) Publish(ComponentProcessState.External, true, "A healthy external process was detected and will not be adopted or terminated.");
        else Publish(ComponentProcessState.Stopped, null, null);
    }

    public async Task ObserveAsync(CancellationToken cancellationToken = default) => await CheckHealthAsync(cancellationToken).ConfigureAwait(false);

    private void HandleExit(Process exitedProcess)
    {
        if (!ReferenceEquals(Process, exitedProcess)) return;
        var exitCode = SafeExitCode(exitedProcess);
        var message = $"{Status.Name} exited with code {exitCode}.";
        Publish(ComponentProcessState.Exited, false, message);
        Controller.Write($"{Status.Name}: Running -> Exited ({exitCode})");
    }

    private void Publish(ComponentProcessState processState, bool? healthy, string? error)
    {
        UiThread.Post(() =>
        {
            Status.ProcessState = processState;
            Status.ServiceState = healthy switch
            {
                true when Status.ConnectionStyle => ComponentServiceState.Connected,
                true => ComponentServiceState.Healthy,
                false when Status.ConnectionStyle => ComponentServiceState.Disconnected,
                false => ComponentServiceState.Unhealthy,
                _ => ComponentServiceState.Unknown,
            };
            Status.Error = error;
        });
    }

    private static int SafeExitCode(Process process) { try { return process.ExitCode; } catch { return -1; } }
}

public sealed class DevCodexAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings;
    private readonly RuntimeSecrets _runtime;
    public DevCodexAdapter(DesktopSettings settings, RuntimeSecrets runtime, LogManager logs) : base(new(ManagedComponent.DevCodex, "DevCodex", "D"), logs["devcodex"], logs["controller"]) { _settings = settings; _runtime = runtime; }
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
    internal static ProcessStartInfo BaseInfo(string file, string working) => new(file) { WorkingDirectory = working, UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
}

public sealed class TunnelAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings;
    private readonly BackendConfigService _config;
    private readonly RuntimeSecrets _runtime;
    public TunnelAdapter(DesktopSettings settings, BackendConfigService config, RuntimeSecrets runtime, LogManager logs) : base(new(ManagedComponent.Tunnel, "Secure MCP Tunnel", "↗", true), logs["tunnel"], logs["controller"]) { _settings = settings; _config = config; _runtime = runtime; }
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
}

public sealed class MobileAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings;
    private readonly BackendConfigService _config;
    public MobileAdapter(DesktopSettings settings, BackendConfigService config, LogManager logs) : base(new(ManagedComponent.Mobile, "Codex Mobile", "M"), logs["mobile"], logs["controller"]) { _settings = settings; _config = config; }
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
}

public sealed class FrpcAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings;
    private readonly BackendConfigService _config;
    public FrpcAdapter(DesktopSettings settings, BackendConfigService config, LogManager logs) : base(new(ManagedComponent.Frpc, "FRPC", "F", true), logs["frpc"], logs["controller"]) { _settings = settings; _config = config; }
    protected override ProcessStartInfo CreateStartInfo()
    {
        var info = DevCodexAdapter.BaseInfo(_settings.FrpcExecutable, Path.GetDirectoryName(_settings.FrpcExecutable)!);
        info.ArgumentList.Add("-c"); info.ArgumentList.Add(_settings.FrpcConfig); return info;
    }
    protected override Task<bool> ProbeAsync(CancellationToken token)
    {
        var pid = Process is { HasExited: false } ? Process.Id : ProcessDiscovery.ByName("frpc");
        return Task.FromResult(pid is not null && ProcessDiscovery.HasEstablishedConnection(pid.Value));
    }
}

internal static class Health
{
    private static readonly HttpClient Client = new() { Timeout = TimeSpan.FromSeconds(3) };
    public static async Task<bool> HttpAsync(string url, CancellationToken token)
    {
        try { using var response = await Client.GetAsync(url, token).ConfigureAwait(false); return response.IsSuccessStatusCode; }
        catch { return false; }
    }
}

internal static class ProcessDiscovery
{
    public static int? ByName(string name)
    {
        foreach (var process in Process.GetProcessesByName(name))
        {
            try
            {
                if (!process.HasExited) return process.Id;
            }
            catch (System.ComponentModel.Win32Exception) { return process.Id; }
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
            using var process = Process.Start(new ProcessStartInfo("netstat.exe", "-ano -p tcp") { UseShellExecute = false, RedirectStandardOutput = true, CreateNoWindow = true });
            var text = process!.StandardOutput.ReadToEnd();
            process.WaitForExit(3000);
            return text.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries);
        }
        catch { return []; }
    }
}
