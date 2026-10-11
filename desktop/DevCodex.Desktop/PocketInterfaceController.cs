using System.Net.Http;
using System.Text;
using System.Text.Json;

namespace DevCodex.Desktop;

public interface IPocketWindow
{
    void Open(Uri uri);
    bool Activate();
    bool Claim(string windowId);
    Task<bool> CloseAsync();
}

// This controller owns only the interface. It never calls the process supervisor.
public sealed class PocketInterfaceController : IDisposable
{
    private readonly HttpClient _http;
    private readonly IPocketWindow _window;
    private readonly CancellationTokenSource _shutdown = new();
    private readonly string _windowId = Guid.NewGuid().ToString("N");
    private readonly Uri _baseUri;
    private volatile bool _connected;
    private volatile bool _opening;
    private string? _attentionThread;
    private volatile string? _releaseRequest;
    public event Action<string, string, bool>? Notification;

    public PocketInterfaceController(IPocketWindow window, Uri? baseUri = null, HttpMessageHandler? handler = null)
    {
        _window = window;
        _baseUri = baseUri ?? new Uri("http://127.0.0.1:5900/");
        _http = handler is null ? new HttpClient() : new HttpClient(handler);
        _http.Timeout = Timeout.InfiniteTimeSpan;
    }
    public void Start() => _ = ListenAsync();
    public void Open(bool attention = false)
    {
        if (_window.Activate()) return;
        if (!_connected) { Notice("Pocket unavailable", "Wait for Pocket to become ready, then open it again.", true); return; }
        if (_opening) return;
        try
        {
            _opening = true;
            var route = attention && _attentionThread is not null ? $"#/thread/{Uri.EscapeDataString(_attentionThread)}" : "";
            _window.Open(new Uri(_baseUri, $"?desktopWindow={_windowId}{route}"));
            _ = ResetOpeningAsync();
        }
        catch (Exception ex) { _opening = false; Notice("Cannot open Pocket", ex.Message, true); }
    }
    private async Task ResetOpeningAsync() { try { await Task.Delay(15_000, _shutdown.Token); _opening = false; } catch (OperationCanceledException) { } }
    public async Task ReleaseAsync()
    {
        if (!_connected) { Notice("Interface left open", "The tray notification connection is unavailable.", true); return; }
        if (_releaseRequest is not null) return;
        var requestId = Guid.NewGuid().ToString();
        _releaseRequest = requestId;
        try
        {
            await PostAsync("release", requestId);
        }
        catch (Exception ex) { if (_releaseRequest == requestId) _releaseRequest = null; Notice("Interface left open", ex.Message, true); }
    }
    private async Task<JsonElement> PostAsync(string operation, string? requestId = null)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        using var response = await _http.PostAsync(new Uri(_baseUri, $"codex-api/desktop/{operation}"), new StringContent(JsonSerializer.Serialize(new { windowId = _windowId, requestId }), Encoding.UTF8, "application/json"), timeout.Token);
        if (!response.IsSuccessStatusCode) throw new InvalidOperationException("Pocket could not confirm the operation. Its interface was left open.");
        using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync(timeout.Token));
        return document.RootElement.Clone();
    }
    private async Task ListenAsync()
    {
        while (!_shutdown.IsCancellationRequested)
        {
            try
            {
                using var connectionTimeout = CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token);
                connectionTimeout.CancelAfter(TimeSpan.FromSeconds(10));
                using var response = await _http.GetAsync(new Uri(_baseUri, $"codex-api/desktop/events?windowId={_windowId}"), HttpCompletionOption.ResponseHeadersRead, connectionTimeout.Token);
                response.EnsureSuccessStatusCode();
                connectionTimeout.CancelAfter(Timeout.InfiniteTimeSpan);
                if (response.Content.Headers.ContentType?.MediaType != "text/event-stream") throw new InvalidOperationException("Pocket does not support desktop interface notifications.");
                await using var stream = await response.Content.ReadAsStreamAsync(_shutdown.Token);
                using var reader = new StreamReader(stream);
                while (await reader.ReadLineAsync(_shutdown.Token).AsTask().WaitAsync(TimeSpan.FromSeconds(45), _shutdown.Token) is { } line)
                {
                    if (!line.StartsWith("data: ", StringComparison.Ordinal) || line.Length > 4096) continue;
                    using var document = JsonDocument.Parse(line[6..]);
                    await HandleEventAsync(document.RootElement);
                }
            }
            catch (Exception) when (!_shutdown.IsCancellationRequested) { }
            catch (OperationCanceledException) { break; }
            finally { _connected = false; _releaseRequest = null; }
            try { await Task.Delay(2000, _shutdown.Token); } catch (OperationCanceledException) { break; }
        }
    }
    public async Task HandleEventAsync(JsonElement value)
    {
        var type = value.GetProperty("type").GetString();
        if (value.TryGetProperty("threadId", out var thread)) _attentionThread = thread.GetString();
        switch (type)
        {
            case "ready":
                _connected = true;
                if (value.TryGetProperty("pendingApprovals", out var count) && count.GetInt32() > 0) Notice("Approval needed", "A background task is waiting for your approval.", true);
                break;
            case "windowReady":
                if (value.GetProperty("windowId").GetString() != _windowId) break;
                var claimed = false;
                for (var attempt = 0; attempt < 30 && !(claimed = _window.Claim(_windowId)); attempt++) await Task.Delay(100, _shutdown.Token);
                if (!claimed) break;
                _opening = false;
                await PostAsync("window-claimed");
                break;
            case "releaseReady":
                if (_releaseRequest is null || value.GetProperty("requestId").GetString() != _releaseRequest) break;
                _releaseRequest = null;
                if (value.TryGetProperty("error", out var error)) { Notice("Interface left open", error.GetString() ?? "The page state could not be saved.", true); break; }
                if (await _window.CloseAsync()) Notice("Interface released", "DevSpace, tunnel, Pocket and FRPC continue running.", false);
                else Notice("Interface left open", "The owned Pocket window could not be closed safely.", true);
                break;
            case "approval": Notice("Approval needed", "A background task is waiting for your approval.", true); break;
            case "failed": Notice("Task failed", "Open Pocket to inspect the task result.", true); break;
            case "completed": Notice("Task completed", "The background task has finished.", false); break;
        }
    }
    private void Notice(string title, string message, bool warning) => Notification?.Invoke(title, message, warning);
    public void Dispose() { _shutdown.Cancel(); _http.Dispose(); }
}
