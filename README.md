# HK SDR Hub

Native macOS (`arm64`) Software-Defined Radio operations dashboard and Hong Kong SDR++ preset pack built for the **RTL-SDR Blog V4L** (`R828S` tuner + `RTL2832U` ADC + `1 PPM TCXO`).

## Hardware & Driver Rules Enforced

- **Genuine V4L (`R828S`) Driver:** `vendor/local/lib/librtlsdr.dylib` is compiled from `rtlsdrblog/rtl-sdr-blog` and linked directly by `rtl_sdr`, `rtl_fm`, `readsb`, and `AIS-catcher` (verified via `scripts/verify_v4l.py`).
- **Sample Rate:** Capped at `2.4 MS/s` (`2400000` Hz; max stable `2.56 MS/s`).
- **HF / Shortwave (`0.5–28.8 MHz`):** Direct Sampling (`-E direct`) is **never** enabled anywhere. The V4L engages its built-in `28.8 MHz` upconverter automatically via the driver.
- **Bias-T:** **OFF** by default everywhere. Enabling Bias-T requires an explicit confirmation step inside the top bar popover (for powered LNAs / active antennas only).
- **Single-Dongle Ownership:** Only one mode (`ADS-B 1090`, `Marine AIS 162`, `Radio & ATC`, or `SDR++.app`) holds the V4L at a time. Mode switches cleanly terminate the active decoder and wait for USB release, and a **Release for SDR++** button lets you jump into `SDR++.app` anytime.

## Quick Start

1. **Install or refresh SDR++ Hong Kong bookmarks** (backs up your existing config first):
   ```bash
   /opt/homebrew/bin/python3 scripts/install_sdrpp_presets.py
   ```
2. **Verify V4L driver linkage and non-zero RF capture** (ensure SDR++ playback is stopped first):
   ```bash
   /opt/homebrew/bin/python3 scripts/verify_v4l.py
   ```
3. **Launch the HK SDR Hub web dashboard**:
   ```bash
   ./start.sh
   ```
   Open [http://localhost:8080](http://localhost:8080) in Chrome or Safari.

## Step-by-Step Verification Guide

### (a) SDR++ Hong Kong Bookmarks
1. Open `/Applications/SDR++.app` (restart it if it was already open when you ran `install_sdrpp_presets.py`).
2. Open the **Frequency Manager** module on the left panel.
3. Confirm the 5 Hong Kong lists (`HK - Aviation Weather`, `HK - Aviation (VHHH ATC)`, `HK - Marine VHF`, `HK - FM & AM Radio`, `HK - HF Shortwave & Weather`) appear with waterfall markers enabled.
4. Click `RTHK Radio 2 (Mt Gough)` (`94.800 MHz`, `WFM`, `200 kHz`, `50 µs` de-emphasis) or `VHHH Arrival ATIS` (`128.200 MHz`, `AM`, `10 kHz`). Remember to click **Stop** in SDR++ before switching back to the web dashboard.

### (b) Live HK ADS-B Aircraft Map (`1090 MHz`)
1. Adjust both telescopic dipole legs to **6.5–6.9 cm (~2.6 in)**, **Vertical** (near a window if indoors).
2. In HK SDR Hub (`http://localhost:8080`), click **ADS-B 1090** (or press `1`).
3. Confirm the map centers on Hong Kong with `VHHH Chek Lap Kok` and `10 / 25 / 50 / 100 nm` range rings, and live aircraft plots & trails populate as `readsb` decodes 1090ES frames. Click any aircraft for altitude, speed, vertical rate, squawk, and distance.

### (c) Live HK Marine AIS Ship Map (`161.975` & `162.025 MHz`)
1. Extend both telescopic dipole legs to **44–46 cm (~17–18 in)**, **Vertical**.
2. Click **Marine AIS 162** (or press `2`).
3. `AIS-catcher` decodes both AIS channels simultaneously (`161.975` and `162.025 MHz`) inside a single `2.4 MS/s` slice, plotting ferries, tugs, and cargo ships around Victoria Harbour with MMSI, ship name, ship type, SOG, COG, and destination.

### (d) Live Browser Audio Tuning (`Radio & ATC`)
1. Click **Radio & ATC** (or press `3`).
2. Select a preset such as `RTHK Radio 2 (Mt Gough)` (`94.800 MHz`, `WFM` with `50 µs` HK de-emphasis; dipole horizontal `75–80 cm`, gain `15–20 dB`) or `VHHH Arrival ATIS` (`128.200 MHz`, `AM`; dipole vertical `56–59 cm`, gain `25–30 dB`).
3. Verify live audio streams in the browser, test the Gain and Squelch sliders, and click **Release for SDR++** when you want to hand the V4L back to `SDR++.app`.
