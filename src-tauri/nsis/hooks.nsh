; Hooks NSIS personalizados para Repuestos Félix POS.
; Protegen actualizaciones automáticas (/P /UPDATE) y manuales:
; 1) Registran cada etapa en %LOCALAPPDATA%\RepuestosFelix\POS\update.log (sin credenciales).
; 2) Esperan con margen a que repuestos-felix.exe y runtime\node.exe liberen archivos.
; 3) Restauran accesos directos faltantes tras /UPDATE (salvo /NS) y alertan si el antivirus borró el .exe.

!macro FELIX_LOG_UPDATE line
  Push $6
  StrCpy $6 "${line}"
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $7
  Push $8

  StrCpy $0 "0000"
  StrCpy $1 "00"
  StrCpy $2 "00"
  StrCpy $3 "00"
  StrCpy $4 "00"
  StrCpy $5 "00"
  System::Alloc 16
  Pop $7
  ${If} $7 P<> 0
    System::Call 'kernel32::GetSystemTime(p r7)'
    System::Call '*$7(&i2 .r0, &i2 .r1, &i2, &i2 .r2, &i2 .r3, &i2 .r4, &i2 .r5)'
    System::Free $7
    IntFmt $0 "%04d" $0
    IntFmt $1 "%02d" $1
    IntFmt $2 "%02d" $2
    IntFmt $3 "%02d" $3
    IntFmt $4 "%02d" $4
    IntFmt $5 "%02d" $5
  ${EndIf}

  CreateDirectory "$LOCALAPPDATA\RepuestosFelix\POS"
  ClearErrors
  FileOpen $8 "$LOCALAPPDATA\RepuestosFelix\POS\update.log" a
  ${IfNot} ${Errors}
    FileSeek $8 0 END
    FileWrite $8 "[$0-$1-$2T$3:$4:$5Z] $6$\r$\n"
    FileClose $8
  ${EndIf}
  ClearErrors

  Pop $8
  Pop $7
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Pop $6
!macroend

!macro NSIS_HOOK_PREINSTALL
  !define FELIX_PRE_UID ${__LINE__}
  Push $R6
  Push $R7
  Push $R8
  Push $R9

  !insertmacro FELIX_LOG_UPDATE "[NSIS_PREINSTALL] version=${VERSION} update=$UpdateMode passive=$PassiveMode noShortcut=$NoShortcutMode instdir=$INSTDIR"

  ; En actualizaciones automáticas o pasivas, esperar con margen a que la app previa
  ; y su proceso local runtime\node.exe cierren y liberen bloqueos de archivo.
  ${If} $UpdateMode = 1
  ${OrIf} $PassiveMode = 1
    StrCpy $R7 12
    felix_wait_app_${FELIX_PRE_UID}:
      nsis_tauri_utils::FindProcessCurrentUser "${MAINBINARYNAME}.exe"
      Pop $R8
      ${If} $R8 <> 0
        Goto felix_wait_app_done_${FELIX_PRE_UID}
      ${EndIf}
      IntOp $R7 $R7 - 1
      ${If} $R7 <= 0
        !insertmacro FELIX_LOG_UPDATE "[NSIS_PREINSTALL] warning=main_exe_still_running_after_wait"
        Goto felix_wait_app_done_${FELIX_PRE_UID}
      ${EndIf}
      Sleep 350
      Goto felix_wait_app_${FELIX_PRE_UID}
    felix_wait_app_done_${FELIX_PRE_UID}:

    ${If} ${FileExists} "$INSTDIR\runtime\node.exe"
      StrCpy $R7 15
      felix_wait_node_${FELIX_PRE_UID}:
        ClearErrors
        FileOpen $R9 "$INSTDIR\runtime\node.exe" a
        ${IfNot} ${Errors}
          FileClose $R9
          Goto felix_wait_node_done_${FELIX_PRE_UID}
        ${EndIf}
        IntOp $R7 $R7 - 1
        ${If} $R7 <= 0
          !insertmacro FELIX_LOG_UPDATE "[NSIS_PREINSTALL] warning=runtime_node_busy_after_wait"
          Goto felix_wait_node_done_${FELIX_PRE_UID}
        ${EndIf}
        Sleep 300
        Goto felix_wait_node_${FELIX_PRE_UID}
      felix_wait_node_done_${FELIX_PRE_UID}:
    ${EndIf}
  ${EndIf}

  ClearErrors
  Pop $R9
  Pop $R8
  Pop $R7
  Pop $R6
  !undef FELIX_PRE_UID
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $R6
  Push $R7
  Push $R8
  Push $R9

  ; Resolver carpeta del Menú Inicio (en modo /P o /UPDATE puede quedar vacía)
  StrCpy $R6 "$AppStartMenuFolder"
  ${If} $R6 == ""
    !if "${STARTMENUFOLDER}" != ""
      StrCpy $R6 "${STARTMENUFOLDER}"
    !endif
  ${EndIf}

  StrCpy $R8 0
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $R8 1
  ${EndIf}

  StrCpy $R7 0
  ${If} ${FileExists} "$INSTDIR\runtime\node.exe"
    StrCpy $R7 1
  ${EndIf}

  ; En modo /UPDATE, Tauri omite crear accesos directos. Si faltan (y no se pasó /NS),
  ; restaurarlos para evitar que la aplicación parezca desaparecida tras actualizar.
  ${If} $R8 = 1
  ${AndIf} $NoShortcutMode <> 1
    ${If} $R6 != ""
      ${IfNot} ${FileExists} "$SMPROGRAMS\$R6\${PRODUCTNAME}.lnk"
      ${AndIfNot} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
        CreateDirectory "$SMPROGRAMS\$R6"
        CreateShortcut "$SMPROGRAMS\$R6\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
        !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\$R6\${PRODUCTNAME}.lnk"
      ${EndIf}
    ${Else}
      ${IfNot} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
        CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
        !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      ${EndIf}
    ${EndIf}

    ${If} $UpdateMode = 1
    ${OrIf} $PassiveMode = 1
      ${IfNot} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
        CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
        !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  StrCpy $R9 0
  ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
    StrCpy $R9 1
  ${EndIf}

  StrCpy $0 0
  ${If} $R6 != ""
    ${If} ${FileExists} "$SMPROGRAMS\$R6\${PRODUCTNAME}.lnk"
      StrCpy $0 1
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    StrCpy $0 1
  ${EndIf}

  !insertmacro FELIX_LOG_UPDATE "[NSIS_POSTINSTALL] version=${VERSION} update=$UpdateMode passive=$PassiveMode exe_ok=$R8 node_ok=$R7 desktop_lnk=$R9 startmenu_lnk=$0 instdir=$INSTDIR"

  ; Si Windows Defender u otro antivirus puso en cuarentena el ejecutable al extraerlo,
  ; mostrar un aviso inmediato en vez de cerrar la actualización en silencio.
  ${If} $R8 = 0
    !insertmacro FELIX_LOG_UPDATE "[NSIS_POSTINSTALL] warning=main_exe_missing_after_install"
    ${IfNot} ${Silent}
      MessageBox MB_ICONEXCLAMATION "Windows Defender o tu antivirus eliminó ${MAINBINARYNAME}.exe durante la actualización.$\r$\n$\r$\nAbre Seguridad de Windows → Protección contra virus y amenazas → Historial de protección para restaurarlo, y agrega esta carpeta a exclusiones:$\r$\n$INSTDIR$\r$\n$\r$\nTus datos y ventas siguen intactos."
    ${EndIf}
  ${EndIf}

  ClearErrors
  Pop $R9
  Pop $R8
  Pop $R7
  Pop $R6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro FELIX_LOG_UPDATE "[NSIS_PREUNINSTALL] version=${VERSION} update=$UpdateMode passive=$PassiveMode instdir=$INSTDIR"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro FELIX_LOG_UPDATE "[NSIS_POSTUNINSTALL] version=${VERSION} update=$UpdateMode passive=$PassiveMode deleteAppData=$DeleteAppDataCheckboxState"
!macroend
