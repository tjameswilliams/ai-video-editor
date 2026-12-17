#!/bin/bash
# Builds the FFmpeg that is shipped with the app, into target/ffmpeg/<version>.
#
# Homebrew's FFmpeg contains x264 and x265, which are under the GPL, and only
# runs on the version of macOS it was made for. This one is under the LGPL and
# runs on MACOS and later. It has everything the app reads and writes:
# Apple's video hardware for H.264 and HEVC, VP9, Opus, and dav1d to read AV1.
#
# The sources are downloaded from their makers once, to target/ffmpeg/sources.
# Each has to match its checksum.
set -euo pipefail
# Nothing from outside may find its way in.
unset CFLAGS CPPFLAGS LDFLAGS LIBRARY_PATH CPATH PKG_CONFIG_PATH

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/packaging/versions.sh"
SOURCES="$ROOT/target/ffmpeg/sources"
OUT="$ROOT/target/ffmpeg/$FFMPEG"
WORK="$ROOT/target/ffmpeg/work"
PARTS="$WORK/parts"
JOBS="$(sysctl -n hw.ncpu)"

if [[ -f "$OUT/complete" ]]; then
  echo "FFmpeg $FFMPEG is ready in $OUT"
  exit 0
fi

# source_of <name> <address> <checksum>: downloads it, checks it and unpacks it.
source_of() {
  local file="$SOURCES/$(basename "$2")"
  if [[ ! -f "$file" ]]; then
    echo "==> Downloading $1"
    curl --fail --location --silent --show-error --proto '=https' -o "$file.part" "$2"
    mv "$file.part" "$file"
  fi
  if ! echo "$3  $file" | shasum -a 256 --check --quiet; then
    echo "$file is not what it should be. Delete it and try again." >&2
    exit 1
  fi
  mkdir -p "$WORK/$1"
  tar -xf "$file" -C "$WORK/$1" --strip-components 1
}

rm -rf "$WORK" "$OUT"
mkdir -p "$SOURCES" "$PARTS" "$OUT"
source_of meson "$MESON_FROM" "$MESON_SUM"
source_of dav1d "$DAV1D_FROM" "$DAV1D_SUM"
source_of opus "$OPUS_FROM" "$OPUS_SUM"
source_of vpx "$VPX_FROM" "$VPX_SUM"
source_of ffmpeg "$FFMPEG_FROM" "$FFMPEG_SUM"

export MACOSX_DEPLOYMENT_TARGET="$MACOS"
FLAGS="-mmacosx-version-min=$MACOS"

# These three become part of FFmpeg's own libraries.
echo "==> Building dav1d"
(cd "$WORK/dav1d" && python3 -I "$WORK/meson/meson.py" setup build \
  --prefix "$PARTS" --libdir lib --buildtype release --default-library static \
  -Denable_tools=false -Denable_tests=false && ninja -C build install) > "$WORK/dav1d.log" 2>&1

echo "==> Building Opus"
(cd "$WORK/opus" && ./configure --prefix="$PARTS" --disable-shared --enable-static \
  --disable-doc --disable-extra-programs CFLAGS="-O3 $FLAGS" \
  && make -j "$JOBS" install) > "$WORK/opus.log" 2>&1

echo "==> Building libvpx"
mkdir "$WORK/vpx-build"
(cd "$WORK/vpx-build" && ../vpx/configure --target="arm64-darwin$DARWIN-gcc" --prefix="$PARTS" \
  --disable-shared --enable-static --enable-pic --enable-vp9-highbitdepth \
  --disable-examples --disable-tools --disable-docs --disable-unit-tests \
  --extra-cflags="$FLAGS" && make -j "$JOBS" install) > "$WORK/vpx.log" 2>&1

echo "==> Building FFmpeg $FFMPEG"
(cd "$WORK/ffmpeg" && PKG_CONFIG_LIBDIR="$PARTS/lib/pkgconfig" ./configure \
  --prefix="$OUT" --install-name-dir=@rpath \
  --enable-shared --disable-static --disable-programs --disable-doc --disable-debug \
  --disable-avdevice --disable-avfilter --disable-network --disable-autodetect \
  --enable-videotoolbox --enable-audiotoolbox --enable-zlib --enable-bzlib \
  --enable-libvpx --enable-libopus --enable-libdav1d --pkg-config-flags=--static \
  --extra-cflags="$FLAGS" --extra-ldflags="$FLAGS" \
  && make -j "$JOBS" install) > "$WORK/ffmpeg.log" 2>&1

grep -q '^#define FFMPEG_LICENSE "LGPL version 2.1 or later"' "$WORK/ffmpeg/config.h" \
  || { echo "This build of FFmpeg is not under the LGPL" >&2; exit 1; }

# What its license asks to hand on: the terms, and how it was made.
mkdir "$OUT/licenses"
cp "$WORK/ffmpeg/COPYING.LGPLv2.1" "$OUT/licenses/FFmpeg.txt"
cp "$WORK/vpx/LICENSE" "$OUT/licenses/libvpx.txt"
cp "$WORK/opus/COPYING" "$OUT/licenses/Opus.txt"
cp "$WORK/dav1d/COPYING" "$OUT/licenses/dav1d.txt"
touch "$OUT/complete"
echo "==> Done: $OUT"
