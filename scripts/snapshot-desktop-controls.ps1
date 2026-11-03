param(
    [Parameter(Mandatory)][string]$OutputPath,
    [int]$WindowWidth = 980,
    [string]$AssemblyPath = (Join-Path $PSScriptRoot '..\desktop\DevCodex.Desktop\bin\Debug\net8.0-windows\DevCodex.Desktop.dll')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -Path $AssemblyPath
$app = [DevCodex.Desktop.App]::new()
$app.InitializeComponent()
# Render the compiled window with sample status only; no supervisor is started.
$window = [DevCodex.Desktop.MainWindow]::new($null, $null, $null, $null)
$window.Width = $WindowWidth
$window.DataContext = [pscustomobject]@{
    LifecycleEnabled = $true
    OverallStatusLabel = 'All systems operational'
    OverallStatusBrush = [System.Windows.Media.Brushes]::SeaGreen
    LastError = 'None'
    DevCodex = [DevCodex.Desktop.ComponentStatus]::new([DevCodex.Desktop.ManagedComponent]::DevCodex, 'DevCodex', 'D')
    Tunnel = [DevCodex.Desktop.ComponentStatus]::new([DevCodex.Desktop.ManagedComponent]::Tunnel, 'Secure MCP Tunnel', '↗')
    Mobile = [DevCodex.Desktop.ComponentStatus]::new([DevCodex.Desktop.ManagedComponent]::Mobile, 'Codex Mobile', 'C')
    Frpc = [DevCodex.Desktop.ComponentStatus]::new([DevCodex.Desktop.ManagedComponent]::Frpc, 'FRPC', 'F')
}
foreach ($name in @('DevCodex', 'Mobile', 'Frpc')) {
    $window.DataContext.$name.ProcessState = [DevCodex.Desktop.ComponentProcessState]::Running
    $window.DataContext.$name.ServiceState = [DevCodex.Desktop.ComponentServiceState]::Healthy
}
$visual = $window.Content
$visual.DataContext = $window.DataContext
$window.Content = $null
$visual.Width = $WindowWidth
$visual.Height = 620
$visual.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
$visual.VerticalAlignment = [System.Windows.VerticalAlignment]::Top
$visual.Measure([System.Windows.Size]::new($WindowWidth, 620))
$visual.Arrange([System.Windows.Rect]::new(0, 0, $WindowWidth, 620))
$visual.UpdateLayout()
$bitmap = [System.Windows.Media.Imaging.RenderTargetBitmap]::new($WindowWidth, 620, 96, 96, [System.Windows.Media.PixelFormats]::Pbgra32)
$drawing = [System.Windows.Media.DrawingVisual]::new()
$drawingContext = $drawing.RenderOpen()
$bounds = [System.Windows.Rect]::new(0, 0, $WindowWidth, 620)
$drawingContext.DrawRectangle($window.Background, $null, $bounds)
$brush = [System.Windows.Media.VisualBrush]::new($visual)
$brush.ViewboxUnits = [System.Windows.Media.BrushMappingMode]::Absolute
$brush.Viewbox = $bounds
$drawingContext.DrawRectangle($brush, $null, $bounds)
$drawingContext.Close()
$bitmap.Render($drawing)
$encoder = [System.Windows.Media.Imaging.PngBitmapEncoder]::new()
$encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
$stream = [System.IO.File]::Create($OutputPath)
try { $encoder.Save($stream) } finally { $stream.Dispose() }
$window.AllowClose()
$window.Close()
$app.Shutdown()
Write-Output $OutputPath
