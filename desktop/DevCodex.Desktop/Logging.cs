namespace DevCodex.Desktop;

public sealed class LogManager
{
    private readonly Dictionary<string, RollingLog> _logs;
    public string DirectoryPath { get; }
    public LogManager(string directory)
    {
        DirectoryPath = directory; Directory.CreateDirectory(directory);
        _logs = new[] { "controller", "devcodex", "tunnel", "mobile", "frpc" }.ToDictionary(x => x, x => new RollingLog(Path.Combine(directory, x + ".log")));
    }
    public RollingLog this[string name] => _logs[name];
    public string[] Names => _logs.Keys.ToArray();
}

public sealed class RollingLog
{
    private const long MaxBytes = 5 * 1024 * 1024;
    private readonly string _path;
    private readonly object _gate = new();
    public RollingLog(string path) => _path = path;
    public void Write(string message)
    {
        lock (_gate) { RotateIfNeeded(); File.AppendAllText(_path, $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss.fff zzz} {message}{Environment.NewLine}"); }
    }
    public string ReadTail(int maxLines = 400)
    {
        if (!File.Exists(_path)) return "";
        var queue = new Queue<string>(maxLines);
        foreach (var line in File.ReadLines(_path)) { if (queue.Count == maxLines) queue.Dequeue(); queue.Enqueue(line); }
        return string.Join(Environment.NewLine, queue);
    }
    private void RotateIfNeeded()
    {
        if (!File.Exists(_path) || new FileInfo(_path).Length < MaxBytes) return;
        for (var index = 3; index >= 1; index--)
        {
            var source = index == 1 ? _path : _path + "." + (index - 1); var target = _path + "." + index;
            if (File.Exists(target)) File.Delete(target); if (File.Exists(source)) File.Move(source, target);
        }
    }
}
