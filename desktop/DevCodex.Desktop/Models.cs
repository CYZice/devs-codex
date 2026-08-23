using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Windows.Media;

namespace DevCodex.Desktop;

public enum ComponentProcessState { Stopped, Starting, Running, External, Exited }
public enum ComponentServiceState { Unknown, Healthy, Connected, Unhealthy, Disconnected }

public sealed class ComponentStatus : INotifyPropertyChanged
{
    private ComponentProcessState _processState = ComponentProcessState.Stopped;
    private ComponentServiceState _serviceState = ComponentServiceState.Unknown;
    private string? _error;

    public ComponentStatus(ManagedComponent component, string name, string glyph, bool connectionStyle = false) { Component = component; Name = name; Glyph = glyph; ConnectionStyle = connectionStyle; }
    public ManagedComponent Component { get; }
    public string Name { get; }
    public string Glyph { get; }
    public bool ConnectionStyle { get; }
    public ComponentProcessState ProcessState { get => _processState; set { if (Set(ref _processState, value)) NotifyComputed(); } }
    public ComponentServiceState ServiceState { get => _serviceState; set { if (Set(ref _serviceState, value)) NotifyComputed(); } }
    public string? Error { get => _error; set => Set(ref _error, value); }
    public string ProcessLabel => ProcessState == ComponentProcessState.External ? "Process: External" : $"Process: {ProcessState}";
    public string ServiceLabel => ServiceState switch
    {
        ComponentServiceState.Healthy => "Healthy",
        ComponentServiceState.Connected => "Connected",
        ComponentServiceState.Unhealthy => "Unhealthy",
        ComponentServiceState.Disconnected => "Disconnected",
        _ when ProcessState == ComponentProcessState.Stopped => "Stopped",
        _ => "Unknown",
    };
    public System.Windows.Media.Brush StatusBrush => ServiceState switch
    {
        ComponentServiceState.Healthy or ComponentServiceState.Connected => System.Windows.Media.Brushes.SeaGreen,
        ComponentServiceState.Unhealthy or ComponentServiceState.Disconnected => System.Windows.Media.Brushes.Firebrick,
        _ when ProcessState == ComponentProcessState.Starting => System.Windows.Media.Brushes.DarkGoldenrod,
        _ => System.Windows.Media.Brushes.Gray,
    };
    public event PropertyChangedEventHandler? PropertyChanged;
    private bool Set<T>(ref T field, T value, [CallerMemberName] string? property = null)
    {
        if (EqualityComparer<T>.Default.Equals(field, value)) return false;
        field = value; PropertyChanged?.Invoke(this, new(property)); return true;
    }
    private void NotifyComputed()
    {
        PropertyChanged?.Invoke(this, new(nameof(ProcessLabel)));
        PropertyChanged?.Invoke(this, new(nameof(ServiceLabel)));
        PropertyChanged?.Invoke(this, new(nameof(StatusBrush)));
    }
}
