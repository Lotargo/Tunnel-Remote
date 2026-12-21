Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"

Name "Tunnel Remote"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\Tunnel Remote"
InstallDirRegKey HKCU "Software\TunnelRemote" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
CRCCheck force
SetDatablockOptimize on
SetOverwrite on
AllowSkipFiles off
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Tunnel Remote"
VIAddVersionKey "FileDescription" "Tunnel Remote Setup"
VIAddVersionKey "CompanyName" "Lotargo"
VIAddVersionKey "LegalCopyright" "Tunnel Remote contributors"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

!define REGKEY "Software\TunnelRemote"
!define UNINSTALLKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\TunnelRemote"
!define MARKER ".tunnel-remote-install"
!define MARKER_TEXT "Lotargo.TunnelRemote.Windows"
Var Stage
Var Backup
Var Parent
Var FilesOnly
Var Updating

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\Tunnel Remote.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Запустить Tunnel Remote"
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_PRE DirectoryPre
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"

!include "${PAYLOAD_INCLUDE}"

Function .onInit
  SetShellVarContext current
  SetRegView 64
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "Для Tunnel Remote требуется Windows x64." /SD IDOK
    Abort
  ${EndIf}
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/UPDATE" $R1
  ${IfNot} ${Errors}
    StrCpy $Updating "1"
  ${EndIf}
FunctionEnd

Function DirectoryPre
  ${If} $Updating == "1"
    IfFileExists "$INSTDIR\${MARKER}" 0 +2
      Abort
  ${EndIf}
FunctionEnd

; Only a dedicated empty folder or our previous installation can be replaced.
Function ValidateTarget
  IfFileExists "$INSTDIR\${MARKER}" marked_dir 0
  IfFileExists "$INSTDIR\*.*" 0 clean_dir
  FindFirst $R0 $R1 "$INSTDIR\*"
  ${DoWhile} $R1 != ""
    ${If} $R1 != "."
    ${AndIf} $R1 != ".."
      FindClose $R0
      Goto invalid_dir
    ${EndIf}
    FindNext $R0 $R1
  ${Loop}
  FindClose $R0
  Goto clean_dir
marked_dir:
  ClearErrors
  FileOpen $R0 "$INSTDIR\${MARKER}" r
  IfErrors invalid_dir
  FileRead $R0 $R1
  FileClose $R0
  StrCmp $R1 "${MARKER_TEXT}" clean_dir invalid_dir
invalid_dir:
  MessageBox MB_OK|MB_ICONSTOP "Выберите пустую папку или папку установленного Tunnel Remote." /SD IDOK
  Abort
clean_dir:
FunctionEnd

Function RemoveStage
  SetOutPath "$TEMP"
  ${If} $Stage != ""
    RMDir /r "$Stage"
  ${EndIf}
FunctionEnd

Section "Tunnel Remote" SEC_MAIN
  Call ValidateTarget
  ${GetParent} "$INSTDIR" $Parent
  CreateDirectory "$Parent"
  ClearErrors
  GetTempFileName $Stage "$Parent"
  IfErrors stage_error
  Delete "$Stage"
  CreateDirectory "$Stage"
  !insertmacro InstallPayload
  WriteUninstaller "$Stage\Uninstall.exe"
  ClearErrors
  FileOpen $R0 "$Stage\${MARKER}" w
  IfErrors stage_error
  FileWrite $R0 "${MARKER_TEXT}"
  FileClose $R0
  SetOutPath "$TEMP"
  IfFileExists "$INSTDIR\*.*" 0 place_new
  ClearErrors
  GetTempFileName $Backup "$Parent"
  IfErrors stage_error
  Delete "$Backup"
retry_backup:
  !insertmacro CheckPayload busy_backup
  ClearErrors
  Rename "$INSTDIR" "$Backup"
  IfErrors 0 place_new
busy_backup:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Закройте Tunnel Remote и его инструменты MCP, затем повторите установку." /SD IDCANCEL IDRETRY retry_backup
  Call RemoveStage
  Abort
place_new:
  ClearErrors
  Rename "$Stage" "$INSTDIR"
  IfErrors rollback
  StrCpy $Stage ""
  WriteRegStr HKCU "${REGKEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${REGKEY}" "InstallVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALLKEY}" "DisplayName" "Tunnel Remote"
  WriteRegStr HKCU "${UNINSTALLKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALLKEY}" "Publisher" "Lotargo"
  WriteRegStr HKCU "${UNINSTALLKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALLKEY}" "DisplayIcon" "$INSTDIR\Tunnel Remote.exe"
  WriteRegStr HKCU "${UNINSTALLKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALLKEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALLKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALLKEY}" "NoRepair" 1
  SetOutPath "$INSTDIR"
  CreateShortCut "$SMPROGRAMS\Tunnel Remote.lnk" "$INSTDIR\Tunnel Remote.exe"
  ${If} $Backup != ""
    ; The previous uninstaller removes its own files from the renamed backup.
    ; Anything else in that folder is retained.
    IfFileExists "$Backup\Uninstall.exe" 0 cleanup_empty_backup
    ExecWait '"$Backup\Uninstall.exe" /S /FILES_ONLY _?=$Backup' $R0
    ${If} $R0 == "0"
      Delete "$Backup\Uninstall.exe"
    ${EndIf}
cleanup_empty_backup:
    RMDir "$Backup"
    IfFileExists "$Backup\*.*" 0 +2
      DetailPrint "Дополнительные файлы прежней установки сохранены в $Backup"
  ${EndIf}
  Goto complete
rollback:
  ${If} $Backup != ""
    ClearErrors
    Rename "$Backup" "$INSTDIR"
    IfErrors backup_left
  ${EndIf}
  Call RemoveStage
  MessageBox MB_OK|MB_ICONSTOP "Файлы обновления не установлены. Повторите установку." /SD IDOK
  Abort
backup_left:
  Call RemoveStage
  MessageBox MB_OK|MB_ICONSTOP "Не удалось восстановить папку программы. Предыдущая установка сохранена в $Backup." /SD IDOK
  Abort
stage_error:
  Call RemoveStage
  Abort
complete:
SectionEnd

Function .onInstFailed
  Call RemoveStage
FunctionEnd

Function un.onInit
  SetShellVarContext current
  SetRegView 64
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/FILES_ONLY" $R1
  ${IfNot} ${Errors}
    StrCpy $FilesOnly "1"
  ${EndIf}
  ClearErrors
  FileOpen $R0 "$INSTDIR\${MARKER}" r
  IfErrors invalid_uninstall
  FileRead $R0 $R1
  FileClose $R0
  StrCmp $R1 "${MARKER_TEXT}" valid_uninstall invalid_uninstall
invalid_uninstall:
  Abort
valid_uninstall:
FunctionEnd

Section "Uninstall"
  SetOutPath "$TEMP"
  ${If} $FilesOnly != "1"
    ; Rename first so that an open executable or runtime cannot leave half an installation.
    ${GetParent} "$INSTDIR" $Parent
    ClearErrors
    GetTempFileName $Backup "$Parent"
    IfErrors invalid_uninstall_dir
    Delete "$Backup"
retry_uninstall:
    !insertmacro CheckPayload busy_uninstall
    ClearErrors
    Rename "$INSTDIR" "$Backup"
    IfErrors 0 remove_owned
busy_uninstall:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Закройте Tunnel Remote и его инструменты MCP." /SD IDCANCEL IDRETRY retry_uninstall
    Abort
invalid_uninstall_dir:
    Abort
  ${Else}
    StrCpy $Backup $INSTDIR
  ${EndIf}
remove_owned:
  !insertmacro RemovePayload
  Delete "$Backup\${MARKER}"
  Delete "$Backup\Uninstall.exe"
  RMDir "$Backup"
  ${If} $FilesOnly != "1"
    ; User-created files in the program folder and all application data survive uninstall.
    IfFileExists "$Backup\*.*" 0 +2
      Rename "$Backup" "$INSTDIR"
    Delete "$SMPROGRAMS\Tunnel Remote.lnk"
    ReadRegStr $R0 HKCU "${REGKEY}" "InstallDir"
    ${If} $R0 == $INSTDIR
      DeleteRegValue HKCU "${REGKEY}" "InstallDir"
      DeleteRegValue HKCU "${REGKEY}" "InstallVersion"
      DeleteRegKey HKCU "${UNINSTALLKEY}"
    ${EndIf}
    ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Tunnel Remote"
    ${If} $R0 == '"$INSTDIR\Tunnel Remote.exe"'
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Tunnel Remote"
    ${EndIf}
  ${EndIf}
SectionEnd
