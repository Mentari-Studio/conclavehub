#!/usr/bin/env bash
# Build Linux packages for ConclaveHub Desktop from packages/desktop, on Linux.
#
#   packages/desktop/scripts/bundle-linux.sh
#   packages/desktop/scripts/bundle-linux.sh --deb --appimage --tar
#   packages/desktop/scripts/bundle-linux.sh --binary target/release/conclavehub-desktop --deb
#
# Compatible with bash 3.2 syntax checks run on macOS CI.
set -euo pipefail

cd "$(dirname "$0")/.."
[ "$(uname -s)" = Linux ] || { echo "bundle-linux.sh runs on Linux only" >&2; exit 1; }

DO_DEB=0
DO_APPIMAGE=0
DO_TAR=0
EXPLICIT_FORMAT=0
BINARY=""

while [ $# -gt 0 ]; do
  case "$1" in
    --deb) DO_DEB=1; EXPLICIT_FORMAT=1 ;;
    --appimage) DO_APPIMAGE=1; EXPLICIT_FORMAT=1 ;;
    --tar) DO_TAR=1; EXPLICIT_FORMAT=1 ;;
    --binary)
      shift
      [ $# -gt 0 ] || { echo "--binary requires a path" >&2; exit 2; }
      BINARY=$1
      ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ "$EXPLICIT_FORMAT" = 0 ]; then
  DO_TAR=1
  if command -v dpkg-deb >/dev/null 2>&1; then
    DO_DEB=1
  fi
  if [ -n "${APPIMAGETOOL:-}" ] || command -v appimagetool >/dev/null 2>&1; then
    DO_APPIMAGE=1
  fi
fi

VERSION=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | head -1)
[ -n "$VERSION" ] || { echo "could not read the version from Cargo.toml" >&2; exit 1; }

ARCH=$(uname -m)
case "$ARCH" in
  x86_64) DEB_ARCH=amd64 ;;
  aarch64) DEB_ARCH=arm64 ;;
  *) DEB_ARCH=$ARCH ;;
esac

if [ -z "$BINARY" ]; then
  json=$(cargo build --locked --release --message-format=json-render-diagnostics)
  BINARY=$(printf '%s\n' "$json" | awk '
    index($0, "\"reason\":\"compiler-artifact\"") &&
    index($0, "\"kind\":[\"bin\"]") &&
    index($0, "\"name\":\"conclavehub-desktop\"") &&
    match($0, /"executable":"[^"]*"/) { path = substr($0, RSTART + 14, RLENGTH - 15) }
    END { print path }')
fi

if [ -z "$BINARY" ] || [ ! -x "$BINARY" ]; then
  echo "conclavehub-desktop executable not found${BINARY:+ ($BINARY)}" >&2
  exit 1
fi

mkdir -p dist
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

DESKTOP_ENTRY="$WORK/conclavehub-desktop.desktop"
cat > "$DESKTOP_ENTRY" <<'EOF'
[Desktop Entry]
Name=ConclaveHub
Comment=Multi-agent AI coding workspace
Exec=conclavehub-desktop
Icon=conclavehub-desktop
Terminal=false
Type=Application
Categories=Development;Utility;
StartupWMClass=conclavehub-desktop
EOF

write_sha256() {
  local file=$1
  (cd dist && sha256sum "$file" > "$file.sha256")
}

if [ "$DO_TAR" = 1 ]; then
  TAR_STAGE="$WORK/conclavehub-desktop-linux-$ARCH"
  mkdir -p "$TAR_STAGE"
  cp "$BINARY" "$TAR_STAGE/conclavehub-desktop"
  chmod 0755 "$TAR_STAGE/conclavehub-desktop"
  cp "$DESKTOP_ENTRY" "$TAR_STAGE/conclavehub-desktop.desktop"
  cp assets/icon.png "$TAR_STAGE/conclavehub-desktop.png"
  cat > "$TAR_STAGE/INSTALL.txt" <<'EOF'
ConclaveHub Desktop (Linux)

Run directly:
  ./conclavehub-desktop

Required system libraries:
  Debian/Ubuntu: sudo apt install libgtk-3-0 libwebkit2gtk-4.1-0
  Fedora:        sudo dnf install gtk3 webkit2gtk4.1
  Arch:          sudo pacman -S gtk3 webkit2gtk-4.1

Optional desktop menu install:
  install -Dm755 conclavehub-desktop ~/.local/bin/conclavehub-desktop
  install -Dm644 conclavehub-desktop.desktop ~/.local/share/applications/conclavehub-desktop.desktop
  install -Dm644 conclavehub-desktop.png ~/.local/share/icons/hicolor/1024x1024/apps/conclavehub-desktop.png
EOF
  TAR_FILE="conclavehub-desktop-linux-$ARCH.tar.gz"
  tar -czf "dist/$TAR_FILE" -C "$WORK" "conclavehub-desktop-linux-$ARCH"
  write_sha256 "$TAR_FILE"
  echo "Built $(pwd)/dist/$TAR_FILE"
fi

if [ "$DO_DEB" = 1 ]; then
  command -v dpkg-deb >/dev/null 2>&1 || { echo "dpkg-deb is required for --deb" >&2; exit 1; }
  DEB_ROOT="$WORK/deb"
  mkdir -p \
    "$DEB_ROOT/DEBIAN" \
    "$DEB_ROOT/usr/bin" \
    "$DEB_ROOT/usr/share/applications" \
    "$DEB_ROOT/usr/share/pixmaps" \
    "$DEB_ROOT/usr/share/icons/hicolor/1024x1024/apps"
  cp "$BINARY" "$DEB_ROOT/usr/bin/conclavehub-desktop"
  chmod 0755 "$DEB_ROOT/usr/bin/conclavehub-desktop"
  sed 's|^Exec=conclavehub-desktop$|Exec=/usr/bin/conclavehub-desktop|' "$DESKTOP_ENTRY" \
    > "$DEB_ROOT/usr/share/applications/conclavehub-desktop.desktop"
  chmod 0644 "$DEB_ROOT/usr/share/applications/conclavehub-desktop.desktop"
  cp assets/icon.png "$DEB_ROOT/usr/share/pixmaps/conclavehub-desktop.png"
  cp assets/icon.png "$DEB_ROOT/usr/share/icons/hicolor/1024x1024/apps/conclavehub-desktop.png"
  cat > "$DEB_ROOT/DEBIAN/control" <<EOF
Package: conclavehub-desktop
Version: $VERSION
Section: devel
Priority: optional
Architecture: $DEB_ARCH
Depends: libgtk-3-0, libwebkit2gtk-4.1-0
Maintainer: Mentari Studio <hello@conclavehub.com>
Description: ConclaveHub Desktop native window client
 A lightweight native window around your local or remote ConclaveHub server.
EOF
  DEB_FILE="conclavehub-desktop-linux-$DEB_ARCH.deb"
  dpkg-deb --build --root-owner-group "$DEB_ROOT" "dist/$DEB_FILE" >/dev/null
  write_sha256 "$DEB_FILE"
  echo "Built $(pwd)/dist/$DEB_FILE"
fi

if [ "$DO_APPIMAGE" = 1 ]; then
  TOOL="${APPIMAGETOOL:-}"
  if [ -z "$TOOL" ]; then
    TOOL=$(command -v appimagetool || true)
  fi
  if [ -z "$TOOL" ] || [ ! -x "$TOOL" ]; then
    echo "appimagetool is required for --appimage (set APPIMAGETOOL or install appimagetool)" >&2
    exit 1
  fi
  APPDIR="$WORK/AppDir"
  mkdir -p "$APPDIR/usr/bin"
  cp "$BINARY" "$APPDIR/usr/bin/conclavehub-desktop"
  chmod 0755 "$APPDIR/usr/bin/conclavehub-desktop"
  cat > "$APPDIR/AppRun" <<'EOF'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/usr/bin/conclavehub-desktop" "$@"
EOF
  chmod 0755 "$APPDIR/AppRun"
  cp "$DESKTOP_ENTRY" "$APPDIR/conclavehub-desktop.desktop"
  cp assets/icon.png "$APPDIR/conclavehub-desktop.png"
  cp assets/icon.png "$APPDIR/.DirIcon"
  APPIMAGE_FILE="conclavehub-desktop-linux-$ARCH.AppImage"
  ARCH="$ARCH" APPIMAGE_EXTRACT_AND_RUN=1 "$TOOL" "$APPDIR" "dist/$APPIMAGE_FILE" >/dev/null
  chmod 0755 "dist/$APPIMAGE_FILE"
  write_sha256 "$APPIMAGE_FILE"
  echo "Built $(pwd)/dist/$APPIMAGE_FILE"
fi
