param([ValidateSet("start", "test", "assistant", "stop")][string]$Action = "start", [switch]$Workspace)
$ErrorActionPreference = 'Stop'
$lab = Join-Path $env:LOCALAPPDATA 'TunnelRemote\AndroidLab'
$sdk = "$lab\sdk"
$avd = "$lab\avd"
$emu = "$sdk\emulator\emulator.exe"
$adb = "$sdk\platform-tools\adb.exe"
$avdName = if ($Workspace) { 'Workspace34' } else { 'TunnelLab34' }
$port = if ($Workspace) { 5586 } else { 5582 }
$target = @('-P', '5051', '-s', "emulator-$port")
$env:ANDROID_ADB_SERVER_PORT = '5051'
$env:ANDROID_AVD_HOME = $avd
$env:ANDROID_USER_HOME = "$lab\user"
$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk
function Assert-LabEmulator {
    $name = & $adb @target emu avd name | Select-Object -First 1
    if (!$name -or $name.Trim() -ne $avdName -or (& $adb @target shell getprop ro.kernel.qemu) -ne '1') {
        throw "Expected $avdName on emulator-$port."
    }
}
if ($Action -eq 'stop') {
    Assert-LabEmulator
    & $adb @target emu kill
    if ($LASTEXITCODE) { throw "Could not stop $avdName." }
    return
}
if ($Action -in 'test', 'assistant') {
    Assert-LabEmulator
    Push-Location "$PSScriptRoot\..\.."
    try {
        if ($Workspace) {
            if ($Action -ne 'test') { throw 'Use test -Workspace.' }
            if (& $adb @target shell pm list packages com.termux) { throw 'Expected a clean AVD without Termux.' }
            node android/build.mjs workspace
            if ($LASTEXITCODE) { throw 'Workspace build failed.' }
            & $adb @target install --no-incremental -r .local/android/TunnelWorkspace.apk
            if ($LASTEXITCODE) { throw 'Workspace installation failed.' }
            & $adb @target shell am start -n dev.tunnelremote.workspace/.Workspace
            if ($LASTEXITCODE) { throw 'Workspace launch failed.' }
            node android/lab/check-workspace.mjs
            if ($LASTEXITCODE) { throw 'Workspace check failed.' }
            return
        }
        $assistant = $Action -eq 'assistant'
        $targetName = if ($assistant) { 'assistant' } else { 'lab' }
        $packageFile = if ($assistant) { 'TunnelAssistant.apk' } else { 'TunnelLab.apk' }
        node android/build.mjs $targetName
        if ($LASTEXITCODE) { throw 'APK build failed.' }
        & $adb @target install --no-incremental -r ".local/android/$packageFile"
        if ($LASTEXITCODE) { throw 'APK installation failed.' }
        $modes = if ($assistant) { '--local', '--reject', '--watch', '--disconnect', '--panel' } else { '--reject', '--background', '--disconnect' }
        foreach ($mode in $modes) {
            node android/lab/check.mjs $mode "--$targetName"
            if ($LASTEXITCODE) { throw "Android check failed: $mode" }
        }
    } finally { Pop-Location }
    return
}
if (!(Test-Path "$sdk\system-images\android-34\default\x86_64\system.img")) {
    throw 'Install the AndroidLab SDK and API 34 AOSP x86_64 image first.'
}
$device="$avd\$avdName.avd"
if (Get-NetTCPConnection -LocalPort @($port,($port+1)) -State Listen -ErrorAction SilentlyContinue) {throw 'Emulator port occupied'}
New-Item -ItemType Directory -Force $avd, $env:ANDROID_USER_HOME | Out-Null
if (!(Test-Path "$avd\$avdName.ini")) {
  New-Item -ItemType Directory -Force $device | Out-Null
  "avd.ini.encoding=UTF-8","path=$device","target=android-34" | Set-Content "$avd\$avdName.ini" -Encoding ascii
  @"
AvdId=$avdName
avd.ini.displayname=$avdName
abi.type=x86_64
hw.cpu.arch=x86_64
hw.cpu.ncore=2
hw.ramSize=1536
hw.lcd.width=720
hw.lcd.height=1440
hw.lcd.density=320
hw.keyboard=yes
hw.dPad=no
hw.mainKeys=no
hw.camera.back=none
hw.camera.front=none
hw.audioInput=no
hw.audioOutput=no
hw.sdCard=no
hw.gps=no
hw.gpu.enabled=yes
hw.gpu.mode=swiftshader
disk.dataPartition.size=$(if ($Workspace) { '4096M' } else { '2048M' })
image.sysdir.1=system-images\android-34\default\x86_64\
tag.id=default
tag.display=Default
PlayStore.enabled=false
runtime.network.speed=full
runtime.network.latency=none
showDeviceFrame=no
"@ | Set-Content "$device\config.ini" -Encoding ascii
}

& $adb -P 5051 start-server
if ($LASTEXITCODE) { throw 'Lab ADB server failed.' }
$proc=Start-Process -FilePath $emu -WorkingDirectory $lab -ArgumentList @('-avd',$avdName,'-port',"$port",'-no-window','-no-audio','-no-snapshot','-no-boot-anim','-no-metrics','-gpu','swiftshader','-accel','on','-cores','2','-memory','1536','-camera-back','none','-camera-front','none') -WindowStyle Hidden -RedirectStandardError "$lab\errors.log" -RedirectStandardOutput "$lab\emulator.log" -PassThru
$deadline = (Get-Date).AddMinutes(4)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3
    if ($proc.HasExited) { throw "Emulator exited. See $lab\errors.log and emulator.log." }
    if ((& $adb @target shell getprop sys.boot_completed 2>$null) -eq '1') {
        Assert-LabEmulator
        "$avdName ready (headless, emulator-$port)"
        return
    }
}
throw "Emulator boot timed out. See $lab\errors.log and emulator.log."
