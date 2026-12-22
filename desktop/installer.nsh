!macro customInit
  nsExec::ExecToLog 'taskkill /F /IM "Velox AI.exe" /T'
  SetShellVarContext current
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Velox AI"
!macroend

!macro customInstall
  CreateShortCut "$DESKTOP\Velox AI.lnk" "$INSTDIR\Velox AI.exe"
!macroend
