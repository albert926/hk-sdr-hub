# HK SDR Hub

Native macOS (`arm64`) & Linux (`Raspberry Pi Zero 2 W`) Software-Defined Radio operations dashboard, Hong Kong SDR++ preset pack, and remote WebUSB/Relay platform built for the **RTL-SDR Blog V4L** (`R828S` tuner + `RTL2832U` ADC + `1 PPM TCXO`).

## Hardware & Driver Rules Enforced

- **Genuine V4L (`R828S`) Driver:** `vendor/local/lib/librtlsdr` is compiled from `rtlsdrblog/rtl-sdr-blog` and linked directly by `rtl_sdr`, `readsb`, and `AIS-catcher` (verified via `scripts/verify_v4l.py`).
- **Sample Rate:** Capped at `2.4 MS/s` (`2400000` Hz; max stable `2.56 MS/s`).
- **HF / Shortwave (`0.5–28.8 MHz`):** Direct Sampling (`-E direct` / `-D`) is **never** enabled anywhere. The V4L engages its built-in `28.8 MHz` upconverter automatically via the driver.
- **Bias-T:** **OFF** by default everywhere. Enabling Bias-T requires an explicit confirmation step inside the top bar popover (for powered LNAs or active GPS patch antennas only).
- **Single-Dongle Ownership:** Only one mode (`ADS-B 1090`, `Marine AIS 162`, `Radio & ATC`, `GPS 1575`, `Flipper Chat`, or `SDR++.app`) holds the V4L at a time.

## Receiver Modes & Features

- **ADS-B 1090 MHz (`readsb` / WebUSB):** Live aircraft map with trails, altitude/speed telemetry, ICAO country & aircraft enrichment, and background watchlist alerts.
- **Marine AIS 162 MHz (`AIS-catcher` / WebUSB):** Dual-channel `161.975 MHz` (87B) and `162.025 MHz` (88B) vessel decoding on OpenStreetMap + OpenSeaMap nautical seamarks.
- **Radio & ATC Waterfall (`0.5–1766 MHz`):** Real-time IQ spectrum & waterfall with `WFM` (50 µs HK de-emphasis), `NFM`, `AM`, `USB`, and `LSB` audio streaming. Includes all 8 Hong Kong OFCA FM networks across 7 hilltop transmitters plus Shenzhen/Macau spillover, ranked by estimated signal strength or live **Scan FM band** dBFS.
- **GPS L1 (`1575.42 MHz`) + Map Locate:** Parallel FFT Gold-code acquisition across PRN 1–32, plus a **Locate me** workflow supporting Device GPS, IP geolocation, manual map pins, or a brief V4L GPS L1 scan.
- **Flipper Chat (Sub-GHz RX-Only):** Long-range passive receiver for **Flipper Zero** `esubghz_chat` (plaintext and `AES-256-GCM`) and stock Flipper CLI `subghz chat` (`FuriHalSubGhzPresetGFSK9_99KbAsync` — GFSK `9.993 kbaud`, `±19.04 kHz` deviation, sync `0x464C464C`, CC1101 CRC-16 `0x8005`). Uses `-64 kHz` offset tuning, `32 kHz` narrow IF filtering, preamble-locked AFC, 1-bit soft Chase CRC recovery, multi-packet reassembly, replay counter warnings, and retroactive key unlocking in a dedicated receive-only chat UI (`TX Disabled`).
- **Tracker, Watchlists, Chat History & Cloudflare D1:** Local SQLite cache (`data/tracks.db`) backed by optional **Cloudflare D1** cloud persistence (`backend/d1_store.py`) across all 6 tables (`targets`, `track_points`, `watch_rules`, `alert_events`, `chat_messages`, `chat_packets`). Automatically hydrates on startup, mirrors writes asynchronously in a background thread, and exposes sync health at `GET /api/storage/status`. Includes `scripts/migrate_to_d1.py` for provisioning and migrating existing SQLite data.
- **Open Free Maps:** Uses OpenStreetMap / OpenFreeMap tiles (Dark/Light toggle) and OpenSeaMap seamarks — no paid map tokens required.

## Deployment Topologies

1. **Local Native V4L Host (`./start.sh`):** Runs `backend.main:app` on `0.0.0.0:8080` with native `rtl_sdr`, `readsb`, and `AIS-catcher` binaries linked against `vendor/local/lib/librtlsdr`. Suitable for macOS `arm64` or Raspberry Pi Zero 2 W (`Eco mode` supported).
2. **Central Relay Hub (`Dockerfile.relay` / `server0`):** Runs `backend.relay_server:app` on port `8090` (`https://sdr.alberttalkstech.com`) with **no SDR hardware attached** (`numpy`/`scipy` not required). Accepts an outbound `/ws/host` tunnel from either `./start.sh --relay <url>` or an in-browser WebUSB Hoster.
3. **In-Browser WebUSB Hoster:** Chrome, Edge, or Brave users can plug an RTL-SDR Blog V4L directly into their laptop/desktop and host all 5 modes (including Flipper Chat AES-256-GCM via WebCrypto) straight from the browser tab (`Host` or `Host + Client` role).

## Quick Start

1. **Install or refresh SDR++ Hong Kong bookmarks** (backs up existing config first):
   ```bash
   /opt/homebrew/bin/python3 scripts/install_sdrpp_presets.py
   ```
2. **Verify V4L driver linkage and non-zero RF capture** (ensure SDR++ playback is stopped first):
   ```bash
   /opt/homebrew/bin/python3 scripts/verify_v4l.py
   ```
3. **Launch HK SDR Hub**:
   ```bash
   ./start.sh
   ```
   Open `http://localhost:8080` on your Mac, or `http://<Mac-LAN-IP>:8080` on your phone.

## Development, Testing & Deployment

- **Run backend test suite:**
  ```bash
  PYTHONPATH=. .venv/bin/pytest -v scripts/test_backend.py
  ```
- **Typecheck & build frontend production bundle:**
  ```bash
  cd frontend && npx tsc --noEmit && npm run build
  ```
- **Deploy Central Relay Hub with Docker (`server0`):**
  ```bash
  sudo ./scripts/deploy_server0_docker.sh
  ```
