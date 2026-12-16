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
function Save-Layout($name, $view=$window, $width=920, $height=610){
  $root=$view.Content
  $root.Measure([Windows.Size]::new($width,$height))
  $root.Arrange([Windows.Rect]::new(0,0,$width,$height))
  $root.UpdateLayout()
  $drawing=New-Object Windows.Media.DrawingVisual
  $ctx=$drawing.RenderOpen()
  $ctx.DrawRectangle($view.Background,$null,[Windows.Rect]::new(0,0,$width,$height))
  $ctx.Close()
  $bitmap=[Windows.Media.Imaging.RenderTargetBitmap]::new($width,$height,96,96,[Windows.Media.PixelFormats]::Pbgra32)
  $bitmap.Render($drawing)
  $bitmap.Render($root)
  $encoder=New-Object Windows.Media.Imaging.PngBitmapEncoder
  $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
  $f=[IO.File]::Create((Join-Path (Resolve-Path ".local").Path ($name+".png")))
  try{$encoder.Save($f)} finally{$f.Dispose()}
}
try {
  # Exercise real menu items and status updates without registering a shell icon.
  $type.GetMethod('SetupTray',$flags).Invoke($app,@())
  $tray=$type.GetField('tray',$flags).GetValue($app)
  $trayStop=$type.GetField('trayStop',$flags).GetValue($app)
  if($tray.Visible -or $trayStop.Enabled){throw 'Unexpected tray startup state'}
  $version=(Get-Content (Join-Path $PSScriptRoot '../package.json') -Raw | ConvertFrom-Json).version
  $type.GetField('dark',$flags).SetValue($app,$true)
  $type.GetMethod('ApplyTheme',$flags).Invoke($app,@())
  Send-PanelFixture @{state='ready';addresses=@('127.0.0.1');version=$version}
  $window.FindName('Quiet').IsChecked=$false
  Save-Layout windows-client
  Click-Control ToHost
  Save-Layout windows-host
  $window.FindName('Quiet').IsChecked=$true
  foreach($st in 'starting','verify','waiting'){Send-PanelFixture @{state=$st;code='123456'}}
  Send-PanelFixture @{state='connected';notebook=$true}
  Send-PanelFixture @{state='connected';notebook=$true;transfers=$true}
  Send-PanelFixture @{state='connected';notebook=$true;transfers=$true;manager=$true}
  if(!$trayStop.Enabled -or $tray.Text -notlike '*Хост*доступ разрешён*'){throw 'Tray missed host connection'}
  Save-Layout windows-connected
  Click-Control OpenManager
  $fm=$type.GetField("managerWindow",$flags).GetValue($app)
  if($fm.FindName('PeerRead').IsChecked -or $fm.FindName('AgentDelete').IsChecked){throw "Incorrect initial grants"}
  Save-Layout windows-manager-empty $fm 1020 728
  $fm.FindName('PeerRead').IsChecked=$true
  $fm.FindName('PeerWrite').IsChecked=$true
  $type.GetField('managerFolder',$flags).SetValue($app,'D:\Обмен')
  $fm.FindName('RootLabel').Text='D:\Обмен'
  $type.GetMethod('UpdateGrantCount',$flags).Invoke($app,@())
  $rows=@(@{name='Документы';dir=$true},@{name='Иллюстрации';dir=$true},@{name='Презентации';dir=$true},
    @{name='Бриф.docx';size=53200},@{name='Видео.mp4';size=43126000},@{name='Эскиз.png';size=2048576})
  Send-PanelFixture @{state='managerResult';request=1;result=@{entries=$rows}}
  $type.GetMethod('RefreshPane',$flags).Invoke($app,@($type.GetField("localPane",$flags).GetValue($app)))
  Send-PanelFixture @{state='managerResult';request=2;result=@{entries=@(@{name='Проект';dir=$true},@{name='Исходники';dir=$true},@{name='Архив.zip';size=12582912},
    @{name='Отчёт.pdf';size=506631},@{name='План.xlsx';size=48392},@{name='Обложка.png';size=4306423})}}
  $fm.FindName('LocalFiles').SelectedIndex=2
  Send-PanelFixture @{state='managerEvent';result=@{jobs=@(@{id='sample';source='Архив.zip';phase='running';side='local';size=12582912;bytes=6291456;speed=2097152;eta=3})}}
  if(!$fm.FindName('PauseJob').IsEnabled -or !$fm.FindName('LocalCopy').IsEnabled){throw "Incorrect file controls"}
  Save-Layout windows-manager $fm 1020 728
  $fm.FindName('Grants').RaiseEvent([System.Windows.RoutedEventArgs]::new([System.Windows.Controls.Button]::ClickEvent))
  Save-Layout windows-manager-access $fm 1020 728
  $type.GetField('dark',$flags).SetValue($app,$false)
  $type.GetMethod('ApplyTheme',$flags).Invoke($app,@())
  Save-Layout windows-manager-small $fm 800 552
  if($fm.FindName("LocalFiles").ActualHeight -lt 80){throw "Not enough space for files"}
  $fm.FindName('Grants').RaiseEvent([System.Windows.RoutedEventArgs]::new([System.Windows.Controls.Button]::ClickEvent))
  Save-Layout windows-manager-light $fm 1020 728
  $type.GetField('dark',$flags).SetValue($app,$true)
  $type.GetMethod('ApplyTheme',$flags).Invoke($app,@())
  if($window.FindName('FileBox').Visibility -ne 'Visible'){throw 'Missing file exchange'}
  Click-Control FileToggle
  if($window.FindName('FileSend').IsChecked -or $window.FindName('FileReceive').IsChecked){throw 'Default file rights'}
  $window.FindName('FileReceive').IsChecked=$true
  Send-PanelFixture @{state='transfer';transfer=@{phase='offer';name='Example.zip';size=8388608;direction='receive'}}
  if($window.FindName('FileAccept').Visibility -ne 'Visible'){throw 'Missing receive approval'}
  Send-PanelFixture @{state='transfer';transfer=@{phase='progress';name='Example.zip';size=8388608;bytes=4194304;direction='receive'}}
  if($window.FindName('FileProgress').Value -ne 0.5){throw 'Incorrect progress'}
  Save-Layout windows-files $window 980 866
  Send-PanelFixture @{state='transfer';transfer=@{phase='cancelled';name='Example.zip';size=8388608;bytes=4194304;direction='receive'}}
  if($window.FindName('FileCancel').Visibility -ne 'Collapsed'){throw 'Stale cancellation'}

  $book=$type.GetField('book',$flags).GetValue($app)
  $sheet=$book.GetType().GetField('sheet',$flags).GetValue($book)
  Send-PanelFixture @{state='note';author='client';text='Обновил настройки. Проверь, пожалуйста, открывается ли отчёт.'}
  Send-PanelFixture @{state='note';author='host';text='Да, всё открылось. Спасибо!'}
  Send-PanelFixture @{state='note';author='client';text='А на печати все столбцы видны?'}
  $entries=$sheet.FindName('Entries').Children
  for($i=0; $i -lt $entries.Count; $i++){
    $label=$entries[$i].Children[0]
    $label.Text=$label.Text -replace '\d\d:\d\d$',('14:3'+$i)
  }
  $sheet.FindName('Draft').Text='Сейчас проверю печать'
  if($sheet.IsVisible){throw 'Quiet mode opened the notebook'}
  Save-Layout windows-notebook $sheet 356 398
  Send-PanelFixture @{state='closed'}
  if($trayStop.Enabled -or $tray.Text -notlike '*Нет подключения'){throw 'Stale tray connection'}
  if($window.FindName('FileBox').Visibility -ne 'Collapsed' -or $window.FindName('FileReceive').IsChecked){throw 'File rights lingered'}
  Send-PanelFixture @{state='starting'}
  Send-PanelFixture @{state='verify';code='123456';canGrantNotebook=$true;transport='direct'}
  if($trayStop.Text -ne 'Отклонить' -or $tray.Text -notlike '*Сверьте код'){throw 'Missing verification in tray'}
  $grant=$window.FindName('GrantNotebook')
  if($grant.IsChecked -or $grant.Visibility -ne 'Visible'){throw 'Expected optional host grant'}
  $grant.IsChecked=$true
  Save-Layout windows-agent-grant
  Send-PanelFixture @{state='waiting'}
  Send-PanelFixture @{state='connected';notebook=$true;notebookAgent=$true;transport='direct';manager=$true;transfers=$true}
  Save-Layout windows-agent-access
  $book=$type.GetField('book',$flags).GetValue($app)
  $sheet=$book.GetType().GetField('sheet',$flags).GetValue($book)
  Send-PanelFixture @{state='note';author='agent';text='Проверьте, пожалуйста, виден ли весь отчёт в предпросмотре.'}
  Send-PanelFixture @{state='note';author='host';text='Последний столбец на второй странице.'}
  Send-PanelFixture @{state='note';author='agent';text='Подогнал ширину под лист. А теперь?'}
  $entries=$sheet.FindName('Entries').Children
  for($i=0; $i -lt $entries.Count; $i++){
    $label=$entries[$i].Children[0]
    $label.Text=$label.Text -replace '\d\d:\d\d$',('14:4'+$i)
  }
  $sheet.FindName('Draft').Text='Теперь всё на одной странице!'
  if($sheet.IsVisible){throw 'Agent note opened in quiet mode'}
  Save-Layout windows-agent-notebook $sheet 356 398
  Send-PanelFixture @{state='notebookRevoked'}
  Save-Layout windows-agent-revoked
  Send-PanelFixture @{state='closed'}
  if($window.FindName('Network').SelectedIndex -ne 0){throw 'Missing automatic network mode'}
  Send-PanelFixture @{state='starting';internet=$true}
  Send-PanelFixture @{state='verify';code='654321';canGrantNotebook=$true;transport='relay'}
  Send-PanelFixture @{state='waiting'}
  Send-PanelFixture @{state='connected';notebook=$true;transport='relay';manager=$true;transfers=$true}
  if($window.FindName('Phase').Text -notlike '*OpenTunnel*'){throw 'Incorrect relay indicator'}
  Save-Layout windows-relay
  Send-PanelFixture @{state='closed'}
  Click-Control ToPhone
  $network=$window.FindName('PhoneMode')
  if($network.SelectedIndex -ne 0 -or $window.FindName('IncomingGroup').Visibility -ne 'Collapsed'){throw 'Incorrect phone default'}
  $network.SelectedIndex=1
  if($window.FindName('IncomingGroup').Visibility -ne 'Visible'){throw 'Missing LAN invitation field'}
  $network.SelectedIndex=0
  Save-Layout phone-start
  Send-PanelFixture @{state='starting';internet=$true}
  Send-PanelFixture @{state='inviting';invite='TRP1|example';scope='Tunnel Assistant';expiry=[DateTimeOffset]::UtcNow.AddMinutes(5).ToUnixTimeMilliseconds()}
  if($window.FindName('Ticket').Text -ne 'TRP1|example'){throw 'Missing phone ticket'}
  foreach($st in 'verify','waiting','phoneReady'){Send-PanelFixture @{state=$st;code='123456';transport='relay';manager=$true;transfers=$true}}
  if($window.FindName('Status').Text -notlike '*OpenTunnel*'){throw 'Incorrect phone route'}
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
  if(!$trayStop.Enabled -or $tray.Text -notlike '*Телефон подключён'){throw 'Tray missed phone connection'}
  Save-Layout phone-active
  Send-PanelFixture @{state='approval';token='test';title='Запуск команды';details='npm test'}
  if($tray.Text -notlike '*Нужно подтверждение'){throw 'Missing phone approval in tray'}
  Save-Layout phone-approval
  Click-Control Reject
  Send-PanelFixture @{state='resolved';token='test'}
  Send-PanelFixture @{state='closed'}
  if($window.FindName('Threads').Items.Count -ne 0){throw 'stale sessions'}
  "WPF selection, filtering, consent, tray status and reset passed"
}finally{
  $type.GetMethod('DisposeTray',$flags).Invoke($app,@())
  $worker.StandardInput.Close()
  [void]$worker.WaitForExit(3000)
}
