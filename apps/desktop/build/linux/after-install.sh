#!/bin/bash

CLI_SHIM='/opt/Ziegel/resources/bin/ziegel'
APP_BIN='/opt/Ziegel/ziegel'
TARGET="$APP_BIN"

if [ -f "$CLI_SHIM" ]; then
    chmod 0755 "$CLI_SHIM" || true
    TARGET="$CLI_SHIM"
fi

if type update-alternatives >/dev/null 2>&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/ziegel' -a -e '/usr/bin/ziegel' -a "$(readlink '/usr/bin/ziegel')" != '/etc/alternatives/ziegel' ]; then
        rm -f '/usr/bin/ziegel'
    fi
    if [ "$TARGET" = "$CLI_SHIM" ]; then
        update-alternatives --remove 'ziegel' "$APP_BIN" >/dev/null 2>&1 || true
    fi
    update-alternatives --install '/usr/bin/ziegel' 'ziegel' "$TARGET" 100 || ln -sf "$TARGET" '/usr/bin/ziegel'
else
    ln -sf "$TARGET" '/usr/bin/ziegel'
fi

# Check if user namespaces are supported by the kernel and working with a quick test:
if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # Use SUID chrome-sandbox only on systems without user namespaces:
    chmod 4755 '/opt/Ziegel/chrome-sandbox' || true
else
    chmod 0755 '/opt/Ziegel/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

# Install apparmor profile. (Ubuntu 24+)
if apparmor_status --enabled > /dev/null 2>&1; then
  APPARMOR_PROFILE_SOURCE='/opt/Ziegel/resources/apparmor-profile'
  APPARMOR_PROFILE_TARGET='/etc/apparmor.d/ziegel'
  if [ -f "$APPARMOR_PROFILE_SOURCE" ] && apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"

    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
    fi
  else
    echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
  fi
fi
