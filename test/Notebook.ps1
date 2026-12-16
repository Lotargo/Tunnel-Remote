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
$panel.FindName("ToHost").RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
$grant = $panel.FindName("GrantNotebook")
Send-PanelEvent @{state="starting"}
Send-PanelEvent @{state="verify"; code="123456"; canGrantNotebook=$true}
if ($grant.Visibility -ne "Visible" -or $grant.IsChecked) { throw "Host grant must be opt-in" }
$grant.IsChecked = $true
Send-PanelEvent @{state="waiting"}
Send-PanelEvent @{state="connected"; notebook=$true; notebookAgent=$true}
$book = $type.GetField("book", $flags).GetValue($app)
$sheet = $book.GetType().GetField("sheet", $flags).GetValue($book)
$quiet.IsChecked = $true
$access = $panel.FindName("AgentAccess")
if ($access.Visibility -ne "Visible" -or $panel.FindName("RevokeNotebook").Visibility -ne "Visible") { throw "Host controls" }
Send-PanelEvent @{state="note"; author="agent"; text="hello"}
if ($sheet.IsVisible -or $sheet.FindName("BookAccess").Text -eq "Tunnel") { throw "Quiet agent or indicator" }
if ($sheet.FindName("Entries").Children[0].Children[0].Text -notlike "*MCP*") { throw "Missing agent label" }
Send-PanelEvent @{state="notebookRevoked"}
if ($access.Visibility -ne "Collapsed" -or $sheet.FindName("BookAccess").Text -ne "Tunnel") { throw "Revocation" }
if ($button.Visibility -ne "Visible") { throw "Lost shared notebook" }
Send-PanelEvent @{state="closed"}
Send-PanelEvent @{state="starting"}
Send-PanelEvent @{state="verify"; code="123456"; canGrantNotebook=$true}
if ($grant.IsChecked) { throw "Stale grant" }
Send-PanelEvent @{state="closed"}
"WPF notebook passed"
