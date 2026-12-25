; Before any file is replaced or removed: the app, and then the programs it started, have to let go of
; their files.
;
; Tauri's own check ends xiongbao-device.exe and waits half a second. The runner dies with the app, but not
; that fast on a slow computer, and an antivirus scan can hold a file too. A silent installer leaves out a
; file it cannot replace and still succeeds: Windows then says one version is installed with the runner of
; another in it.
;
; THE RUNNER HAS TWO NAMES. Up to 0.2.28 it was xiongbao-runner.exe; since then it is
; xiongbao-device-runner.exe (sidecar.rs, SIDECAR), so that an installer from before this check, put over a
; newer version to go back, always writes its own runner: nothing has that file open.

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

; Waits until no program has the app's files open. Five seconds to end by themselves, then the runner is
; ended; ten more, then this gives up: $R1 is 0 when every file is free. Nothing has been changed yet.
!macro XIONGBAO_WAIT_FOR_FILES
  ; The app first, with Tauri's own macro (it asks when there is a person to ask): left running, it would
  ; start its runner again.
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  StrCpy $R2 0
  ${Do}
    StrCpy $R1 0
    !insertmacro XIONGBAO_COUNT_HELD "${MAINBINARYNAME}.exe"
    !insertmacro XIONGBAO_COUNT_HELD "xiongbao-device-runner.exe"
    !insertmacro XIONGBAO_COUNT_HELD "xiongbao-runner.exe"
    !insertmacro XIONGBAO_COUNT_HELD "agent-desktop.exe"
    ${If} $R1 = 0
    ${OrIf} $R2 >= 30
      ${ExitDo}
    ${EndIf}
    ${If} $R2 = 10
      nsis_tauri_utils::KillProcessCurrentUser "xiongbao-device-runner.exe"
      Pop $R0
      nsis_tauri_utils::KillProcessCurrentUser "xiongbao-runner.exe"
      Pop $R0
    ${EndIf}
    IntOp $R2 $R2 + 1
    Sleep 500
  ${Loop}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro XIONGBAO_WAIT_FOR_FILES
  ${If} $R1 <> 0
    SetErrorLevel 3
    ; The app's own update (/R: open the app afterwards) runs when nobody is there, and the app ended itself
    ; for it. Tauri's template opens the app only after an install that worked: here the version that is
    ; still installed is opened again, and no window waits for a click. The app sees at its start that the
    ; update did not take (update.rs, Attempt).
    ;
    ; A version up to 0.2.28 has no such memory: opened again, it would download and start this installer
    ; again after 90 seconds, for as long as the file is held. It is opened again once. The next time this
    ; stays, with the message below, until somebody restarts the computer.
    ${If} $PassiveMode = 1
    ${OrIf} ${Silent}
      ${GetOptions} $CMDLINE "/R" $R0
      ${IfNot} ${Errors}
        StrCpy $R3 ""
        ${If} ${FileExists} "$INSTDIR\xiongbao-runner.exe"
          ReadRegStr $R3 HKCU "${MANUPRODUCTKEY}" "UpdateRefused"
          WriteRegStr HKCU "${MANUPRODUCTKEY}" "UpdateRefused" "1"
        ${EndIf}
        ${If} $R3 == ""
          ${GetOptions} $CMDLINE "/ARGS" $R0
          nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$R0"
          Quit
        ${EndIf}
      ${EndIf}
    ${EndIf}
    Abort "设备端的程序文件还被占用，没有替换任何文件。请重启电脑后再安装。"
  ${EndIf}
!macroend

; The runner under its old name, left by a version up to 0.2.28 that this one replaced. Nothing starts it.
!macro NSIS_HOOK_POSTINSTALL
  Delete "$INSTDIR\xiongbao-runner.exe"
  DeleteRegValue HKCU "${MANUPRODUCTKEY}" "UpdateRefused"
!macroend

; An older installer that asks first removes this version with this uninstaller. What it left behind would
; be mixed with the older version's files.
!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro XIONGBAO_WAIT_FOR_FILES
  ${If} $R1 <> 0
    SetErrorLevel 3
    Abort "设备端的程序文件还被占用，没有卸载。请重启电脑后再试。"
  ${EndIf}
  Delete "$INSTDIR\xiongbao-runner.exe"
!macroend
