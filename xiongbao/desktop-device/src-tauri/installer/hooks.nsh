; Before any file is replaced: the app, and then the programs it started, have to let go of their files.
;
; Tauri's own check ends xiongbao-device.exe and waits half a second. The runner dies with the app, but not
; that fast on a slow computer, and an antivirus scan can hold a file too. A silent installer skips a file it
; cannot replace and still succeeds: Windows then says the new version is installed with the old runner in it.

; Adds one to $R1 when the file is there and cannot be written.
!macro XIONGBAO_COUNT_HELD file
  ${If} ${FileExists} "$INSTDIR\${file}"
    ClearErrors
    FileOpen $R0 "$INSTDIR\${file}" a
    ${If} ${Errors}
      IntOp $R1 $R1 + 1
    ${Else}
      FileClose $R0
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; The app first, with Tauri's own macro (it asks when there is a person to ask): left running, it would
  ; start its runner again.
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  StrCpy $R2 0
  ${Do}
    StrCpy $R1 0
    !insertmacro XIONGBAO_COUNT_HELD "xiongbao-runner.exe"
    !insertmacro XIONGBAO_COUNT_HELD "agent-desktop.exe"
    ${IfThen} $R1 = 0 ${|} ${ExitDo} ${|}
    ; Five seconds to end by itself, then the runner is ended; ten more, then nothing is installed.
    ${If} $R2 = 10
      nsis_tauri_utils::KillProcessCurrentUser "xiongbao-runner.exe"
      Pop $R0
    ${ElseIf} $R2 >= 30
      SetErrorLevel 3
      Abort "设备端的程序文件还被占用，没有替换任何文件。请重启电脑后再安装。"
    ${EndIf}
    IntOp $R2 $R2 + 1
    Sleep 500
  ${Loop}
!macroend
