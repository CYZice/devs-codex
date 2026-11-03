using Microsoft.Win32;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace DevCodex.Desktop;

public sealed class DesktopSettings
{
    public string ManagedRoot { get; set; } = AppDiscovery.FindManagedRoot() ?? "";
    public string DevCodexRoot { get; set; } = AppDiscovery.FindDevCodexRoot();
    public string NodeExecutable { get; set; } = AppDiscovery.FindNode();
    public string CodexExecutable { get; set; } = AppDiscovery.FindCodexExecutable();
    public string DevspaceConfigDirectory { get; set; } = AppDiscovery.FindDevspaceConfigDirectory();
    public string DevspaceStateDirectory { get; set; } = AppDiscovery.FindDevspaceStateDirectory();
    public string TunnelExecutable { get; set; } = AppDiscovery.FindTunnelExecutable();
    public string TunnelConfigDirectory { get; set; } = AppDiscovery.FindTunnelConfigDirectory();
    public string MobileEntry { get; set; } = AppDiscovery.FindMobileEntry();
    public string FrpcExecutable { get; set; } = AppDiscovery.FindFrpcExecutable();
    public string FrpcConfig { get; set; } = AppDiscovery.FindFrpcConfig();
    public string LogDirectory { get; set; } = AppDiscovery.FindLogDirectory();
    public bool StartWithWindows { get; set; }
    public bool StartRemoteMcp { get; set; }
}

public static class SystemProxyResolver
{
    private const string InternetSettingsKey = @"Software\Microsoft\Windows\CurrentVersion\Internet Settings";

    public static string? ResolveHttpProxy()
    {
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(InternetSettingsKey);
            if (key?.GetValue("ProxyEnable") is not int enabled || enabled == 0) return EnvironmentProxy();
            var configured = key.GetValue("ProxyServer") as string;
            return NormalizeProxy(SelectProxyValue(configured)) ?? EnvironmentProxy();
        }
        catch
        {
            return EnvironmentProxy();
        }
    }

    public static string? NormalizeProxy(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        value = value.Trim();
        if (value.Contains("=", StringComparison.Ordinal)) value = SelectProxyValue(value) ?? "";
        if (string.IsNullOrWhiteSpace(value)) return null;
        return Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https"
            ? uri.ToString().TrimEnd('/')
            : Uri.TryCreate($"http://{value}", UriKind.Absolute, out uri) && !string.IsNullOrWhiteSpace(uri.Host) && uri.Port > 0
                ? uri.ToString().TrimEnd('/')
                : null;
    }

    private static string? SelectProxyValue(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var entries = value.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var https = entries.FirstOrDefault(x => x.StartsWith("https=", StringComparison.OrdinalIgnoreCase));
        if (https is not null) return https[(https.IndexOf('=') + 1)..];
        var http = entries.FirstOrDefault(x => x.StartsWith("http=", StringComparison.OrdinalIgnoreCase));
        if (http is not null) return http[(http.IndexOf('=') + 1)..];
        return entries.FirstOrDefault(x => !x.Contains('=', StringComparison.Ordinal));
    }

    private static string? EnvironmentProxy() =>
        NormalizeProxy(Environment.GetEnvironmentVariable("HTTPS_PROXY")) ??
        NormalizeProxy(Environment.GetEnvironmentVariable("HTTP_PROXY"));
}

public sealed class SettingsStore
{
    private readonly string _path = Path.Combine(AppDiscovery.FindDesktopDataDirectory(), "settings.json");
    public DesktopSettings Load()
    {
        try { return File.Exists(_path) ? JsonSerializer.Deserialize<DesktopSettings>(File.ReadAllText(_path)) ?? new() : new(); }
        catch { return new(); }
    }
    public void Save(DesktopSettings settings)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
        File.WriteAllText(_path, JsonSerializer.Serialize(settings, new JsonSerializerOptions { WriteIndented = true }));
        using var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
        if (settings.StartWithWindows) key.SetValue("DevCodex Desktop", $"\"{Environment.ProcessPath}\"");
        else key.DeleteValue("DevCodex Desktop", false);
    }
}

public sealed class SecretStore
{
    private readonly string _path = Path.Combine(AppDiscovery.FindDesktopDataDirectory(), "secrets.bin");
    private Dictionary<string, string> _values = new(StringComparer.OrdinalIgnoreCase);
    public SecretStore()
    {
        try
        {
            if (File.Exists(_path)) _values = JsonSerializer.Deserialize<Dictionary<string, string>>(Encoding.UTF8.GetString(Unprotect(File.ReadAllBytes(_path)))) ?? _values;
        }
        catch { _values = new(StringComparer.OrdinalIgnoreCase); }
    }
    public string? Get(string key) => _values.TryGetValue(key, out var value) ? value : null;
    public void Set(string key, string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) _values.Remove(key); else _values[key] = value.Trim();
        Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
        File.WriteAllBytes(_path, Protect(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(_values))));
    }
    private static byte[] Protect(byte[] data) => Transform(data, true);
    private static byte[] Unprotect(byte[] data) => Transform(data, false);
    private static byte[] Transform(byte[] data, bool protect)
    {
        var input = new DataBlob(data);
        try
        {
            DataBlob output;
            var ok = protect
                ? CryptProtectData(ref input, null, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 1, out output)
                : CryptUnprotectData(ref input, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 1, out output);
            if (!ok) throw new InvalidOperationException("Windows data protection failed.");
            try { var result = new byte[output.Length]; Marshal.Copy(output.Data, result, 0, output.Length); return result; }
            finally { LocalFree(output.Data); }
        }
        finally { input.Dispose(); }
    }
    [StructLayout(LayoutKind.Sequential)] private struct DataBlob
    {
        public int Length; public IntPtr Data;
        public DataBlob(byte[] bytes) { Length = bytes.Length; Data = Marshal.AllocHGlobal(bytes.Length); Marshal.Copy(bytes, 0, Data, bytes.Length); }
        public void Dispose() { if (Data != IntPtr.Zero) Marshal.FreeHGlobal(Data); Data = IntPtr.Zero; }
    }
    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CryptProtectData(ref DataBlob input, string? description, IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, out DataBlob output);
    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CryptUnprotectData(ref DataBlob input, IntPtr description, IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, out DataBlob output);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
}

public sealed record FrpcValues(string Server, int Port, string Token, int RemotePort);

public sealed class BackendConfigService
{
    public DesktopSettings Settings { get; }
    public SecretStore Secrets { get; }
    public BackendConfigService(DesktopSettings settings, SecretStore secrets) { Settings = settings; Secrets = secrets; }
    public string DevspaceConfigPath => Path.Combine(Settings.DevspaceConfigDirectory, "config.json");
    public string DevspaceAuthPath => Path.Combine(Settings.DevspaceConfigDirectory, "auth.json");
    public string TunnelIdPath => Path.Combine(Settings.TunnelConfigDirectory, "tunnel-id.txt");
    public string TunnelApiKeyPath => Path.Combine(Settings.TunnelConfigDirectory, "control-plane-api-key.txt");

    public string[] LoadAllowedRoots()
    {
        try { return JsonNode.Parse(File.ReadAllText(DevspaceConfigPath))?["allowedRoots"]?.AsArray().Select(x => x?.GetValue<string>()).Where(x => !string.IsNullOrWhiteSpace(x)).Cast<string>().ToArray() ?? []; }
        catch { return []; }
    }
    public bool OwnerCredentialConfigured => File.Exists(DevspaceAuthPath) && File.ReadAllText(DevspaceAuthPath).Contains("ownerToken", StringComparison.OrdinalIgnoreCase);
    public string? GetOwnerCredential()
    {
        try { return JsonNode.Parse(File.ReadAllText(DevspaceAuthPath))?["ownerToken"]?.GetValue<string>(); }
        catch { return null; }
    }
    public string LoadTunnelId() => File.Exists(TunnelIdPath) ? File.ReadAllText(TunnelIdPath).Trim() : "";
    public string? GetTunnelApiKey() => Secrets.Get("TunnelApiKey") ?? (File.Exists(TunnelApiKeyPath) ? File.ReadAllText(TunnelApiKeyPath).Trim() : null);
    public string? GetMobilePassword() => Secrets.Get("MobilePassword");

    public FrpcValues LoadFrpc()
    {
        var text = File.Exists(Settings.FrpcConfig) ? File.ReadAllText(Settings.FrpcConfig) : "";
        var block = ProxyBlock(text, "codex-windows");
        return new(Match(text, "serverAddr"), IntMatch(text, "serverPort", 7000), Match(text, "auth.token"), IntMatch(block, "remotePort", 15900));
    }
    public void ImportLegacySecretsIfNeeded()
    {
        if (Secrets.Get("MobilePassword") is not null) return;
        var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "CodexRemote", "secrets.ps1");
        if (!File.Exists(path)) return;
        var match = Regex.Match(File.ReadAllText(path), "(?m)^\\s*\\$CodexAppPassword\\s*=\\s*['\"]([^'\"]+)['\"]");
        if (match.Success) Secrets.Set("MobilePassword", match.Groups[1].Value);
    }

    public void Save(string[] roots, string tunnelId, string? apiKey, string? mobilePassword, FrpcValues frpc)
    {
        var root = File.Exists(DevspaceConfigPath) ? JsonNode.Parse(File.ReadAllText(DevspaceConfigPath))?.AsObject() ?? new JsonObject() : new JsonObject();
        root["host"] = "127.0.0.1"; root["port"] = 7676;
        root["allowedRoots"] = new JsonArray(roots.Where(x => !string.IsNullOrWhiteSpace(x)).Select(x => JsonValue.Create(x.Trim())).ToArray());
        Directory.CreateDirectory(Path.GetDirectoryName(DevspaceConfigPath)!);
        File.WriteAllText(DevspaceConfigPath, root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + Environment.NewLine);
        Directory.CreateDirectory(Settings.TunnelConfigDirectory);
        File.WriteAllText(TunnelIdPath, tunnelId.Trim());
        if (!string.IsNullOrWhiteSpace(apiKey)) { Secrets.Set("TunnelApiKey", apiKey); File.WriteAllText(TunnelApiKeyPath, apiKey.Trim()); }
        if (!string.IsNullOrWhiteSpace(mobilePassword)) Secrets.Set("MobilePassword", mobilePassword);
        SaveFrpc(frpc);
    }
    private void SaveFrpc(FrpcValues values)
    {
        var text = File.ReadAllText(Settings.FrpcConfig);
        text = Replace(text, "serverAddr", $"\"{values.Server}\"");
        text = Replace(text, "serverPort", values.Port.ToString());
        text = Replace(text, "auth.token", $"\"{values.Token}\"");
        var block = ProxyBlock(text, "codex-windows");
        text = text.Replace(block, Replace(block, "remotePort", values.RemotePort.ToString()), StringComparison.Ordinal);
        File.WriteAllText(Settings.FrpcConfig, text);
    }
    private static string Replace(string text, string key, string value) => Regex.Replace(text, $"(?m)^\\s*{Regex.Escape(key)}\\s*=.*$", $"{key} = {value}", RegexOptions.None, TimeSpan.FromSeconds(1));
    private static string Match(string text, string key)
    {
        var match = Regex.Match(text, $"(?m)^\\s*{Regex.Escape(key)}\\s*=\\s*(?:\"([^\"]*)\"|(\\d+))");
        return match.Groups[1].Success ? match.Groups[1].Value : match.Groups[2].Value;
    }
    private static int IntMatch(string text, string key, int fallback) => int.TryParse(Match(text, key), out var value) ? value : fallback;
    private static string ProxyBlock(string text, string name)
    {
        var match = Regex.Match(text, $"(?ms)^\\[\\[proxies\\]\\]\\s*\\r?\\nname\\s*=\\s*\"{Regex.Escape(name)}\".*?(?=^\\[\\[proxies\\]\\]|\\z)");
        return match.Success ? match.Value : "";
    }
}

internal static class AppDiscovery
{
    private static readonly string LegacyDesktopData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DevCodex", "Desktop");
    public static string? FindManagedRoot()
    {
        var current = new DirectoryInfo(AppContext.BaseDirectory);
        while (current is not null)
        {
            if (File.Exists(Path.Combine(current.FullName, "managed-layout.json"))) return current.FullName;
            current = current.Parent;
        }
        return null;
    }
    public static string FindDesktopDataDirectory() => FindManagedRoot() is { } root ? Path.Combine(root, "data", "desktop") : LegacyDesktopData;
    public static string FindDevspaceConfigDirectory() => FindManagedRoot() is { } root ? Path.Combine(root, "data", "devcodex") : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".devspace");
    public static string FindDevspaceStateDirectory() => FindManagedRoot() is { } root ? Path.Combine(root, "data", "devcodex", "state") : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "share", "devspace");
    public static string FindLogDirectory() => FindManagedRoot() is { } root ? Path.Combine(root, "logs") : Path.Combine(LegacyDesktopData, "logs");
    public static string FindDevCodexRoot()
    {
        if (FindManagedRoot() is { } managed) return Path.Combine(managed, "components", "devcodex", "node_modules", "@waishnav", "devspace");
        var current = new DirectoryInfo(AppContext.BaseDirectory);
        while (current is not null) { if (File.Exists(Path.Combine(current.FullName, "package.json"))) return current.FullName; current = current.Parent; }
        return @"D:\Microsoft VS Code\devcodex";
    }
    public static string FindNode() => FindManagedRoot() is { } root ? Path.Combine(root, "runtime", "node", "node.exe") : File.Exists(@"D:\Program Files\nodejs\node.exe") ? @"D:\Program Files\nodejs\node.exe" : "node.exe";
    public static string FindCodexExecutable()
    {
        var overridePath = Environment.GetEnvironmentVariable("CODEXUI_CODEX_COMMAND");
        if (!string.IsNullOrWhiteSpace(overridePath) && File.Exists(overridePath)) return overridePath;

        var localPath = @"D:\Program Files\nodejs\node_global\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe";
        if (File.Exists(localPath)) return localPath;

        return FindManagedRoot() is { } root
            ? Path.Combine(root, "runtime", "codex", "codex.exe")
            : localPath;
    }
    public static string FindMobileEntry() => FindManagedRoot() is { } root ? Path.Combine(root, "components", "codex-mobile", "node_modules", "codexapp", "dist-cli", "index.js") : Path.Combine(Directory.GetParent(FindDevCodexRoot())?.FullName ?? @"D:\Microsoft VS Code", "codex-mobile", "dist-cli", "index.js");
    public static string FindFrpcExecutable() => FindManagedRoot() is { } root ? Path.Combine(root, "components", "frpc", "frpc.exe") : @"C:\ProgramData\frp-codex\frpc.exe";
    public static string FindFrpcConfig() => FindManagedRoot() is { } root ? Path.Combine(root, "data", "frpc", "frpc.toml") : @"C:\ProgramData\frp-codex\frpc.toml";
    public static string FindTunnelExecutable()
    {
        if (FindManagedRoot() is { } managed) return Path.Combine(managed, "components", "tunnel", "tunnel-client.exe");
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Desktop), "tunnel-client-v0.0.11-all");
        return Directory.Exists(root) ? Directory.GetFiles(root, "tunnel-client.exe", SearchOption.AllDirectories).FirstOrDefault() ?? "tunnel-client.exe" : "tunnel-client.exe";
    }
    public static string FindTunnelConfigDirectory()
    {
        if (FindManagedRoot() is { } managed) return Path.Combine(managed, "data", "tunnel");
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "Codex");
        if (!Directory.Exists(root)) return Path.Combine(LegacyDesktopData, "tunnel");
        foreach (var dateDirectory in Directory.EnumerateDirectories(root).OrderByDescending(x => x))
        {
            foreach (var projectDirectory in Directory.EnumerateDirectories(dateDirectory).OrderByDescending(Directory.GetLastWriteTimeUtc))
            {
                var candidate = Path.Combine(projectDirectory, "outputs", "devspace-tunnel");
                if (File.Exists(Path.Combine(candidate, "start-devspace-tunnel.ps1"))) return candidate;
            }
        }
        return root;
    }
}
