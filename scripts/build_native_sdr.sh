#!/usr/bin/env bash
set -euo pipefail

# Ensure Apple Silicon Homebrew takes precedence over /usr/local/bin
export PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$REPO_ROOT/vendor/src"
BUILD_DIR="$REPO_ROOT/vendor/build"
PREFIX="$REPO_ROOT/vendor/local"
JOBS="$(sysctl -n hw.ncpu)"

mkdir -p "$SRC_DIR" "$BUILD_DIR" "$PREFIX/bin" "$PREFIX/lib" "$PREFIX/include"

export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig:/opt/homebrew/opt/ncurses/lib/pkgconfig:/opt/homebrew/lib/pkgconfig"
export CMAKE_PREFIX_PATH="$PREFIX;/opt/homebrew"
export LIBRARY_PATH="/opt/homebrew/lib"
export CPATH="/opt/homebrew/include"

echo "=== [1/3] Building rtlsdrblog/rtl-sdr-blog (V4L R828S driver) ==="
if [ ! -d "$SRC_DIR/rtl-sdr-blog/.git" ]; then
  git clone --depth 1 https://github.com/rtlsdrblog/rtl-sdr-blog.git "$SRC_DIR/rtl-sdr-blog"
else
  git -C "$SRC_DIR/rtl-sdr-blog" fetch --depth 1 origin && git -C "$SRC_DIR/rtl-sdr-blog" reset --hard origin/HEAD
fi

rm -rf "$BUILD_DIR/rtl-sdr-blog"
cmake -S "$SRC_DIR/rtl-sdr-blog" -B "$BUILD_DIR/rtl-sdr-blog" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_INSTALL_PREFIX="$PREFIX" \
  -DCMAKE_INSTALL_NAME_DIR="$PREFIX/lib" \
  -DCMAKE_PREFIX_PATH="/opt/homebrew" \
  -DCMAKE_IGNORE_PREFIX_PATH="/usr/local" \
  -DCMAKE_LIBRARY_PATH="/opt/homebrew/lib" \
  -DCMAKE_INCLUDE_PATH="/opt/homebrew/include" \
  -DLIBUSB_LIBRARIES="/opt/homebrew/lib/libusb-1.0.dylib" \
  -DLIBUSB_INCLUDE_DIRS="/opt/homebrew/include/libusb-1.0" \
  -DDETACH_KERNEL_DRIVER=OFF
cmake --build "$BUILD_DIR/rtl-sdr-blog" -j "$JOBS"
cmake --install "$BUILD_DIR/rtl-sdr-blog"

echo "Verifying V4L R828S support in $PREFIX/lib/librtlsdr.dylib..."
file "$PREFIX/lib/librtlsdr.dylib"
if ! strings "$PREFIX/lib/librtlsdr.dylib" | grep -q "Blog V4L"; then
  echo "ERROR: Built librtlsdr.dylib does not contain 'Blog V4L' R828S support!" >&2
  exit 1
fi
strings "$PREFIX/lib/librtlsdr.dylib" | grep -E "Blog V4L|V4 Lite|R828" || true

echo "=== [2/3] Building wiedehopf/readsb (1090 MHz ADS-B) ==="
if [ ! -d "$SRC_DIR/readsb/.git" ]; then
  git clone --depth 1 https://github.com/wiedehopf/readsb.git "$SRC_DIR/readsb"
else
  git -C "$SRC_DIR/readsb" fetch --depth 1 origin && git -C "$SRC_DIR/readsb" reset --hard origin/HEAD
fi

# Strip -Werror if present to avoid Apple Clang SDK warning failures
perl -pi -e 's/(^|\s)-Werror(\s|$)/ /g' "$SRC_DIR/readsb/Makefile"

make -C "$SRC_DIR/readsb" clean || true
make -C "$SRC_DIR/readsb" -j "$JOBS" \
  RTLSDR=yes \
  HAVE_BIASTEE=yes \
  DISABLE_INTERACTIVE=yes \
  RTLSDR_PREFIX="$PREFIX" \
  LDFLAGS="-L$PREFIX/lib -L/opt/homebrew/lib -Wl,-rpath,$PREFIX/lib -Wl,-rpath,/opt/homebrew/lib"

cp "$SRC_DIR/readsb/readsb" "$PREFIX/bin/readsb"
chmod +x "$PREFIX/bin/readsb"

echo "Verifying readsb links to V4L librtlsdr..."
otool -L "$PREFIX/bin/readsb"
if ! otool -L "$PREFIX/bin/readsb" | grep -q "$PREFIX/lib/librtlsdr"; then
  echo "ERROR: readsb is NOT linked against $PREFIX/lib/librtlsdr!" >&2
  exit 1
fi

echo "=== [3/3] Building jvde-github/AIS-catcher (161.975 & 162.025 MHz AIS) ==="
if [ ! -d "$SRC_DIR/AIS-catcher/.git" ]; then
  git clone --depth 1 https://github.com/jvde-github/AIS-catcher.git "$SRC_DIR/AIS-catcher"
else
  git -C "$SRC_DIR/AIS-catcher" fetch --depth 1 origin && git -C "$SRC_DIR/AIS-catcher" reset --hard origin/HEAD
fi

rm -rf "$BUILD_DIR/AIS-catcher"
cmake -S "$SRC_DIR/AIS-catcher" -B "$BUILD_DIR/AIS-catcher" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_PREFIX_PATH="$PREFIX;/opt/homebrew" \
  -DCMAKE_IGNORE_PREFIX_PATH="/usr/local" \
  -DCMAKE_LIBRARY_PATH="$PREFIX/lib;/opt/homebrew/lib" \
  -DCMAKE_INCLUDE_PATH="$PREFIX/include;/opt/homebrew/include" \
  -DCMAKE_BUILD_RPATH="$PREFIX/lib;/opt/homebrew/lib" \
  -DCMAKE_INSTALL_RPATH="$PREFIX/lib;/opt/homebrew/lib"
cmake --build "$BUILD_DIR/AIS-catcher" -j "$JOBS"

cp "$BUILD_DIR/AIS-catcher/AIS-catcher" "$PREFIX/bin/AIS-catcher"
chmod +x "$PREFIX/bin/AIS-catcher"

echo "Verifying AIS-catcher links to V4L librtlsdr..."
otool -L "$PREFIX/bin/AIS-catcher"
if ! otool -L "$PREFIX/bin/AIS-catcher" | grep -q "$PREFIX/lib/librtlsdr"; then
  echo "ERROR: AIS-catcher is NOT linked against $PREFIX/lib/librtlsdr!" >&2
  exit 1
fi

echo "=== Build complete! ==="
ls -lh "$PREFIX/bin/rtl_sdr" "$PREFIX/bin/rtl_test" "$PREFIX/bin/readsb" "$PREFIX/bin/AIS-catcher" "$PREFIX/lib/librtlsdr.dylib"
