!macro customInit
  nsExec::ExecToLog 'taskkill /F /IM "Velox AI.exe" /T'
!macroend

!macro customInstall
  CreateShortCut "$DESKTOP\Velox AI.lnk" "$INSTDIR\Velox AI.exe"
!macroend
