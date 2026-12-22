!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!define REGKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\CoreLatex"
!define PROFILEKEY "Software\CoreLatex\Desktop"
Var ProfileDir
Var PreviousProfile
Var ProgramBox
Var ProfileBox
Var ProgramBrowse
Var ProfileBrowse
Var SameFolder
Var SeparateProfile
Var HeadingFont

Function InitLocations
  ReadRegStr $0 HKCU "${REGKEY}" "InstallLocation"
  StrCmp $0 "" +2
    StrCpy $INSTDIR $0
  ReadRegStr $ProfileDir HKCU "${PROFILEKEY}" "DataLocation"
  StrCmp $ProfileDir "" 0 +2
    StrCpy $ProfileDir "$LOCALAPPDATA\CoreLatex\Desktop"
  StrCpy $PreviousProfile $ProfileDir
FunctionEnd

Function ReadLocations
  ${NSD_GetText} $ProgramBox $INSTDIR
  ${NSD_GetState} $SameFolder $8
  ${If} $8 == ${BST_CHECKED}
    StrCpy $ProfileDir $INSTDIR
  ${Else}
    ${NSD_GetText} $ProfileBox $ProfileDir
  ${EndIf}
FunctionEnd

Function ProgramChanged
  Pop $9
  ${NSD_GetState} $SameFolder $8
  ${If} $8 == ${BST_CHECKED}
    ${NSD_GetText} $ProgramBox $8
    ${NSD_SetText} $ProfileBox "$8"
  ${EndIf}
FunctionEnd

Function ToggleSameFolder
  Pop $9
  ${NSD_GetState} $SameFolder $8
  ${If} $8 == ${BST_CHECKED}
    ${NSD_GetText} $ProfileBox $SeparateProfile
    EnableWindow $ProfileBox 0
    EnableWindow $ProfileBrowse 0
    Push $ProgramBox
    Call ProgramChanged
  ${Else}
    EnableWindow $ProfileBox 1
    EnableWindow $ProfileBrowse 1
    ${NSD_SetText} $ProfileBox "$SeparateProfile"
  ${EndIf}
FunctionEnd

Function SelectLocation
  Pop $0
  ${If} $0 == $ProgramBrowse
    ${NSD_GetText} $ProgramBox $1
    nsDialogs::SelectFolderDialog "选择 CoreLatex 软件安装目录" "$1"
    Pop $2
    ${If} $2 != error
      ${NSD_SetText} $ProgramBox "$2"
    ${EndIf}
  ${Else}
    ${NSD_GetText} $ProfileBox $1
    nsDialogs::SelectFolderDialog "选择 CoreLatex 数据存储目录" "$1"
    Pop $2
    ${If} $2 != error
      ${NSD_SetText} $ProfileBox "$2"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function ShowLocations
  !insertmacro MUI_HEADER_TEXT "选择安装和数据位置" "软件和数据可以放在同一文件夹，也可以分别选择位置。"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    MessageBox MB_ICONSTOP|MB_OK "无法打开目录选择页面，请重新运行安装包。"
    Quit
  ${EndIf}
  CreateFont $HeadingFont "$(^Font)" "$(^FontSize)" 700
  ${NSD_CreateLabel} 0 1u 100% 12u "软件安装位置"
  Pop $0
  SendMessage $0 ${WM_SETFONT} $HeadingFont 1
  ${NSD_CreateDirRequest} 0 16u -56u 14u "$INSTDIR"
  Pop $ProgramBox
  ${NSD_CreateBrowseButton} -51u 15u 51u 16u "浏览(&B)…"
  Pop $ProgramBrowse
  ${NSD_OnClick} $ProgramBrowse SelectLocation
  ${NSD_CreateLabel} 0 34u 100% 17u "存放 CoreLatex、TeX 编译器和 Python 环境，约需 1.3 GB。"
  Pop $0
  ${NSD_CreateLabel} 0 55u 80u 12u "数据存储位置"
  Pop $0
  SendMessage $0 ${WM_SETFONT} $HeadingFont 1
  ${NSD_CreateCheckBox} 87u 53u -87u 14u "与软件安装位置相同(&S)"
  Pop $SameFolder
  ${NSD_OnClick} $SameFolder ToggleSameFolder
  ${NSD_CreateDirRequest} 0 70u -56u 14u "$ProfileDir"
  Pop $ProfileBox
  ${NSD_CreateBrowseButton} -51u 69u 51u 16u "浏览(&D)…"
  Pop $ProfileBrowse
  ${NSD_OnClick} $ProfileBrowse SelectLocation
  ${NSD_OnChange} $ProgramBox ProgramChanged
  ${If} $INSTDIR == $ProfileDir
    ${NSD_Check} $SameFolder
    Push $SameFolder
    Call ToggleSameFolder
  ${EndIf}
  ${NSD_CreateLabel} 0 88u 100% 22u "保存项目、版本、模型设置、个人偏好和缓存。卸载时会保留此目录。"
  Pop $0
  ${NSD_CreateLabel} 0 116u 100% 29u "请选择空文件夹或已有的 CoreLatex 目录。修改数据位置不会自动迁移旧项目。"
  Pop $0
  nsDialogs::OnBack ReadLocations
  ${NSD_SetFocus} $ProgramBox
  nsDialogs::Show
FunctionEnd

; Pass text in a private UTF-16 file so Chinese paths and embedded spaces
; survive the installer/64-bit helper boundary without shell parsing.
Function RunLocationCheck
  Pop $3
  ClearErrors
  FileOpen $0 "$PLUGINSDIR\choices.txt" w
  IfErrors locationError
  FileWriteUTF16LE /BOM $0 "$INSTDIR$\r$\n$ProfileDir$\r$\n"
  FileClose $0
  IfErrors locationError
  Delete "$PLUGINSDIR\reason.txt"
  ClearErrors
  ExecWait '"$PLUGINSDIR\Locations.exe" $3' $0
  IfErrors locationError
  StrCmp $0 0 checked
  locationError:
    StrCpy $1 "无法使用所选目录。请检查路径、磁盘及当前账户的写入权限。"
    IfFileExists "$PLUGINSDIR\reason.txt" 0 +4
      FileOpen $0 "$PLUGINSDIR\reason.txt" r
      FileReadUTF16LE $0 $1
      FileClose $0
    MessageBox MB_ICONEXCLAMATION|MB_OK "$1" /SD IDOK
    SetErrorLevel 5
    Abort
  checked:
  ; GetFullPathName returns an empty string for folders not yet created.
  ; Only canonicalize after the prepare step created both destinations.
  StrCmp $3 "prepare" 0 keepPaths
    GetFullPathName $0 "$INSTDIR"
    GetFullPathName $1 "$ProfileDir"
    StrCmp $0 "" locationError
    StrCmp $1 "" locationError
    StrCpy $INSTDIR $0
    StrCpy $ProfileDir $1
  keepPaths:
  SetErrorLevel 0
FunctionEnd

Function LeaveLocations
  Call ReadLocations
  Push "check"
  Call RunLocationCheck
  StrCmp $PreviousProfile $ProfileDir done
  IfFileExists "$PreviousProfile\data\.corelatex-desktop" 0 done
  MessageBox MB_ICONQUESTION|MB_YESNO|MB_DEFBUTTON2 "已选择新的数据位置。原项目和设置会保留在以下目录，不会自动复制。$\r$\n$\r$\n$PreviousProfile$\r$\n$\r$\n继续使用新位置吗？" IDYES done
  Abort
  done:
FunctionEnd
