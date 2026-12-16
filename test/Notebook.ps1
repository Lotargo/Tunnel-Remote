# Windows PowerShell -STA -NoProfile -File test/Notebook.ps1 after npm run build:app
param([string]$Directory = ".local")
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Web.Extensions
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class FocusProbe {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$exe = Join-Path (Resolve-Path $Directory).Path "Tunnel Remote.exe"
$type = [Reflection.Assembly]::LoadFrom($exe).GetType("App")
$app = [Activator]::CreateInstance($type, $true)
$flags = [Reflection.BindingFlags]"NonPublic,Instance"
$panel = $type.GetField("window", $flags).GetValue($app)
$message = $type.GetNestedType("Message", [Reflection.BindingFlags]"NonPublic")
$json = New-Object System.Web.Script.Serialization.JavaScriptSerializer
function Send-PanelEvent($data) {
    $item = $json.Deserialize(($data | ConvertTo-Json -Compress), $message)
    $type.GetMethod("Render", $flags).Invoke($app, @($item))
}

# Keep both windows off the desktop. Never start the backend or change saved preferences.
Send-PanelEvent @{state="ready"; addresses=@("127.0.0.1"); version="test"}
$quiet = $panel.FindName("Quiet")
$button = $panel.FindName("OpenBook")
$label = $panel.FindName("BookLabel")
$initial = $label.Text
$quiet.IsChecked = $true
Send-PanelEvent @{state="starting"}
Send-PanelEvent @{state="verify"; code="123456"}
if ($button.Visibility -ne "Collapsed") { throw "Notebook before confirmation" }
Send-PanelEvent @{state="connected"; notebook=$true}
$book = $type.GetField("book", $flags).GetValue($app)
$sheet = $book.GetType().GetField("sheet", $flags).GetValue($book)
$sheet.Left = [Windows.SystemParameters]::VirtualScreenLeft - 1000
$entries = $sheet.FindName("Entries")
try {
    $note = @{state="note"; author="host"; text="hello"}
    Send-PanelEvent $note
    if ($sheet.IsVisible -or $entries.Children.Count -ne 1 -or $label.Text -ne $initial) { throw "Quiet mode" }
    $sheet.FindName("Draft").Text = "draft"
    Send-PanelEvent @{state="streaming"; notebook=$true}
    $quiet.IsChecked = $false
    $before = [FocusProbe]::GetForegroundWindow()
    Send-PanelEvent $note
    if (!$sheet.IsVisible -or $sheet.IsActive -or $before -ne [FocusProbe]::GetForegroundWindow()) { throw "Focus changed" }
    $sheet.FindName("HideBook").RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
    Send-PanelEvent $note
    if ($sheet.IsVisible -or $label.Text -eq $initial -or $entries.Children.Count -ne 3) { throw "Dismissal" }
    if ($sheet.FindName("Draft").Text -ne "draft") { throw "Lost draft" }
} finally {
    Send-PanelEvent @{state="closed"}
}
if ($type.GetField("book", $flags).GetValue($app) -or $button.Visibility -ne "Collapsed") { throw "Stale notebook" }
Send-PanelEvent @{state="connected"; notebook=$false}
if ($button.Visibility -ne "Collapsed") { throw "Legacy peer" }
Send-PanelEvent @{state="closed"}
"WPF notebook passed"
