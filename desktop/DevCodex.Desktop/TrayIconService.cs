using Drawing = System.Drawing;
using Drawing2D = System.Drawing.Drawing2D;
using Forms = System.Windows.Forms;
using System.Runtime.InteropServices;

namespace DevCodex.Desktop;

public sealed class TrayIconService : IDisposable
{
    private readonly Forms.NotifyIcon _icon;
    private readonly MainWindow _window;
    private readonly ProcessSupervisor _supervisor;
    private readonly Func<Task> _exit;
    private readonly List<Forms.ToolStripItem> _lifecycleItems = [];
    private Drawing.Icon? _renderedIcon;
    private readonly PocketInterfaceController? _pocket;
    private int _lastIconState = -1;

    public TrayIconService(MainWindow window, ProcessSupervisor supervisor, LogManager logs, Func<Task> exit, PocketInterfaceController? pocket = null)
    {
        _window = window;
        _supervisor = supervisor;
        _exit = exit;
        _pocket = pocket;
        _icon = new Forms.NotifyIcon { Text = "DevCodex Desktop", Visible = true, ContextMenuStrip = BuildMenu(logs) };
        _icon.DoubleClick += (_, _) => _window.ShowAndActivate();
        _icon.BalloonTipClicked += (_, _) => _pocket?.Open(attention: true);
        if (_pocket is not null) _pocket.Notification += ShowPocketNotification;
        _supervisor.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName is nameof(ProcessSupervisor.OverallState) or nameof(ProcessSupervisor.LifecycleEnabled))
            {
                UpdateIcon();
                UpdateLifecycleItems();
            }
        };
        UpdateIcon();
    }

    private Forms.ContextMenuStrip BuildMenu(LogManager logs)
    {
        var menu = new Forms.ContextMenuStrip();
        menu.Opening += (_, _) => UpdateLifecycleItems();
        menu.Items.Add("⌂  Open", null, (_, _) => _window.ShowAndActivate());
        if (_pocket is not null)
        {
            menu.Items.Add("▣  Open Pocket", null, (_, _) => _pocket.Open());
            menu.Items.Add("□  Release Pocket (keep background)", null, (_, _) => _ = _pocket.ReleaseAsync());
        }
        menu.Items.Add(new Forms.ToolStripSeparator());
        var mcp = new Forms.ToolStripMenuItem("MCP tunnel");
        AddLifecycleItem(mcp.DropDownItems, "▶  Start", () => _supervisor.SubmitStart(ManagedComponent.Tunnel));
        AddLifecycleItem(mcp.DropDownItems, "■  Stop", () => _supervisor.SubmitStop(ManagedComponent.Tunnel));
        menu.Items.Add(mcp);
        AddLifecycleItem(menu.Items, "▶  Start All", _supervisor.SubmitStartAll);
        AddLifecycleItem(menu.Items, "■  Stop All", _supervisor.SubmitStopAll);
        AddLifecycleItem(menu.Items, "↻  Restart All", _supervisor.SubmitRestartAll);

        var restartComponent = new Forms.ToolStripMenuItem("Restart component");
        AddLifecycleItem(restartComponent.DropDownItems, "DevCodex", () => _supervisor.SubmitRestart(ManagedComponent.DevCodex));
        AddLifecycleItem(restartComponent.DropDownItems, "Secure MCP Tunnel", () => _supervisor.SubmitRestart(ManagedComponent.Tunnel));
        AddLifecycleItem(restartComponent.DropDownItems, "Codex Mobile", () => _supervisor.SubmitRestart(ManagedComponent.Mobile));
        AddLifecycleItem(restartComponent.DropDownItems, "FRPC", () => _supervisor.SubmitRestart(ManagedComponent.Frpc));
        menu.Items.Add(restartComponent);
        _lifecycleItems.Add(restartComponent);

        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("≡  Open Logs", null, (_, _) => new LogsWindow(logs) { Owner = _window }.Show());
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("×  Exit", null, (_, _) =>
        {
            menu.Close();
            _window.AllowClose();
            _ = ExitAsync();
        });
        return menu;
    }

    private void AddLifecycleItem(Forms.ToolStripItemCollection items, string label, Action action)
    {
        var item = items.Add(label, null, (_, _) =>
        {
            _icon.ContextMenuStrip?.Close();
            action();
        });
        _lifecycleItems.Add(item);
    }

    private async Task ExitAsync()
    {
        try { await _exit().ConfigureAwait(false); }
        catch { }
    }

    private void UpdateLifecycleItems()
    {
        var enabled = _supervisor.LifecycleEnabled;
        foreach (var item in _lifecycleItems) item.Enabled = enabled;
    }

    private void UpdateIcon()
    {
        if (_lastIconState == _supervisor.OverallState) return;
        _lastIconState = _supervisor.OverallState;
        var status = _supervisor.OverallState switch
        {
            3 => Drawing.Color.FromArgb(16, 163, 127),
            2 => Drawing.Color.FromArgb(217, 153, 31),
            1 => Drawing.Color.FromArgb(220, 76, 100),
            _ => Drawing.Color.FromArgb(132, 134, 139),
        };
        var next = CreateBrandIcon(status);
        _icon.Icon = next;
        _renderedIcon?.Dispose();
        _renderedIcon = next;
    }

    private static Drawing.Icon CreateBrandIcon(Drawing.Color status)
    {
        using var bitmap = new Drawing.Bitmap(32, 32);
        using var graphics = Drawing.Graphics.FromImage(bitmap);
        graphics.SmoothingMode = Drawing2D.SmoothingMode.AntiAlias;
        using var background = new Drawing2D.GraphicsPath();
        const float radius = 8;
        background.AddArc(2, 2, radius * 2, radius * 2, 180, 90);
        background.AddArc(30 - radius * 2, 2, radius * 2, radius * 2, 270, 90);
        background.AddArc(30 - radius * 2, 30 - radius * 2, radius * 2, radius * 2, 0, 90);
        background.AddArc(2, 30 - radius * 2, radius * 2, radius * 2, 90, 90);
        background.CloseFigure();
        using var fill = new Drawing.SolidBrush(Drawing.Color.FromArgb(24, 24, 27));
        graphics.FillPath(fill, background);

        var outer = Hexagon(16, 15, 9.2f);
        var inner = Hexagon(16, 15, 4.7f);
        using var whitePen = new Drawing.Pen(Drawing.Color.White, 2.1f) { LineJoin = Drawing2D.LineJoin.Round };
        graphics.DrawPolygon(whitePen, outer);
        graphics.DrawPolygon(whitePen, inner);
        using var statusBrush = new Drawing.SolidBrush(status);
        graphics.FillEllipse(statusBrush, 22, 22, 8, 8);
        using var ring = new Drawing.Pen(Drawing.Color.FromArgb(24, 24, 27), 1.5f);
        graphics.DrawEllipse(ring, 22, 22, 8, 8);

        var handle = bitmap.GetHicon();
        try { using var icon = Drawing.Icon.FromHandle(handle); return (Drawing.Icon)icon.Clone(); }
        finally { DestroyIcon(handle); }
    }

    private static Drawing.PointF[] Hexagon(float centerX, float centerY, float radius) => Enumerable.Range(0, 6)
        .Select(index =>
        {
            var angle = Math.PI / 3 * index - Math.PI / 2;
            return new Drawing.PointF(centerX + radius * (float)Math.Cos(angle), centerY + radius * (float)Math.Sin(angle));
        }).ToArray();

    [DllImport("user32.dll", SetLastError = true)] private static extern bool DestroyIcon(IntPtr handle);
    private void ShowPocketNotification(string title, string message, bool warning) => UiThread.Post(() => _icon.ShowBalloonTip(5000, title, message, warning ? Forms.ToolTipIcon.Warning : Forms.ToolTipIcon.Info));
    public void Dispose() { if (_pocket is not null) _pocket.Notification -= ShowPocketNotification; _icon.Visible = false; _icon.Dispose(); _renderedIcon?.Dispose(); }
}
