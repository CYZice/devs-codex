using System.Windows;
using System.Windows.Controls;

namespace DevCodex.Desktop;

public partial class ComponentRow : System.Windows.Controls.UserControl
{
    public static readonly DependencyProperty ComponentProperty = DependencyProperty.Register(nameof(Component), typeof(ComponentStatus), typeof(ComponentRow));
    public ComponentRow() => InitializeComponent();
    public ComponentStatus Component { get => (ComponentStatus)GetValue(ComponentProperty); set => SetValue(ComponentProperty, value); }
    public event EventHandler<ComponentStatus>? RestartRequested;
    public event EventHandler<ComponentStatus>? StartRequested;
    public event EventHandler<ComponentStatus>? StopRequested;
    private void Start_Click(object sender, RoutedEventArgs e) { if (Component is not null) StartRequested?.Invoke(this, Component); }
    private void Stop_Click(object sender, RoutedEventArgs e) { if (Component is not null) StopRequested?.Invoke(this, Component); }
    private void Restart_Click(object sender, RoutedEventArgs e)
    {
        if (Component is not null) RestartRequested?.Invoke(this, Component);
    }
}
