using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;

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
    private readonly ManagedProcessRegistry _registry;
    protected Process? Process;
    protected readonly RollingLog Log;
    protected readonly RollingLog Controller;
    public ComponentStatus Status { get; }
    public bool HasManagedProcess => Process is { HasExited: false };
    public bool IsHealthy { get; private set; }
    public bool IsExternalProcess { get; private set; }
    protected string? ProbeError { get; set; }

    protected ProcessComponentAdapter(ComponentStatus status, RollingLog log, RollingLog controller, ManagedProcessRegistry registry)
    {
        Status = status;
        Log = log;
        Controller = controller;
        _registry = registry;
    }

    protected abstract ProcessStartInfo CreateStartInfo();
    protected abstract Task<bool> ProbeAsync(CancellationToken cancellationToken);
    protected virtual Task PrepareStartAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    // DevCodex can take slightly longer than 25 seconds on a cold Node.js start.
    protected virtual int ReadinessSeconds => 35;

    public async Task<ComponentOperationResult> StartAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            TryAdoptRecordedProcess();
            if (Process is { HasExited: false })
            {
                var healthy = await ProbeAsync(cancellationToken).ConfigureAwait(false);
                Publish(ComponentProcessState.Running, healthy, healthy ? null : ProbeError ?? $"{Status.Name} is still starting or unhealthy.");
                return healthy
                    ? ComponentOperationResult.Success($"{Status.Name} is already running.")
                    : ComponentOperationResult.Failure($"{Status.Name} is already running but is unhealthy.");
            }

            var externalHealthy = await ProbeAsync(cancellationToken).ConfigureAwait(false);
            if (externalHealthy)
            {
                const string externalMessage = "A healthy external process was detected and will not be adopted or terminated.";
                Publish(ComponentProcessState.External, true, externalMessage);
                Controller.Write($"{Status.Name}: external process detected; start skipped");
                return ComponentOperationResult.Success(externalMessage, isExternal: true);
            }
            if (IsExternalProcess)
            {
                const string externalOwnerMessage = "An unhealthy external process is still the recorded owner. Restart it explicitly before DevCodex starts a replacement.";
                Publish(ComponentProcessState.External, false, externalOwnerMessage);
                return ComponentOperationResult.Failure(externalOwnerMessage);
            }

            await PrepareStartAsync(cancellationToken).ConfigureAwait(false);
            Publish(ComponentProcessState.Starting, null, null);
            var started = new Process { StartInfo = CreateStartInfo(), EnableRaisingEvents = true };
            started.OutputDataReceived += (_, e) => { if (e.Data is not null) Log.Write(e.Data); };
            started.ErrorDataReceived += (_, e) => { if (e.Data is not null) Log.Write("stderr " + e.Data); };
            started.Exited += (_, _) => HandleExit(started);
            Process = started;

            if (!started.Start()) throw new InvalidOperationException($"Unable to start {Status.Name}.");
            _registry.Record(Status.Component, started);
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

            if (!started.HasExited && await ProbeAsync(cancellationToken).ConfigureAwait(false))
            {
                Publish(ComponentProcessState.Running, true, null);
                Controller.Write($"{Status.Name}: became ready at the startup deadline");
                return ComponentOperationResult.Success($"{Status.Name} is ready.");
            }

            var message = ProbeError ?? $"{Status.Name} did not become ready within {ReadinessSeconds} seconds.";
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
            TryAdoptRecordedProcess();
            if (Process is not { HasExited: false } process)
            {
                var externalHealthy = await ProbeAsync(cancellationToken).ConfigureAwait(false);
                if (externalHealthy)
                {
                    const string message = "An external process was detected and will not be terminated.";
                    Publish(ComponentProcessState.External, externalHealthy, message);
                    Controller.Write($"{Status.Name}: stop refused for external process");
                    return ComponentOperationResult.Failure(message);
                }

                // IsExternalProcess can be stale after an externally-owned process exits.
                // An explicit restart has just re-probed the component, so clear that
                // stale ownership marker and let StartAsync launch a replacement.
                IsExternalProcess = false;
                _registry.Remove(Status.Component);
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

            var processId = process.Id;
            process.Dispose();
            if (ReferenceEquals(Process, process)) Process = null;
            _registry.Remove(Status.Component, processId);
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
        TryAdoptRecordedProcess();
        var wasExternal = Process is null && IsExternalProcess;
        var healthy = await ProbeAsync(cancellationToken).ConfigureAwait(false);
        if (Process is { HasExited: false }) Publish(ComponentProcessState.Running, healthy, healthy ? null : ProbeError ?? Status.Error ?? $"{Status.Name} is unhealthy.");
        else if (healthy) Publish(ComponentProcessState.External, true, "A healthy external process was detected and will not be adopted or terminated.");
        else if (wasExternal) Publish(ComponentProcessState.External, false, "The external process is no longer healthy and cannot be managed safely.");
        else Publish(ComponentProcessState.Stopped, null, null);
    }

    public async Task ObserveAsync(CancellationToken cancellationToken = default) => await CheckHealthAsync(cancellationToken).ConfigureAwait(false);

    private void HandleExit(Process exitedProcess)
    {
        if (!ReferenceEquals(Process, exitedProcess)) return;
        var exitCode = SafeExitCode(exitedProcess);
        var message = $"{Status.Name} exited with code {exitCode}.";
        _registry.Remove(Status.Component, SafeProcessId(exitedProcess));
        Publish(ComponentProcessState.Exited, false, message);
        Controller.Write($"{Status.Name}: Running -> Exited ({exitCode})");
    }

    private void Publish(ComponentProcessState processState, bool? healthy, string? error)
    {
        IsHealthy = healthy == true;
        IsExternalProcess = processState == ComponentProcessState.External;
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
    private static int? SafeProcessId(Process process) { try { return process.Id; } catch { return null; } }

    private void TryAdoptRecordedProcess()
    {
        if (Process is { HasExited: false } || !_registry.TryGet(Status.Component, out var record)) return;
        try
        {
            var candidate = Process.GetProcessById(record.ProcessId);
            var expectedExecutable = Path.GetFullPath(CreateStartInfo().FileName);
            var actualExecutable = Path.GetFullPath(candidate.MainModule?.FileName ?? "");
            var startDifference = Math.Abs((candidate.StartTime.ToUniversalTime() - record.StartTimeUtc).TotalSeconds);
            if (candidate.HasExited || startDifference > 1 || !actualExecutable.Equals(expectedExecutable, StringComparison.OrdinalIgnoreCase))
            {
                candidate.Dispose();
                _registry.Remove(Status.Component, record.ProcessId);
                return;
            }

            candidate.EnableRaisingEvents = true;
            candidate.Exited += (_, _) => HandleExit(candidate);
            Process = candidate;
            Controller.Write($"{Status.Name}: adopted recorded PID {candidate.Id}");
        }
        catch
        {
            _registry.Remove(Status.Component, record.ProcessId);
        }
    }
}

public sealed class DevCodexAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings;
    private readonly RuntimeSecrets _runtime;
    public DevCodexAdapter(DesktopSettings settings, RuntimeSecrets runtime, LogManager logs, ManagedProcessRegistry registry) : base(new(ManagedComponent.DevCodex, "DevCodex", "D"), logs["devcodex"], logs["controller"], registry) { _settings = settings; _runtime = runtime; }
    protected override int ReadinessSeconds => 75;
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
    private static readonly TimeSpan MaximumControlPlaneSilence = TimeSpan.FromMinutes(5);
    private readonly DesktopSettings _settings;
    private readonly BackendConfigService _config;
    private readonly RuntimeSecrets _runtime;
    private string? _controlPlaneProxy;
    public TunnelAdapter(DesktopSettings settings, BackendConfigService config, RuntimeSecrets runtime, LogManager logs, ManagedProcessRegistry registry) : base(new(ManagedComponent.Tunnel, "Secure MCP Tunnel", "↗", true), logs["tunnel"], logs["controller"], registry) { _settings = settings; _config = config; _runtime = runtime; }
    protected override int ReadinessSeconds => 90;
    protected override async Task PrepareStartAsync(CancellationToken cancellationToken)
    {
        _controlPlaneProxy = await TunnelProxySelector.SelectAsync(cancellationToken).ConfigureAwait(false);
    }
    protected override ProcessStartInfo CreateStartInfo()
    {
        var apiKey = _config.GetTunnelApiKey() ?? throw new InvalidOperationException("Tunnel Runtime API Key is not configured.");
        var id = _config.LoadTunnelId(); if (string.IsNullOrWhiteSpace(id)) throw new InvalidOperationException("Tunnel ID is not configured.");
        var info = DevCodexAdapter.BaseInfo(_settings.TunnelExecutable, Path.GetDirectoryName(_settings.TunnelExecutable)!);
        foreach (var value in new[] { "run", "--control-plane.api-key", "env:CONTROL_PLANE_API_KEY", "--control-plane.tunnel-id", id, "--health.listen-addr", "127.0.0.1:8080", "--mcp.server-url", "url=http://127.0.0.1:7676/mcp,channel=main", "--mcp.connection-max-ttl", "24h", "--mcp.extra-headers=X-DevSpace-Tunnel-Token:env:DEVSPACE_TUNNEL_AUTH_TOKEN", "--log.level", "info", "--log.format", "json" }) info.ArgumentList.Add(value);
        if (_controlPlaneProxy is not null)
        {
            info.ArgumentList.Add("--control-plane.http-proxy");
            info.ArgumentList.Add(_controlPlaneProxy);
        }
        info.Environment["CONTROL_PLANE_API_KEY"] = apiKey; info.Environment["DEVSPACE_TUNNEL_AUTH_TOKEN"] = _runtime.TunnelAuthToken;
        return info;
    }
    protected override async Task<bool> ProbeAsync(CancellationToken token)
    {
        var readiness = Health.HttpAsync("http://127.0.0.1:8080/readyz", token);
        var devspace = Health.HttpAsync("http://127.0.0.1:7676/healthz", token);
        var metrics = Health.TextAsync("http://127.0.0.1:8080/metrics", token);
        await Task.WhenAll([readiness, devspace, metrics]).ConfigureAwait(false);

        if (!await readiness.ConfigureAwait(false)) return Fail("Tunnel readiness endpoint is unavailable.");
        if (!await devspace.ConfigureAwait(false)) return Fail("DevCodex readiness endpoint is unavailable.");

        var status = TunnelMetrics.Evaluate(await metrics.ConfigureAwait(false), DateTimeOffset.UtcNow, MaximumControlPlaneSilence);
        ProbeError = status.Healthy ? null : status.Message;
        return status.Healthy;
    }

    private bool Fail(string message)
    {
        ProbeError = message;
        return false;
    }
}

public static class TunnelProxySelector
{
    private const string ControlPlaneUrl = "https://api.openai.com";

    public static async Task<string?> SelectAsync(CancellationToken cancellationToken = default)
    {
        if (await CanReachAsync(proxy: null, cancellationToken).ConfigureAwait(false)) return null;

        var proxy = SystemProxyResolver.ResolveHttpProxy();
        var proxyReachable = proxy is not null && await CanReachAsync(proxy, cancellationToken).ConfigureAwait(false);
        return Choose(directReachable: false, proxyReachable, proxy);
    }

    public static string? Choose(bool directReachable, bool proxyReachable, string? proxy)
    {
        if (directReachable) return null;
        return proxy is not null && proxyReachable ? proxy : null;
    }

    private static async Task<bool> CanReachAsync(string? proxy, CancellationToken cancellationToken)
    {
        using var handler = new HttpClientHandler { UseProxy = proxy is not null, Proxy = proxy is null ? null : new WebProxy(proxy) };
        using var client = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(5) };
        try
        {
            using var response = await client.GetAsync(ControlPlaneUrl, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
            return true;
        }
        catch
        {
            return false;
        }
    }
}

public sealed class MobileAdapter : ProcessComponentAdapter
{
    private readonly DesktopSettings _settings;
    private readonly BackendConfigService _config;
    public MobileAdapter(DesktopSettings settings, BackendConfigService config, LogManager logs, ManagedProcessRegistry registry) : base(new(ManagedComponent.Mobile, "Codex Mobile", "M"), logs["mobile"], logs["controller"], registry) { _settings = settings; _config = config; }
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
    public FrpcAdapter(DesktopSettings settings, BackendConfigService config, LogManager logs, ManagedProcessRegistry registry) : base(new(ManagedComponent.Frpc, "FRPC", "F", true), logs["frpc"], logs["controller"], registry) { _settings = settings; _config = config; }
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

    public static async Task<string?> TextAsync(string url, CancellationToken token)
    {
        try
        {
            using var response = await Client.GetAsync(url, token).ConfigureAwait(false);
            return response.IsSuccessStatusCode ? await response.Content.ReadAsStringAsync(token).ConfigureAwait(false) : null;
        }
        catch { return null; }
    }

    public static async Task<bool> AllHttpAsync(CancellationToken token, params string[] urls)
    {
        var checks = await Task.WhenAll(urls.Select(url => HttpAsync(url, token))).ConfigureAwait(false);
        return checks.All(result => result);
    }
}

public sealed record TunnelControlPlaneStatus(bool Healthy, DateTimeOffset? LastSuccess, string Message);

public static class TunnelMetrics
{
    private const string LastSuccessMetric = "commands_poll_last_successful_timestamp_seconds";

    public static TunnelControlPlaneStatus Evaluate(string? metrics, DateTimeOffset now, TimeSpan maximumSilence)
    {
        if (string.IsNullOrWhiteSpace(metrics))
            return new(false, null, "Tunnel metrics endpoint is unavailable.");

        foreach (var rawLine in metrics.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries))
        {
            var line = rawLine.Trim();
            if (!line.StartsWith(LastSuccessMetric, StringComparison.Ordinal)) continue;
            var separator = line.LastIndexOf(' ');
            if (separator < 0 || !double.TryParse(line[(separator + 1)..], NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds))
                return new(false, null, "Tunnel control-plane success timestamp is invalid.");

            DateTimeOffset lastSuccess;
            try { lastSuccess = DateTimeOffset.FromUnixTimeSeconds(checked((long)seconds)); }
            catch { return new(false, null, "Tunnel control-plane success timestamp is out of range."); }

            var age = now - lastSuccess;
            if (age < TimeSpan.FromMinutes(-1))
                return new(false, lastSuccess, "Tunnel control-plane success timestamp is in the future.");
            if (age > maximumSilence)
                return new(false, lastSuccess, $"Tunnel control plane has not completed a successful poll for {FormatAge(age)}.");
            return new(true, lastSuccess, $"Tunnel control plane last succeeded {FormatAge(age)} ago.");
        }

        return new(false, null, "Tunnel metrics do not contain a successful control-plane poll.");
    }

    private static string FormatAge(TimeSpan age)
    {
        if (age < TimeSpan.Zero) age = TimeSpan.Zero;
        return age.TotalHours >= 1
            ? $"{(int)age.TotalHours}h {age.Minutes}m"
            : age.TotalMinutes >= 1 ? $"{(int)age.TotalMinutes}m {age.Seconds}s" : $"{Math.Max(0, (int)age.TotalSeconds)}s";
    }
}

public sealed record ManagedProcessRecord(int ProcessId, DateTime StartTimeUtc, string ExecutablePath);

public sealed class ManagedProcessRegistry
{
    private readonly object _sync = new();
    private readonly string _path;
    private Dictionary<ManagedComponent, ManagedProcessRecord> _records;

    public ManagedProcessRegistry(string path)
    {
        _path = path;
        try
        {
            _records = File.Exists(path)
                ? JsonSerializer.Deserialize<Dictionary<ManagedComponent, ManagedProcessRecord>>(File.ReadAllText(path)) ?? []
                : [];
        }
        catch { _records = []; }
    }

    public bool TryGet(ManagedComponent component, out ManagedProcessRecord record)
    {
        lock (_sync) return _records.TryGetValue(component, out record!);
    }

    public void Record(ManagedComponent component, Process process)
    {
        try
        {
            var executable = process.MainModule?.FileName ?? process.StartInfo.FileName;
            lock (_sync)
            {
                _records[component] = new(process.Id, process.StartTime.ToUniversalTime(), Path.GetFullPath(executable));
                Save();
            }
        }
        catch { }
    }

    public void Remove(ManagedComponent component, int? expectedProcessId = null)
    {
        try
        {
            lock (_sync)
            {
                if (!_records.TryGetValue(component, out var existing) || expectedProcessId is not null && existing.ProcessId != expectedProcessId) return;
                _records.Remove(component);
                Save();
            }
        }
        catch { }
    }

    private void Save()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
        var temporary = _path + ".tmp";
        File.WriteAllText(temporary, JsonSerializer.Serialize(_records, new JsonSerializerOptions { WriteIndented = true }));
        File.Move(temporary, _path, true);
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
