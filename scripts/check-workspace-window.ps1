# Windows PowerShell -STA. Use an actual paired workspace URL supplied by the
# test harness; the panel itself receives the connected state as a fixture.
param([string]$Dir=".local")
$ErrorActionPreference="Stop"
if ([Threading.Thread]::CurrentThread.ApartmentState -ne "STA") {throw "STA is required."}
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Web.Extensions
Add-Type 'using System; using System.Runtime.InteropServices; public static class WindowThemeCheck { [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out int color, int size); }'
$assembly=[Reflection.Assembly]::LoadFrom((Join-Path (Resolve-Path $Dir).Path "Tunnel Remote.exe"))
$type=$assembly.GetType("App")
$app=[Activator]::CreateInstance($type,$true)
$flags=[Reflection.BindingFlags]"NonPublic,Instance"
$window=$type.GetField("window",$flags).GetValue($app)
$serializer=New-Object System.Web.Script.Serialization.JavaScriptSerializer
function Send-PanelFixture($data) {
  $message=$serializer.Deserialize(($data | ConvertTo-Json -Compress),$type.GetNestedType("Message",[Reflection.BindingFlags]"NonPublic"))
  $type.GetMethod("Render",$flags).Invoke($app,@($message))
}
function Click-Control($name) {
  $window.FindName($name).RaiseEvent([System.Windows.RoutedEventArgs]::new([System.Windows.Controls.Button]::ClickEvent))
}
function Pump {
  $frame=New-Object Windows.Threading.DispatcherFrame
  $callback=[Windows.Threading.DispatcherOperationCallback]{param($f) $f.Continue=$false; return $null}
  [void][Windows.Threading.Dispatcher]::CurrentDispatcher.BeginInvoke([Windows.Threading.DispatcherPriority]::Background,$callback,$frame)
  [Windows.Threading.Dispatcher]::PushFrame($frame)
  Start-Sleep -Milliseconds 50
}
function Wait-Until($condition,[string]$failure,[int]$seconds=30) {
  $deadline=[DateTime]::UtcNow.AddSeconds($seconds)
  while (![bool](& $condition)) {
    if ([DateTime]::UtcNow -gt $deadline) {throw $failure}
    Pump
  }
}
function Script($source) {
  $task=$view.CoreWebView2.ExecuteScriptAsync($source)
  Wait-Until {$task.IsCompleted} "WebView script timed out"
  return $task.GetAwaiter().GetResult()
}
function Assert-CaptionColor([int]$expected) {
  $value=0
  $handle=[Windows.Interop.WindowInteropHelper]::new($workspace).Handle
  if ([WindowThemeCheck]::DwmGetWindowAttribute($handle,35,[ref]$value,4) -eq 0 -and $value -ne $expected) {
    throw "DWM caption color did not match workspace theme"
  }
}
try {
  $type.GetMethod("SetupTray",$flags).Invoke($app,@())
  Click-Control ToHost
  Send-PanelFixture @{state="connected";workspace=$true;workspaceUrl=$env:TR_WORKSPACE_WINDOW_TEST_URL}
  $field=$type.GetField("workspaceWindow",$flags)
  $workspace=$field.GetValue($app)
  if (!$workspace -or !$workspace.IsVisible) {throw "Workspace did not open"}
  if (!$workspace.Icon -or ![Object]::ReferenceEquals($workspace.Icon,$window.Icon)) {throw "Missing Tunnel Remote window icon"}
  $viewField=$workspace.GetType().GetField("view",$flags)
  Wait-Until { $null -ne $viewField.GetValue($workspace) -and $null -ne $viewField.GetValue($workspace).CoreWebView2 } "WebView failed to initialize"
  $view=$viewField.GetValue($workspace)
  Wait-Until {(Script "Boolean(document.querySelector('#prompt') && document.querySelector('#settings-conn-badge').classList.contains('online'))") -eq 'true'} "Workspace did not connect"
  if ((Script "getComputedStyle(document.querySelector('.window-buttons')).display") -ne '"none"') {throw "Duplicate desktop controls"}
  [void](Script "document.querySelector('#pref-theme [data-value=light]').click()")
  Wait-Until {$workspace.Background.Color.ToString() -eq '#FFF9F9F9'} "Light titlebar theme did not synchronize"
  Assert-CaptionColor 0xF9F9F9
  [void](Script "document.querySelector('#pref-theme [data-value=dark]').click()")
  Wait-Until {$workspace.Background.Color.ToString() -eq '#FF17181D'} "Dark titlebar theme did not synchronize"
  Assert-CaptionColor 0x1D1817
  if ($env:TR_WORKSPACE_WINDOW_TEST_QUOTA -eq "1") {
    Wait-Until {(Script "document.querySelector('#quota-btn').textContent.endsWith('%')") -eq 'true'} "Live Codex quota not displayed" 80
    [void](Script "document.querySelector('#quota-btn').click()")
    Wait-Until {(Script "Array.from(document.querySelectorAll('#quota-details .quota-provider')).every(p => p.querySelector('progress'))") -eq 'true'} "Live quota groups not displayed" 45
    if ((Script "window.innerWidth < 940 || window.innerHeight < 640 || document.querySelector('.settings-panels').scrollHeight <= document.querySelector('.settings-panels').clientHeight + 1") -ne 'true') {
      Write-Output (Script "JSON.stringify(Object.fromEntries(['#settings-dialog','.settings-panels','#quota-details','.quota-panel','.quota-provider'].map(s=>{const e=document.querySelector(s);return [s,[e.clientWidth,e.clientHeight,e.scrollHeight,getComputedStyle(e).gridTemplateColumns]]})))")
      throw "Quota panel overflows at desktop size"
    }
    [void](Script "document.querySelector('#close-settings').click()")
  }
  [void](Script "document.querySelector('#prompt').value='draft survives close'")
  $workspace.Close()
  if ($workspace.IsVisible -or $window.FindName("OpenWorkspace").Visibility -ne "Visible") {throw "Close hid the wrong controls"}
  Send-PanelFixture @{state="connected";workspace=$true;workspaceUrl=$env:TR_WORKSPACE_WINDOW_TEST_URL}
  if ($workspace.IsVisible -or ![Object]::ReferenceEquals($workspace,$field.GetValue($app))) {throw "Repeated status reopened the workspace"}
  Click-Control OpenWorkspace
  if (!$workspace.IsVisible -or ![Object]::ReferenceEquals($workspace,$field.GetValue($app))) {throw "Panel did not restore the same window"}
  if ((Script "document.querySelector('#prompt').value") -ne '"draft survives close"') {throw "Draft lost"}
  $workspace.Close()
  $trayWorkspace=$type.GetField("trayWorkspace",$flags).GetValue($app)
  if (!$trayWorkspace.Visible -and !$trayWorkspace.Available) {throw "Tray workspace unavailable"}
  $trayWorkspace.PerformClick()
  if (!$workspace.IsVisible -or ![Object]::ReferenceEquals($view,$viewField.GetValue($workspace))) {throw "Tray created another WebView"}
  Send-PanelFixture @{state="closed"}
  if ($field.GetValue($app) -or $viewField.GetValue($workspace) -or $trayWorkspace.Available -or $window.FindName("OpenWorkspace").Visibility -ne "Collapsed") {throw "Session did not dispose its workspace"}
  "Native workspace window, close/reopen, retained draft, tray and disconnect passed"
} finally {
  $type.GetMethod("CloseBook",$flags).Invoke($app,@())
  $type.GetMethod("DisposeTray",$flags).Invoke($app,@())
}
