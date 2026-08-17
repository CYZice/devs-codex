using Drawing = System.Drawing;
using Drawing2D = System.Drawing.Drawing2D;
using Forms = System.Windows.Forms;
using System.Runtime.InteropServices;

namespace DevCodex.Desktop;

public sealed class TrayIconService : IDisposable
{
    private readonly Forms.NotifyIcon _icon; private readonly MainWindow _window; private readonly ProcessSupervisor _supervisor; private readonly Func<Task> _exit;
    private Drawing.Icon? _renderedIcon;
    public TrayIconService(MainWindow window, ProcessSupervisor supervisor, LogManager logs, Func<Task> exit)
    {
        _window = window; _supervisor = supervisor; _exit = exit;
        _icon = new Forms.NotifyIcon { Text = "DevCodex Desktop", Visible = true, ContextMenuStrip = BuildMenu(logs) };
        _icon.DoubleClick += (_, _) => _window.Dispatcher.Invoke(_window.ShowAndActivate);
        _supervisor.PropertyChanged += (_, e) => { if (e.PropertyName == nameof(ProcessSupervisor.OverallState)) UpdateIcon(); }; UpdateIcon();
    }
    private Forms.ContextMenuStrip BuildMenu(LogManager logs)
    {
        var menu = new Forms.ContextMenuStrip();
        menu.Items.Add("Open", null, (_, _) => _window.Dispatcher.Invoke(_window.ShowAndActivate)); menu.Items.Add(new Forms.ToolStripSeparator());
        var start = menu.Items.Add("Start All", null, async (_, _) => await _supervisor.StartAllAsync());
        var stop = menu.Items.Add("Stop All", null, async (_, _) => await _supervisor.StopAllAsync());
        var restart = menu.Items.Add("Restart All", null, async (_, _) => await _supervisor.RestartAllAsync());
        start.Enabled = stop.Enabled = restart.Enabled = _supervisor.LifecycleEnabled;
        menu.Items.Add("Open Logs", null, (_, _) => _window.Dispatcher.Invoke(() => new LogsWindow(logs).Show())); menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("Exit", null, async (_, _) => { _window.AllowClose(); await _exit(); }); return menu;
    }
    private void UpdateIcon()
    {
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

    public void Dispose() { _icon.Visible = false; _icon.Dispose(); _renderedIcon?.Dispose(); }
}
