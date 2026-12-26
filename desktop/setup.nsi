Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
!include "x64.nsh"
!include "WinVer.nsh"
Name "CoreLatex"
OutFile "out\CoreLatex-Setup-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\CoreLatex"
SetCompress off
CRCCheck force
SetDatablockOptimize off
!include "FileFunc.nsh"
Var verifyOnly
Var setupLock
ShowInstDetails nevershow
ShowUninstDetails nevershow
VIProductVersion "1.3.11.0"
VIAddVersionKey "ProductName" "CoreLatex"
VIAddVersionKey "ProductVersion" "1.3.11"
VIAddVersionKey "FileDescription" "CoreLatex Windows 安装程序"
VIAddVersionKey "FileVersion" "1.3.11"
!define "DisplayVersion" "1.3.11"
VIAddVersionKey "LegalCopyright" "CoreLatex"
!define MUI_ICON ".cache\CoreLatex.ico"
!define MUI_UNICON ".cache\CoreLatex.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 CoreLatex"
!define MUI_WELCOMEPAGE_TEXT "在本机编辑论文、编译 LaTeX 和预览 PDF。$\r$\n$\r$\nTeX Live、Python 和 Poppler 可在应用内按需下载。升级会保留已有环境、项目和偏好设置。$\r$\n$\r$\n如果系统缺少 Microsoft Edge WebView2，安装程序会联网安装该组件。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\CoreLatex.exe"
!define MUI_FINISHPAGE_RUN_FUNCTION RunInstalled
!define MUI_FINISHPAGE_RUN_TEXT "打开 CoreLatex"
!define MUI_UNCONFIRMPAGE_TEXT_TOP "将移除 CoreLatex 及程序目录中的组件。项目、模型配置和本地偏好将保留在安装时选择的数据目录。"
!insertmacro MUI_PAGE_WELCOME
Page custom ShowLocations LeaveLocations
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!include /CHARSET=UTF8 "Locations.nsh"
!include /CHARSET=UTF8 "ProgramFiles.nsh"

!macro LockSetup
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\CoreLatex.Setup.Active") p.r0 ?e'
  Pop $1
  StrCmp $0 0 busy
  StrCmp $1 183 busy
  StrCpy $setupLock $0
  Goto locked
  busy:
    MessageBox MB_ICONEXCLAMATION|MB_OK "另一个 CoreLatex 安装或卸载程序正在运行。请先完成该操作。" /SD IDOK
    SetErrorLevel 7
    Abort
  locked:
!macroend

Function RunInstalled
  System::Call 'kernel32::CloseHandle(p $setupLock)'
  SetOutPath "$INSTDIR"
  ClearErrors
  Exec '"$INSTDIR\CoreLatex.exe"'
  IfErrors 0 +2
    MessageBox MB_ICONEXCLAMATION|MB_OK "安装已完成，请从开始菜单打开 CoreLatex。"
FunctionEnd

!macro CheckRunning
  StrCpy $1 75
  waiting:
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\CoreLatex.Desktop") p.r0'
  StrCmp $0 0 done
  System::Call 'kernel32::CloseHandle(p r0)'
  Sleep 200
  IntOp $1 $1 - 1
  StrCmp $1 0 0 waiting
  MessageBox MB_ICONEXCLAMATION|MB_OK "请先保存项目并关闭 CoreLatex，再重试。" /SD IDOK
  Abort
  done:
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP|MB_OK "需要 Windows 10 或更高版本的 64 位系统。" /SD IDOK
    Abort
  ${EndIf}
  InitPluginsDir
  File /oname=$PLUGINSDIR\Locations.exe ".cache\Locations.exe"
  ${GetParameters} $1
  IfSilent 0 install
  StrCmp $1 "/S" install
  StrCmp $1 "/S /VERIFY" 0 invalidArgs
    StrCpy $verifyOnly "1"
    StrCpy $INSTDIR "$PLUGINSDIR\程序 CoreLatex"
    StrCpy $ProfileDir "$INSTDIR"
    Return
  invalidArgs:
    SetErrorLevel 3
    Abort
  install:
  !insertmacro LockSetup
  Call InitLocations
FunctionEnd

Function un.onInit
  !insertmacro LockSetup
  !insertmacro CheckRunning
  ReadRegStr $0 HKCU "${REGKEY}" "InstallLocation"
  StrCmp $INSTDIR $0 0 invalid
  IfFileExists "$INSTDIR\.corelatex-install" valid
  invalid:
    MessageBox MB_ICONEXCLAMATION|MB_OK "此目录与当前 CoreLatex 安装记录不符，已停止卸载。" /SD IDOK
    Abort
  valid:
FunctionEnd

Section "CoreLatex"
  SetShellVarContext current
  Push "check"
  Call RunLocationCheck
  ClearErrors
  SetOutPath "$PLUGINSDIR"
  IfErrors stagingFailed
  DetailPrint "正在读取安装文件…"
  File /oname=$PLUGINSDIR\CoreLatex.zip ".cache\CoreLatex-Windows-x64.zip"
  IfErrors stagingFailed
  StrCmp $verifyOnly "1" verify

  File /oname=$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe ".cache\MicrosoftEdgeWebview2Setup.exe"
  WriteUninstaller "$PLUGINSDIR\Uninstall.exe"
  IfErrors stagingFailed
  ; Build the shortcut privately, with the final working directory.
  SetOutPath "$INSTDIR"
  IfErrors stagingFailed
  CreateShortcut "$PLUGINSDIR\CoreLatex.lnk" "$INSTDIR\CoreLatex.exe"
  SetOutPath "$PLUGINSDIR"
  IfErrors stagingFailed
  FileOpen $0 "$PLUGINSDIR\registration.txt" w
  IfErrors stagingFailed
  FileWriteUTF16LE /BOM $0 "${REGKEY}$\r$\n${PROFILEKEY}$\r$\n$SMPROGRAMS\CoreLatex.lnk$\r$\n$DESKTOP\CoreLatex.lnk$\r$\n${DisplayVersion}$\r$\n"
  FileClose $0
  IfErrors stagingFailed
  DetailPrint "正在等待 CoreLatex 退出、解压并校验程序文件…"
  Push "apply"
  Call RunLocationCheck
  SetOutPath "$TEMP"
  Return

  verify:
    Push "verify"
    Call RunLocationCheck
    SetOutPath "$TEMP"
    Return

  stagingFailed:
    MessageBox MB_ICONSTOP|MB_OK "无法准备安装文件。请检查临时目录、安装目录的写入权限和磁盘空间。" /SD IDOK
    SetErrorLevel 2
    Abort
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\CoreLatex.lnk"
  Delete "$DESKTOP\CoreLatex.lnk"
  DeleteRegKey HKCU "${REGKEY}"
  !insertmacro RemoveProgramFiles
SectionEnd
