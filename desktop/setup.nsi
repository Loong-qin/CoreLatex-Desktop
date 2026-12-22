Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
!include "x64.nsh"
!include "WinVer.nsh"
Name "CoreLatex"
OutFile "out\CoreLatex-Setup-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\CoreLatex"
SetCompress off
SetDatablockOptimize off
!include "FileFunc.nsh"
Var verifyOnly
ShowInstDetails nevershow
ShowUninstDetails nevershow
VIProductVersion "1.3.2.0"
VIAddVersionKey "ProductName" "CoreLatex"
VIAddVersionKey "FileDescription" "CoreLatex Windows 安装程序"
VIAddVersionKey "FileVersion" "1.3.2"
VIAddVersionKey "LegalCopyright" "CoreLatex"
!define MUI_ICON ".cache\CoreLatex.ico"
!define MUI_UNICON ".cache\CoreLatex.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 CoreLatex"
!define MUI_WELCOMEPAGE_TEXT "在本机编辑论文、编译 LaTeX 和预览 PDF。$\r$\n$\r$\n应用自带独立的 TeX、Python 和 Windows 隔离运行组件，不修改系统 PATH。已有项目和偏好设置将保留。$\r$\n$\r$\n安装包包含 Microsoft Edge WebView2 离线安装程序，仅在缺少运行时时安装。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\CoreLatex.exe"
!define MUI_FINISHPAGE_RUN_TEXT "打开 CoreLatex"
!define MUI_UNCONFIRMPAGE_TEXT_TOP "将移除 CoreLatex 及其内置工具。项目、模型配置和本地偏好将保留在安装时选择的数据目录。"
!insertmacro MUI_PAGE_WELCOME
Page custom ShowLocations LeaveLocations
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!include /CHARSET=UTF8 "Locations.nsh"
!include /CHARSET=UTF8 "ProgramFiles.nsh"

!macro CheckRunning
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\CoreLatex.Desktop") p.r0'
  StrCmp $0 0 done
  System::Call 'kernel32::CloseHandle(p r0)'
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
  !insertmacro CheckRunning
  Call InitLocations
FunctionEnd

Function un.onInit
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
  StrCmp $verifyOnly "1" validate
  !insertmacro CheckRunning
  validate:
  Push "prepare"
  Call RunLocationCheck
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors unpackFailed
  InitPluginsDir
  DetailPrint "正在解压本地编译和写作环境…"
  File /oname=$PLUGINSDIR\CoreLatex.zip "out\CoreLatex-Windows-x64.zip"
  Push "stage"
  Call RunLocationCheck
  ClearErrors
  nsExec::Exec '"$SYSDIR\tar.exe" -xf "$PLUGINSDIR\CoreLatex.zip" -C "$INSTDIR"'
  Pop $0
  IfErrors unpackFailed
  StrCmp $0 0 unpacked
  unpackFailed:
    Push "restore"
    Call RunLocationCheck
    MessageBox MB_ICONSTOP|MB_OK "解压失败。请检查磁盘空间和 Windows tar.exe，或使用免安装 ZIP。" /SD IDOK
    SetErrorLevel 2
    Abort
  unpacked:
  IfFileExists "$INSTDIR\runtime\CoreLatex.Isolate.exe" 0 unpackFailed
  IfFileExists "$INSTDIR\runtime\tex\bin\windows\pdflatex.exe" 0 unpackFailed
  DetailPrint "正在准备 Windows 隔离运行环境…"
  ClearErrors
  nsExec::Exec '"$INSTDIR\runtime\CoreLatex.Isolate.exe" --prepare'
  Pop $0
  IfErrors isolationFailed
  StrCmp $0 0 isolationReady
  isolationFailed:
    Push "restore"
    Call RunLocationCheck
    MessageBox MB_ICONSTOP|MB_OK "无法设置隔离运行环境。请使用支持 Windows 访问控制的本地 NTFS 目录并检查写入权限。" /SD IDOK
    SetErrorLevel 4
    Abort
  isolationReady:
  Push "commit"
  Call RunLocationCheck
  ClearErrors
  ExecWait '"$INSTDIR\CoreLatex.exe" --check-profile "$ProfileDir"' $0
  IfErrors locationFailed
  StrCmp $0 0 profileReady
  locationFailed:
    MessageBox MB_ICONSTOP|MB_OK "应用未能读取所选数据目录，请检查目录权限。" /SD IDOK
    SetErrorLevel 6
    Abort
  profileReady:
  Push "finish"
  Call RunLocationCheck
  StrCmp $verifyOnly "1" 0 normal
    IfFileExists "$INSTDIR\runtime\tex\bin\windows\xelatex.exe" 0 unpackFailed
    IfFileExists "$INSTDIR\runtime\python\python.exe" 0 unpackFailed
    IfFileExists "$INSTDIR\server\node_modules\better-sqlite3\build\Release\better_sqlite3.node" 0 unpackFailed
    IfFileExists "$INSTDIR\web\dist\index.html" 0 unpackFailed
    ClearErrors
    ExecWait '"$INSTDIR\CoreLatex.exe" --check-webview' $0
    IfErrors unpackFailed
    SetErrorLevel $0
    SetOutPath "$TEMP"
    Return
  normal:
  ExecWait '"$INSTDIR\CoreLatex.exe" --check-webview' $0
  StrCmp $0 0 browserReady
    InitPluginsDir
    File /oname=$PLUGINSDIR\MicrosoftEdgeWebView2RuntimeInstallerX64.exe ".cache\MicrosoftEdgeWebView2RuntimeInstallerX64.exe"
    ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebView2RuntimeInstallerX64.exe" /silent /install'
    ExecWait '"$INSTDIR\CoreLatex.exe" --check-webview' $0
    StrCmp $0 0 browserReady
    MessageBox MB_ICONSTOP|MB_OK "无法安装 WebView2。请安装 Microsoft Edge WebView2 Evergreen x64 离线运行时，再重试。" /SD IDOK
    Abort
  browserReady:
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\CoreLatex.lnk" "$INSTDIR\CoreLatex.exe"
  CreateShortcut "$DESKTOP\CoreLatex.lnk" "$INSTDIR\CoreLatex.exe"
  WriteRegStr HKCU "${REGKEY}" "DisplayName" "CoreLatex"
  WriteRegStr HKCU "${REGKEY}" "DisplayVersion" "1.3.2"
  WriteRegStr HKCU "${PROFILEKEY}" "DataLocation" "$ProfileDir"
  WriteRegStr HKCU "${REGKEY}" "DisplayIcon" "$INSTDIR\CoreLatex.exe"
  WriteRegStr HKCU "${REGKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${REGKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${REGKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${REGKEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\CoreLatex.lnk"
  Delete "$DESKTOP\CoreLatex.lnk"
  DeleteRegKey HKCU "${REGKEY}"
  !insertmacro RemoveProgramFiles
SectionEnd
