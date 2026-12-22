; Keep in sync with ProgramItems in Locations.cs. The installation root
; may also hold all user projects. Only remove the root when it is empty.
!macro RemoveProgramFiles
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\server"
  RMDir /r "$INSTDIR\web"
  Delete "$INSTDIR\CoreLatex.exe"
  Delete "$INSTDIR\Microsoft.Web.WebView2.Core.dll"
  Delete "$INSTDIR\Microsoft.Web.WebView2.WinForms.dll"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\WebView2-LICENSE.txt"
  Delete "$INSTDIR\ThirdPartyNotices.txt"
  Delete "$INSTDIR\Windows-使用说明.txt"
  Delete "$INSTDIR\.corelatex-profile"
  Delete "$INSTDIR\.corelatex-install"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
!macroend
