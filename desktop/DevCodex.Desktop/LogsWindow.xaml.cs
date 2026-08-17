using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace DevCodex.Desktop;

public partial class LogsWindow : Window
{
    private readonly LogManager _logs;
    public LogsWindow(LogManager logs) { InitializeComponent(); _logs = logs; LogName.ItemsSource = logs.Names; LogName.SelectedIndex = 0; }
    private void Refresh() { if (LogName.SelectedItem is string name) { LogContent.Text = _logs[name].ReadTail(); LogContent.ScrollToEnd(); } }
    private void Refresh_Click(object sender, RoutedEventArgs e) => Refresh();
    private void LogName_SelectionChanged(object sender, SelectionChangedEventArgs e) => Refresh();
    private void Minimize_Click(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;
    private void Close_Click(object sender, RoutedEventArgs e) => Close();
    private void TitleBar_MouseLeftButtonDown(object sender, MouseButtonEventArgs e) { if (e.LeftButton == MouseButtonState.Pressed) DragMove(); }
}
