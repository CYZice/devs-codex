using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace DevCodex.Desktop;

public sealed class ManagedPocketWindow : IPocketWindow
{
    private IntPtr _handle;
    private uint _pid;
    private DateTime _startedAt;
    private readonly string _ownershipProperty = "DevCodex.Pocket." + Guid.NewGuid().ToString("N");
    public void Open(Uri uri)
    {
        var candidates = new[] {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Google", "Chrome", "Application", "chrome.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Google", "Chrome", "Application", "chrome.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Google", "Chrome", "Application", "chrome.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe")
        };
        var browser = candidates.FirstOrDefault(File.Exists) ?? throw new InvalidOperationException("Chrome or Edge is required to open an independent Pocket window.");
        var start = new ProcessStartInfo(browser) { UseShellExecute = false };
        start.ArgumentList.Add($"--app={uri.AbsoluteUri}");
        using var process = Process.Start(start);
    }
    public bool Claim(string windowId)
    {
        var matches = new List<IntPtr>();
        var marker = $"DevCodex Pocket [{windowId}]";
        EnumWindows((handle, _) => {
            var title = new StringBuilder(512); GetWindowText(handle, title, title.Capacity);
            if (title.ToString() == marker || title.ToString().StartsWith(marker + " - ", StringComparison.Ordinal)) matches.Add(handle);
            return true;
        }, IntPtr.Zero);
        if (matches.Count != 1) return false;
        GetWindowThreadProcessId(matches[0], out var pid);
        try
        {
            using var process = Process.GetProcessById((int)pid);
            if (process.ProcessName is not ("chrome" or "msedge")) return false;
            if (!SetProp(matches[0], _ownershipProperty, new IntPtr(1))) return false;
            _handle = matches[0]; _pid = pid; _startedAt = process.StartTime; return true;
        }
        catch { return false; }
    }
    private bool OwnsWindow()
    {
        if (_handle == IntPtr.Zero || !IsWindow(_handle) || GetProp(_handle, _ownershipProperty) != new IntPtr(1)) return false;
        GetWindowThreadProcessId(_handle, out var pid);
        if (pid != _pid) return false;
        try { using var process = Process.GetProcessById((int)pid); return process.StartTime == _startedAt; } catch { return false; }
    }
    public bool Activate() { if (!OwnsWindow()) return false; ShowWindow(_handle, 9); SetForegroundWindow(_handle); return true; }
    public async Task<bool> CloseAsync()
    {
        if (!OwnsWindow()) return false;
        var handle = _handle;
        // Close only the confirmed top-level window; never terminate a browser process.
        if (!PostMessage(handle, 0x0010, IntPtr.Zero, IntPtr.Zero)) return false;
        for (var attempt = 0; attempt < 20 && IsWindow(handle); attempt++) await Task.Delay(100);
        if (IsWindow(handle)) return false;
        _handle = IntPtr.Zero; return true;
    }
    private delegate bool EnumWindowCallback(IntPtr handle, IntPtr parameter);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowCallback callback, IntPtr parameter);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr handle, StringBuilder text, int maximum);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr handle, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr handle, int command);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool SetProp(IntPtr handle, string name, IntPtr value);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetProp(IntPtr handle, string name);
}
