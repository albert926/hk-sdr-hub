# HK SDR Hub

Native macOS (`arm64`) & Linux (`Raspberry Pi Zero 2 W`) Software-Defined Radio operations dashboard and Hong Kong SDR++ preset pack built for the **RTL-SDR Blog V4L** (`R828S` tuner + `RTL2832U` ADC + `1 PPM TCXO`).

## Hardware & Driver Rules Enforced

- **Genuine V4L (`R828S`) Driver:** `vendor/local/lib/librtlsdr` is compiled from `rtlsdrblog/rtl-sdr-blog` and linked directly by `rtl_sdr`, `readsb`, and `AIS-catcher` (verified via `scripts/verify_v4l.py`).
- **Sample Rate:** Capped at `2.4 MS/s` (`2400000` Hz; max stable `2.56 MS/s`).
- **HF / Shortwave (`0.5–28.8 MHz`):** Direct Sampling (`-E direct` / `-D`) is **never** enabled anywhere. The V4L engages its built-in `28.8 MHz` upconverter automatically via the driver.
- **Bias-T:** **OFF** by default everywhere. Enabling Bias-T requires an explicit confirmation step inside the top bar popover (for powered LNAs or active GPS patch antennas only).
- **Single-Dongle Ownership:** Only one mode (`ADS-B 1090`, `Marine AIS 162`, `Radio & ATC`, `GPS 1575`, or `SDR++.app`) holds the V4L at a time.

## Features

- **Open Free Maps:** Uses OpenStreetMap standard tiles (Dark/Light toggle) and OpenSeaMap nautical seamarks on the Marine AIS map — no paid map tokens required.
- **All HK & PRD FM Networks + Waterfall:** Includes all 8 Hong Kong OFCA FM networks across all 7 hilltop transmitters (Mount Gough, Kowloon Peak, Castle Peak, Golden Hill, Cloudy Hill, Lamma Island, Beacon Hill) plus fill-ins and Shenzhen/Macau spillover, ranked by estimated signal strength (or live **Scan FM band** dBFS). Click any site pill inside a station or click directly on the live RF waterfall to tune.
- **GPS L1 (`1575.42 MHz`) + Map Locate:** Dedicated **GPS 1575** tab running parallel FFT Gold-code acquisition across PRN 1–32, plus a **Locate me** button on ADS-B and AIS maps that offers instant Device/Phone GPS or a brief V4L GPS L1 scan that resumes the map automatically.
- **Phone & Raspberry Pi Zero 2 W Ready:** Binds `0.0.0.0:8080` so phones on the same Wi-Fi can open the responsive mobile UI, and includes an **Eco mode** (`256 kS/s` waterfall, `24 kHz` audio) plus [setup_pi_zero_2w.sh](file:///Users/hkis/Documents/GitHub/hk-sdr-hub/scripts/setup_pi_zero_2w.sh) for future battery-powered Pi Zero 2 W builds.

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
