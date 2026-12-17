; Includes used by setup.nsi.

!ifdef APP_ARM64
  !ifndef APP_64
    ; makensis does not find an !include path written with forward slashes
    !include /CHARSET=UTF8 "${__FILEDIR__}\i18n\arm64.nsh"
  !endif
!endif
