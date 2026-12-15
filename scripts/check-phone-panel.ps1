# Windows PowerShell -STA. Render the real panel in memory without showing a window.
param([string]$Dir=".local")
$ErrorActionPreference="Stop"
if ([Threading.Thread]::CurrentThread.ApartmentState -ne "STA") {throw "STA is required."}
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Web.Extensions
$exe=Join-Path (Resolve-Path $Dir).Path "Tunnel Remote.exe"
$assembly=[Reflection.Assembly]::LoadFrom($exe)
$type=$assembly.GetType("App")
$app=[Activator]::CreateInstance($type,$true)
$flags=[Reflection.BindingFlags]"NonPublic,Instance"
$window=$type.GetField("window",$flags).GetValue($app)
$worker=$type.GetField("worker",$flags).GetValue($app)
$worker.StartInfo.FileName=(Get-Command node.exe).Source
$worker.StartInfo.Arguments='-e "process.stdin.resume()"'
$worker.StartInfo.UseShellExecute=$false
$worker.StartInfo.CreateNoWindow=$true
$worker.StartInfo.RedirectStandardInput=$true
[void]$worker.Start()
$serializer=New-Object System.Web.Script.Serialization.JavaScriptSerializer
function Send-PanelFixture($data) {
  $m=$serializer.Deserialize(($data | ConvertTo-Json -Compress -Depth 6),$type.GetNestedType("Message",[Reflection.BindingFlags]"NonPublic"))
  $type.GetMethod("Render",$flags).Invoke($app,@($m))
}
function Click-Control($name){
  $window.FindName($name).RaiseEvent([System.Windows.RoutedEventArgs]::new([System.Windows.Controls.Button]::ClickEvent))
}
function Save-Layout($name){
  $root=$window.Content
  $root.Measure([Windows.Size]::new(920,610))
  $root.Arrange([Windows.Rect]::new(0,0,920,610))
  $root.UpdateLayout()
  $drawing=New-Object Windows.Media.DrawingVisual
  $ctx=$drawing.RenderOpen()
  $ctx.DrawRectangle($window.Background,$null,[Windows.Rect]::new(0,0,920,610))
  $ctx.Close()
  $bitmap=[Windows.Media.Imaging.RenderTargetBitmap]::new(920,610,96,96,[Windows.Media.PixelFormats]::Pbgra32)
  $bitmap.Render($drawing)
  $bitmap.Render($root)
  $encoder=New-Object Windows.Media.Imaging.PngBitmapEncoder
  $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
  $f=[IO.File]::Create((Join-Path (Resolve-Path ".local").Path ($name+".png")))
  try{$encoder.Save($f)} finally{$f.Dispose()}
}
try {
  Send-PanelFixture @{state='ready';addresses=@('127.0.0.1');version='0.17.0'}
  Click-Control ToPhone
  Save-Layout phone-start
  foreach($st in 'starting','verify','waiting','phoneReady'){Send-PanelFixture @{state=$st;code='123456'}}
  $rows=@(
    @{title='Мобильный клиент Tunnel';folder='Demo\Tunnel';mode='active';shortId='1c257ceb';updated=1797311123000;token='a'},
    @{title='Настройка подключения к серверу';folder='Demo\Workspace';mode='loaded';shortId='159fb418';updated=1797304000000;token='b'},
    @{title='Проверка интерфейса на Android';folder='Demo\Workspace';mode='saved';shortId='ffd3d054';updated=1797301241000;token='c'}
  )
  Send-PanelFixture @{state='sessions';revision=1;rows=$rows;info='Открытые сессии общего сервера показаны первыми.'}
  $items=$window.FindName('Threads')
  if($items.Items.Count -ne 3 -or $window.FindName('Link').IsEnabled){throw 'Initial selection failed'}
  if ($window.FindName('Link').Visibility -ne 'Visible') {throw 'Missing session control'}
  $window.FindName('Filter').Text="Android"
  if($items.Items.Count -ne 1){throw "filter failed"}
  $window.FindName('Filter').Clear()
  $items.SelectedIndex=0
  if(!$window.FindName('Link').IsEnabled){throw "selection failed"}
  Save-Layout phone-picker
  if ($window.FindName('Observe').Visibility -ne 'Collapsed') {throw 'Unexpected observer for live session'}
  if ($window.FindName('Queue').Visibility -ne 'Collapsed') {throw 'Unexpected queue for live session'}
  $items.SelectedIndex=2
  if ($window.FindName('Observe').Visibility -ne 'Visible') {throw 'Missing observer for saved Codex session'}
  if ($window.FindName('Queue').Visibility -ne 'Visible') {throw 'Missing queue for saved Codex session'}
  Save-Layout phone-observe
  if ($window.FindName('Body').ScrollableHeight -gt 1) {throw 'Clipped picker'}
  $window.FindName('Harness').SelectedIndex=1
  if ($window.FindName('Queue').Visibility -ne 'Collapsed') {throw 'Unexpected queue for ACP'}
  Send-PanelFixture @{state='sessions';revision=1;rows=$rows;info='Stale'}
  if ($items.Items.Count -ne 0) {throw 'Stale list accepted'}
  $window.FindName('Harness').SelectedIndex=0
  Send-PanelFixture @{state='sessions';revision=3;rows=$rows;info='Ready'}
  $items.SelectedIndex=0
  Click-Control Link
  Send-PanelFixture @{state='bridgeStarting'}
  Send-PanelFixture @{state='bridgeActive';device=$true;mcp=@{command='tunnel-remote.exe';args=@('phone-mcp')}}
  if ($window.FindName('Adapter').Visibility -ne 'Visible') {throw 'Device MCP settings unavailable'}
  Save-Layout phone-active
  Send-PanelFixture @{state='approval';token='test';title='Запуск команды';details='npm test'}
  Save-Layout phone-approval
  Click-Control Reject
  Send-PanelFixture @{state='resolved';token='test'}
  Send-PanelFixture @{state='closed'}
  if($window.FindName('Threads').Items.Count -ne 0){throw 'stale sessions'}
  "WPF selection, filtering, consent and reset passed"
}finally{ $worker.StandardInput.Close();[void]$worker.WaitForExit(3000) }
