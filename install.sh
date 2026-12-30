#!/usr/bin/env bash
#
# MTA Service Map — install script
#
# Installs the app and a systemd service that serves the map and proxies the
# MTA service-alerts feed (see README.md).
#
# Usage:
#   ./install.sh [--port N] [--prefix DIR] [--uninstall]
#
# Options:
#   --port N      port to serve on                (default: $PORT or 8080)
#   --prefix DIR  install location                (default: /opt/mta-service-map
#                 for a system install, otherwise
#                 ~/.local/share/mta-service-map)
#   --uninstall   stop + remove the service (and the install files)
#
# Requirements:
#   - Python 3.9+ (standard library only — nothing to pip-install)
#   - systemd
#   - outbound HTTPS to api-endpoint.mta.info (live service alerts)
#
# Runs as root (or with passwordless sudo) -> system install. Otherwise it
# does a per-user install (~/.config/systemd/user/) and tries to enable
# lingering so the service starts at boot.

set -euo pipefail

PORT="${PORT:-8080}"
PREFIX=""
UNINSTALL=false
UNIT_NAME="mta-service-map"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# app files copied to the install prefix (dev/ tests are not served)
APP_FILES=(index.html styles.css favicon.svg lines.js clip.js prefs.js
           alerts.js app.js server.py)

usage() {
  cat <<'EOF'
Usage: ./install.sh [--port N] [--prefix DIR] [--uninstall]

  --port N      port to serve on                (default: $PORT or 8080)
  --prefix DIR  install location                (default: /opt/mta-service-map
                for a system install, otherwise ~/.local/share/mta-service-map)
  --uninstall   stop + remove the service (and the install files)
  -h, --help    show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port)     PORT="${2:?--port needs a value}"; shift 2 ;;
    --port=*)   PORT="${1#*=}"; shift ;;
    --prefix)   PREFIX="${2:?--prefix needs a value}"; shift 2 ;;
    --prefix=*) PREFIX="${1#*=}"; shift ;;
    --uninstall) UNINSTALL=true; shift ;;
    -h|--help)  usage; exit 0 ;;
    *)          echo "error: unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*) echo "error: --port must be a number (got: '$PORT')" >&2; exit 1 ;;
esac

# --- locate a suitable python3 -------------------------------------------
find_python() {
  local c v major minor
  for c in python3 python; do
    if command -v "$c" >/dev/null 2>&1; then
      v="$("$c" -c 'import sys;print("%d.%d"%sys.version_info[:2])' 2>/dev/null)" || continue
      major="${v%%.*}"; minor="${v##*.}"
      if [ "$major" -gt 3 ] || { [ "$major" -eq 3 ] && [ "$minor" -ge 9 ]; }; then
        command -v "$c"
        return 0
      fi
    fi
  done
  return 1
}

PY_ABS="$(find_python)" || {
  echo "error: Python 3.9+ is required (standard library only)" >&2
  exit 1
}

# --- decide install mode ---------------------------------------------------
if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
  MODE="system"
elif sudo -n true 2>/dev/null; then
  SUDO="sudo"
  MODE="system"
else
  SUDO=""
  MODE="user"
fi

if [ -z "$PREFIX" ]; then
  if [ "$MODE" = "system" ]; then
    PREFIX="/opt/$UNIT_NAME"
  else
    PREFIX="$HOME/.local/share/$UNIT_NAME"
  fi
fi

# --- uninstall --------------------------------------------------------------
# Removes the service based on where its unit file actually lives (system or
# user), degrading gracefully with warnings instead of dying mid-cleanup.
if [ "$UNINSTALL" = true ]; then
  UNIT_SYS="/etc/systemd/system/$UNIT_NAME.service"
  UNIT_USR="$HOME/.config/systemd/user/$UNIT_NAME.service"

  if [ -f "$UNIT_SYS" ]; then
    if [ "$(id -u)" -eq 0 ] || sudo -n true 2>/dev/null; then
      P=""
      [ "$(id -u)" -ne 0 ] && P="sudo"
      $P systemctl disable --now "$UNIT_NAME.service" 2>/dev/null || true
      if $P rm -f "$UNIT_SYS"; then
        echo "removed $UNIT_SYS"
      else
        echo "warning: could not remove $UNIT_SYS" >&2
      fi
      $P systemctl daemon-reload
    else
      echo "note: $UNIT_SYS belongs to a system install — re-run with sudo to remove it" >&2
    fi
  elif [ -f "$UNIT_USR" ]; then
    systemctl --user disable --now "$UNIT_NAME.service" 2>/dev/null || true
    rm -f "$UNIT_USR" && echo "removed $UNIT_USR"
    systemctl --user daemon-reload 2>/dev/null || true
  else
    echo "no $UNIT_NAME.service found — nothing to uninstall"
  fi

  if [ -n "$PREFIX" ] && [ "$PREFIX" != "/" ] && [ -e "$PREFIX" ]; then
    if rm -rf "$PREFIX" 2>/dev/null; then
      echo "removed $PREFIX"
    elif sudo rm -rf "$PREFIX"; then
      echo "removed $PREFIX (with sudo)"
    else
      echo "warning: could not remove $PREFIX — remove it manually" >&2
    fi
  fi
  exit 0
fi

# --- install ----------------------------------------------------------------
echo "installing MTA Service Map"
echo "  mode:   $MODE"
echo "  prefix: $PREFIX"
echo "  port:   $PORT"
echo "  python: $PY_ABS"

if [ "$MODE" = "system" ]; then
  $SUDO mkdir -p "$PREFIX/data"
  for f in "${APP_FILES[@]}"; do
    [ -f "$SCRIPT_DIR/$f" ] && $SUDO cp "$SCRIPT_DIR/$f" "$PREFIX/"
  done
  $SUDO cp "$SCRIPT_DIR/data/routes.geojson" "$SCRIPT_DIR/data/stops.geojson" \
       "$SCRIPT_DIR/data/gtfs-stops.json" "$PREFIX/data/"
  [ -f "$SCRIPT_DIR/README.md" ]  && $SUDO cp "$SCRIPT_DIR/README.md"  "$PREFIX/" || true
  [ -f "$SCRIPT_DIR/LICENSE" ]    && $SUDO cp "$SCRIPT_DIR/LICENSE"    "$PREFIX/" || true
  $SUDO tee "/etc/systemd/system/$UNIT_NAME.service" >/dev/null <<UNIT
[Unit]
Description=MTA Service Map
After=network.target

[Service]
WorkingDirectory=$PREFIX
ExecStart=$PY_ABS $PREFIX/server.py
Restart=always
RestartSec=3
Environment=PORT=$PORT
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now "$UNIT_NAME.service"
else
  mkdir -p "$PREFIX/data" "$HOME/.config/systemd/user"
  for f in "${APP_FILES[@]}"; do
    [ -f "$SCRIPT_DIR/$f" ] && cp "$SCRIPT_DIR/$f" "$PREFIX/"
  done
  cp "$SCRIPT_DIR/data/routes.geojson" "$SCRIPT_DIR/data/stops.geojson" \
     "$SCRIPT_DIR/data/gtfs-stops.json" "$PREFIX/data/"
  [ -f "$SCRIPT_DIR/README.md" ] && cp "$SCRIPT_DIR/README.md" "$PREFIX/" || true
  [ -f "$SCRIPT_DIR/LICENSE" ]   && cp "$SCRIPT_DIR/LICENSE"   "$PREFIX/" || true
  cat > "$HOME/.config/systemd/user/$UNIT_NAME.service" <<UNIT
[Unit]
Description=MTA Service Map
After=network.target

[Service]
WorkingDirectory=$PREFIX
ExecStart=$PY_ABS $PREFIX/server.py
Restart=always
RestartSec=3
Environment=PORT=$PORT
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now "$UNIT_NAME.service"
  # best effort: start the service at boot without a login session
  loginctl enable-linger "$(id -un)" 2>/dev/null || \
    echo "note: run 'loginctl enable-linger $(id -un)' to start at boot"
fi

# --- verify -------------------------------------------------------------------
sleep 1
if command -v curl >/dev/null 2>&1; then
  if curl -sf -o /dev/null "http://localhost:$PORT/"; then
    echo ""
    echo "✓ MTA Service Map is running:  http://localhost:$PORT"
    echo "  (live alerts come from the MTA feed via /api/alerts;"
    echo "   first load may take a few seconds)"
  else
    echo ""
    echo "✗ the service started but http://localhost:$PORT did not respond."
    echo "  Check logs:  journalctl -u $UNIT_NAME -e"
    exit 1
  fi
else
  echo ""
  echo "✓ installed (curl not found — skipped the HTTP check)"
fi