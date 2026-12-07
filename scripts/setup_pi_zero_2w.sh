#!/usr/bin/env bash
# Setup script for portable battery-powered Raspberry Pi Zero 2 W (64-bit Raspberry Pi OS Lite)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PREFIX="$REPO_ROOT/vendor/local"
SRC_DIR="$REPO_ROOT/vendor/src"
BUILD_DIR="$REPO_ROOT/vendor/build"

echo "=== [1/4] Installing Raspberry Pi Zero 2 W build & runtime packages ==="
sudo apt-get update
sudo apt-get install -y \
  git build-essential cmake pkg-config libusb-1.0-0-dev \
  libncurses-dev libzstd-dev zlib1g-dev libssl-dev libsqlite3-dev \
  python3-venv python3-pip python3-numpy python3-scipy nodejs npm

mkdir -p "$PREFIX" "$SRC_DIR" "$BUILD_DIR"

echo "=== [2/4] Blacklisting Linux DVB-T kernel driver so RTL-SDR Blog V4L works cleanly ==="
echo 'blacklist dvb_usb_rtl28xxu' | sudo tee /etc/modprobe.d/blacklist-rtlsdr.conf >/dev/null
sudo modprobe -r dvb_usb_rtl28xxu 2>/dev/null || true

echo "=== [3/4] Compiling V4L R828S librtlsdr, readsb, and AIS-catcher (-j2 for 512 MB RAM) ==="
if [ ! -d "$SRC_DIR/rtl-sdr-blog/.git" ]; then
  git clone --depth 1 https://github.com/rtlsdrblog/rtl-sdr-blog.git "$SRC_DIR/rtl-sdr-blog"
fi
cmake -S "$SRC_DIR/rtl-sdr-blog" -B "$BUILD_DIR/rtl-sdr-blog" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$PREFIX" \
  -DDETACH_KERNEL_DRIVER=ON
cmake --build "$BUILD_DIR/rtl-sdr-blog" -j 2
cmake --install "$BUILD_DIR/rtl-sdr-blog"

if [ ! -d "$SRC_DIR/readsb/.git" ]; then
  git clone --depth 1 https://github.com/wiedehopf/readsb.git "$SRC_DIR/readsb"
fi
make -C "$SRC_DIR/readsb" -j 2 RTLSDR=yes HAVE_BIASTEE=yes DISABLE_INTERACTIVE=yes RTLSDR_PREFIX="$PREFIX"
cp "$SRC_DIR/readsb/readsb" "$PREFIX/bin/readsb"

if [ ! -d "$SRC_DIR/AIS-catcher/.git" ]; then
  git clone --depth 1 https://github.com/jvde-github/AIS-catcher.git "$SRC_DIR/AIS-catcher"
fi
PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig" cmake -S "$SRC_DIR/AIS-catcher" -B "$BUILD_DIR/AIS-catcher" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_PREFIX_PATH="$PREFIX"
cmake --build "$BUILD_DIR/AIS-catcher" -j 2
cp "$BUILD_DIR/AIS-catcher/AIS-catcher" "$PREFIX/bin/AIS-catcher"

echo "=== [4/4] Setting up Python venv, building frontend, and installing systemd Eco service ==="
python3 -m venv --system-site-packages "$REPO_ROOT/.venv"
"$REPO_ROOT/.venv/bin/pip" install fastapi "uvicorn[standard]" websockets pydantic
(cd "$REPO_ROOT/frontend" && npm install && npm run build)

SERVICE_FILE="/etc/systemd/system/hk-sdr-hub.service"
sudo tee "$SERVICE_FILE" >/dev/null <<EOF
[Unit]
Description=HK SDR Hub (Eco Mode for Pi Zero 2 W)
After=network-online.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$REPO_ROOT
Environment=ECO_MODE=1
Environment=HOST=0.0.0.0
Environment=PORT=8080
ExecStart=$REPO_ROOT/start.sh
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable hk-sdr-hub
sudo systemctl restart hk-sdr-hub
echo "Done! Open http://$(hostname).local:8080 from your phone."
