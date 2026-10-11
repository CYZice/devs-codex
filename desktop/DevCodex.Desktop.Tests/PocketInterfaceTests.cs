using System.Net;
using System.Text.Json;
using Xunit;

namespace DevCodex.Desktop.Tests;

public class PocketInterfaceTests
{
    private sealed class Window : IPocketWindow
    {
        public int Closes;
        public void Open(Uri uri) { }
        public bool Activate() => false;
        public bool Claim(string windowId) => false;
        public Task<bool> CloseAsync() { Closes++; return Task.FromResult(true); }
    }
    private sealed class Handler : HttpMessageHandler
    {
        public Func<JsonElement, Task>? OnPost;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
            if (OnPost is not null) await OnPost(body.RootElement);
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"ok\":true}") };
        }
    }
    private static JsonElement Event(string json) => JsonDocument.Parse(json).RootElement.Clone();
    [Fact]
    public async Task ReleaseRequiresSaveAcknowledgmentAndHandlesAcknowledgmentBeforeHttpResponse()
    {
        var window = new Window(); var handler = new Handler();
        using var controller = new PocketInterfaceController(window, handler: handler);
        await controller.HandleEventAsync(Event("{\"type\":\"ready\",\"pendingApprovals\":0}"));
        handler.OnPost = body => controller.HandleEventAsync(Event(JsonSerializer.Serialize(new { type = "releaseReady", requestId = body.GetProperty("requestId").GetString() })));
        await controller.ReleaseAsync();
        Assert.Equal(1, window.Closes);
    }
    [Fact]
    public async Task FailedSaveAndUnsolicitedMessagesCannotCloseWindow()
    {
        var window = new Window(); var handler = new Handler();
        using var controller = new PocketInterfaceController(window, handler: handler);
        await controller.HandleEventAsync(Event("{\"type\":\"releaseReady\",\"requestId\":\"unknown\"}"));
        await controller.HandleEventAsync(Event("{\"type\":\"ready\",\"pendingApprovals\":1}"));
        handler.OnPost = body => controller.HandleEventAsync(Event(JsonSerializer.Serialize(new { type = "releaseReady", requestId = body.GetProperty("requestId").GetString(), error = "upload in progress" })));
        await controller.ReleaseAsync();
        Assert.Equal(0, window.Closes);
    }
}
