using System.Windows;
using System.Windows.Controls;

namespace DevCodex.Desktop;

public partial class ComponentRow : System.Windows.Controls.UserControl
{
    public static readonly DependencyProperty ComponentProperty = DependencyProperty.Register(nameof(Component), typeof(ComponentStatus), typeof(ComponentRow));
    public ComponentRow() => InitializeComponent();
    public ComponentStatus Component { get => (ComponentStatus)GetValue(ComponentProperty); set => SetValue(ComponentProperty, value); }
}
