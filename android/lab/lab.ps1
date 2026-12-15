param([ValidateSet("start", "test", "assistant", "stop")][string]$Action = "start")
$ErrorActionPreference = 'Stop'
$lab = Join-Path $env:LOCALAPPDATA 'TunnelRemote\AndroidLab'
$sdk = "$lab\sdk"
$avd = "$lab\avd"
$emu = "$sdk\emulator\emulator.exe"
$adb = "$sdk\platform-tools\adb.exe"
$target = @('-P', '5051', '-s', 'emulator-5582')
$env:ANDROID_ADB_SERVER_PORT = '5051'
$env:ANDROID_AVD_HOME = $avd
$env:ANDROID_USER_HOME = "$lab\user"
$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk
function Assert-LabEmulator {
    $name = & $adb @target emu avd name | Select-Object -First 1
    if (!$name -or $name.Trim() -ne 'TunnelLab34' -or (& $adb @target shell getprop ro.kernel.qemu) -ne '1') {
        throw 'Expected TunnelLab34 on emulator-5582.'
    }
}
if ($Action -eq 'stop') {
    Assert-LabEmulator
    & $adb @target emu kill
    if ($LASTEXITCODE) { throw 'Could not stop TunnelLab34.' }
    return
}
if ($Action -in 'test', 'assistant') {
    Assert-LabEmulator
    Push-Location "$PSScriptRoot\..\.."
    try {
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
$device="$avd\TunnelLab34.avd"
if (Get-NetTCPConnection -LocalPort 5582,5583 -State Listen -ErrorAction SilentlyContinue) {throw 'Emulator port occupied'}
New-Item -ItemType Directory -Force $avd, $env:ANDROID_USER_HOME | Out-Null
if (!(Test-Path "$avd\TunnelLab34.ini")) {
  New-Item -ItemType Directory -Force $device | Out-Null
  "avd.ini.encoding=UTF-8","path=$device","target=android-34" | Set-Content "$avd\TunnelLab34.ini" -Encoding ascii
  @'
AvdId=TunnelLab34
avd.ini.displayname=Tunnel Lab 34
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
disk.dataPartition.size=2048M
image.sysdir.1=system-images\android-34\default\x86_64\
tag.id=default
tag.display=Default
PlayStore.enabled=false
runtime.network.speed=full
runtime.network.latency=none
showDeviceFrame=no
'@ | Set-Content "$device\config.ini" -Encoding ascii
}

& $adb -P 5051 start-server
if ($LASTEXITCODE) { throw 'Lab ADB server failed.' }
$proc=Start-Process -FilePath $emu -WorkingDirectory $lab -ArgumentList @('-avd','TunnelLab34','-port','5582','-no-window','-no-audio','-no-snapshot','-no-boot-anim','-no-metrics','-gpu','swiftshader','-accel','on','-cores','2','-memory','1536','-camera-back','none','-camera-front','none') -WindowStyle Hidden -RedirectStandardError "$lab\errors.log" -RedirectStandardOutput "$lab\emulator.log" -PassThru
$deadline = (Get-Date).AddMinutes(4)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3
    if ($proc.HasExited) { throw "Emulator exited. See $lab\errors.log and emulator.log." }
    if ((& $adb @target shell getprop sys.boot_completed 2>$null) -eq '1') {
        Assert-LabEmulator
        "TunnelLab34 ready (headless, emulator-5582)"
        return
    }
}
throw "Emulator boot timed out. See $lab\errors.log and emulator.log."
