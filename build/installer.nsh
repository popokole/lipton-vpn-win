!include nsDialogs.nsh
!define MUI_FINISHPAGE_RUN_NOTCHECKED

!ifndef BUILD_UNINSTALLER
Var LiptonDesktopCheckbox
Var LiptonDesktopChoice
Var LiptonPrevUser
Var LiptonPrevMachine
Var LiptonWait

; Capture the previous installation before electron-builder uninstalls it.
!macro customInit
  ${If} $perUserInstallationFolder != ""
  ${AndIf} ${FileExists} "$perUserInstallationFolder\${APP_EXECUTABLE_FILENAME}"
    ReadRegStr $LiptonPrevUser HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  ${EndIf}
  ${If} $perMachineInstallationFolder != ""
  ${AndIf} ${FileExists} "$perMachineInstallationFolder\${APP_EXECUTABLE_FILENAME}"
    ReadRegStr $LiptonPrevMachine HKLM "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  ${EndIf}
  ClearErrors
!macroend

; 2.2.21 hides on close. Give the app time to release the tunnel and exit
; normally. Never force-kill the running VPN to start an upgrade.
!macro customCheckAppRunning
  StrCpy $LiptonWait 0
  liptonCheck:
  ; A filtered tasklist can miss an elevated app and let the old uninstaller
  ; start while files are still in use. Query the process list directly.
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${nsProcess::Unload}
  ${If} $R0 == 0
    IntOp $LiptonWait $LiptonWait + 1
    ${If} $LiptonWait < 5
      Sleep 400
      Goto liptonCheck
    ${EndIf}
    ${If} ${Silent}
    ${AndIf} $LiptonWait < 24
      Sleep 500
      Goto liptonCheck
    ${EndIf}
    ${If} $LANGUAGE == 1049
      MessageBox MB_RETRYCANCEL|MB_ICONINFORMATION "Нажмите правой кнопкой на значок Lipton VPN возле часов и выберите «Выход». Крестик только сворачивает окно.$\r$\n$\r$\nVPN ненадолго отключится. После выхода нажмите «Повторить»." /SD IDCANCEL IDRETRY liptonCheck
    ${Else}
      MessageBox MB_RETRYCANCEL|MB_ICONINFORMATION "Right-click the Lipton VPN icon by the clock and choose Exit. The close button only hides the window.$\r$\n$\r$\nYour VPN will briefly disconnect. Then choose Retry." /SD IDCANCEL IDRETRY liptonCheck
    ${EndIf}
    SetErrorLevel 1
    Quit
  ${EndIf}
  ClearErrors
!macroend

!macro customPageAfterChangeDir
  Page custom LiptonOptionsPage LiptonOptionsLeave

Function LiptonOptionsPage
  ${If} ${isUpdated}
  ${OrIf} ${isNoDesktopShortcut}
    Abort
  ${EndIf}

  ${If} $LANGUAGE == 1049
    !insertmacro MUI_HEADER_TEXT "Параметры установки" "Выберите, создавать ли ярлык на рабочем столе."
    StrCpy $0 "Создать ярлык на рабочем столе"
  ${Else}
    !insertmacro MUI_HEADER_TEXT "Installation options" "Choose whether to create a desktop shortcut."
    StrCpy $0 "Create a desktop shortcut"
  ${EndIf}
  nsDialogs::Create 1018
  Pop $1
  ${If} $1 == error
    Abort
  ${EndIf}

  ${NSD_CreateCheckbox} 0u 12u 100% 14u "$0"
  Pop $LiptonDesktopCheckbox

  ${If} $LiptonDesktopChoice == ""
    !insertmacro setLinkVars
    ${If} ${FileExists} "$oldDesktopLink"
    ${OrIfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      StrCpy $LiptonDesktopChoice ${BST_CHECKED}
    ${Else}
      StrCpy $LiptonDesktopChoice ${BST_UNCHECKED}
    ${EndIf}
  ${EndIf}
  ${NSD_SetState} $LiptonDesktopCheckbox $LiptonDesktopChoice
  nsDialogs::Show
FunctionEnd

Function LiptonOptionsLeave
  ${NSD_GetState} $LiptonDesktopCheckbox $LiptonDesktopChoice
FunctionEnd
!macroend

!macro customInstall
  ; A local receipt is consumed only by the exact new version on first launch.
  ; No network calls, identifiers, credentials or profile changes in setup.
  StrCpy $R0 $LiptonPrevUser
  ${If} $installMode == "all"
    StrCpy $R0 $LiptonPrevMachine
  ${EndIf}
  ${If} $R0 != ""
  ${AndIf} $R0 != "${VERSION}"
    StrCpy $R1 "manual_installed"
    ${If} ${isUpdated}
      StrCpy $R1 "installed"
    ${EndIf}
    SetShellVarContext current
    CreateDirectory "$LOCALAPPDATA\LiptonVPN"
    FileOpen $R2 "$LOCALAPPDATA\LiptonVPN\upgrade-${VERSION}.txt" w
    ${IfNot} ${Errors}
      FileWrite $R2 "$R0|${VERSION}|$R1"
      FileClose $R2
    ${EndIf}
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
    ClearErrors
  ${EndIf}
  ${If} $LiptonDesktopChoice == ${BST_UNCHECKED}
    Delete "$newDesktopLink"
  ${ElseIf} $LiptonDesktopChoice == ${BST_CHECKED}
  ${AndIfNot} ${FileExists} "$newDesktopLink"
    CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${EndIf}
!macroend
!endif
