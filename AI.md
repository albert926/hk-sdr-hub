# AI.md — Technical Guide for AI Agents & Contributors

This document summarizes the architecture, hardware constraints, wire protocols, API surface, and invariants of **HK SDR Hub** so AI coding assistants can inspect, extend, and deploy the project safely.

---

## 1. Architecture & Three Runtime Modes

HK SDR Hub is a full-stack Software-Defined Radio dashboard targeting the **RTL-SDR Blog V4L** (`R828S` + `RTL2832U`) across three interchangeable runtime topologies sharing one React/TypeScript SPA (`frontend/`):

1. **Local Native V4L Host (`backend/main.py`)**
   - Runs locally on macOS (`arm64`) or Linux (e.g., Raspberry Pi Zero 2 W) on port `8080`.
   - Owns native subprocesses (`vendor/local/bin/readsb`, `AIS-catcher`, `rtl_sdr`, `rtl_biast`) linked to `vendor/local/lib/librtlsdr`.
   - Can optionally connect outbound to a remote Relay Hub via `HostRelayClient` (`HK_SDR_RELAY_URL`).

2. **Central Relay Hub (`backend/relay_server.py` + `Dockerfile.relay`)**
   - Runs on `server0` (port `8090`, behind Apache TLS reverse proxy at `https://sdr.alberttalkstech.com`) with **zero SDR hardware**.
   - Accepts one Hoster WebSocket at `/ws/host`, fans out `/ws/status`, `/ws/adsb`, `/ws/ais`, `/ws/waterfall`, `/ws/gps`, `/ws/chat`, `/ws/audio`, and `/ws/tracker` to connected Clients, and forwards `POST /api/...` control commands back down `/ws/host` (`type: "cmd"` / `"cmd_res"`).
   - Also serves `frontend/dist` and runs `TrackerService` (`data/tracks.db`) and HTTP enrichment (`backend/enrichment.py`).

3. **In-Browser WebUSB Hoster (`frontend/src/webusb/`)**
   - Chrome / Edge / Brave hosts an RTL-SDR Blog V4L directly over WebUSB (`rtlSdrV4L.ts`) with zero local server install.
   - Offloads all DSP to a dedicated Web Worker (`dspWorker.ts` + `dsp.ts`) using Transferable `ArrayBuffer`s.
   - In `Host + Client` role, feeds the local UI at 0 ms latency while streaming to remote Clients over `/ws/host`.

---

## 2. Repository Map

| Path | Purpose |
| :--- | :--- |
| `backend/main.py` | Local FastAPI app, hardware lock transitions, REST + WebSocket endpoints |
| `backend/relay_server.py` | Lightweight Relay Hub FastAPI app (NO `numpy`/`scipy`/SDR decoder imports) |
| `backend/host_relay_client.py` | Outbound `/ws/host` bridge from local native host to Relay Hub |
| `backend/hardware_manager.py` | Single-dongle ownership, USB/SDR++ probing, settings & snapshot state |
| `backend/config.py` | Paths, Eco-mode auto-detect, FM ranking, dynamic `get_antenna_coach()` |
| `backend/adsb_service.py` | Mode-S 1090 MHz `readsb` runner & aircraft JSON parser |
| `backend/ais_service.py` | Dual-channel 162 MHz `AIS-catcher` runner & vessel parser |
| `backend/radio_service.py` | `IqDspEngine` (`WFM`/`NFM`/`AM`/`USB`/`LSB`, waterfall FFT, FM band scan) |
| `backend/gps_service.py` | GPS L1 (`1575.42 MHz`) PRN 1–32 parallel FFT Gold-code acquisition |
| `backend/flipper_chat_service.py` | Long-range GFSK `9.993 kbaud` CC1101 demodulator, FEC, burst reassembly, `esubghz_chat` decryption |
| `backend/aes_gcm.py` | Pure-Python standard-library AES-256-GCM + `derive_esubghz_key()` |
| `backend/tracker_service.py` | SQLite (`data/tracks.db`) + Cloudflare D1 store for tracks, watch rules, alerts, and Flipper chat history |
| `backend/d1_store.py` | Zero-extra-dep (`httpx`) Cloudflare D1 REST API v4 client & non-blocking background syncer |
| `scripts/migrate_to_d1.py` | Provision Cloudflare D1 database (`hk-sdr-hub`), apply 6-table schema, and migrate SQLite rows |
| `backend/enrichment.py` | Aircraft/vessel metadata & photo lookup + IP geolocation |
| `frontend/src/App.tsx` | Top-level role/mode state, WebSocket wiring, keyboard shortcuts (`1`–`5`) |
| `frontend/src/api.ts` | Typed REST client + `wsUrl()` helper |
| `frontend/src/types.ts` | Shared TypeScript interfaces (`AppMode`, `HardwareStatus`, `FlipperChatSnapshot`, etc.) |
| `frontend/src/components/TopBar.tsx` | Desktop mode switcher, hardware status pill, gain/Bias-T/Eco/theme popover |
| `frontend/src/components/AdsbView.tsx` | ADS-B 1090 live map & aircraft drawer |
| `frontend/src/components/AisView.tsx` | Marine AIS 162 live map & vessel drawer |
| `frontend/src/components/RadioView.tsx` | Waterfall + HK/PRD FM networks & presets |
| `frontend/src/components/GpsView.tsx` | GPS L1 PRN constellation & manual/device/IP location |
| `frontend/src/components/FlipperChatView.tsx` | Receive-only Flipper Sub-GHz Chat UI (Tuner, Long-Range toggle, AES-GCM key, Telemetry, Waterfall, Chat Feed, Raw Packets) |
| `frontend/src/components/HostConsoleView.tsx` | Host station status, WebUSB host trigger, share URL |
| `frontend/src/components/WaterfallCanvas.tsx` | Reusable click-to-tune spectrum + scrolling waterfall canvas |
| `frontend/src/components/AntennaCoach.tsx` | Dipole leg length & gain advisor |
| `frontend/src/webusb/rtlSdrV4L.ts` | Pure TypeScript WebUSB RTL2832U + R820T/R828D/R828S driver |
| `frontend/src/webusb/dsp.ts` | Pure TypeScript `WebRadioDsp`, `WebAdsbDecoder`, `WebAisDecoder`, `WebGpsScanner`, `WebFlipperChatDecoder` |
| `frontend/src/webusb/dspWorker.ts` | Dedicated Web Worker orchestrating IQ blocks & chat config/snapshots |
| `frontend/src/webusb/browserHostEngine.ts` | Pipelined 3-in-flight WebUSB reader, relay command handler, local fast-path |
| `presets/hk_frequencies.json` | 60 HK/PRD channels, FM networks, antenna profiles (`adsb`, `marine`, `airband`, `fm`, `hf`, `gps`, `subghz`) |
| `scripts/test_backend.py` | Automated pytest suite (14 tests covering DSP, AES-GCM, Flipper Chat, API, Relay, Tracker) |
| `Dockerfile.relay` | Multi-stage Docker build (Node 20 builds `frontend/dist`; Python 3.11-slim runs `backend.relay_server:app`) |

---

## 3. Non-Negotiable Hardware & Code Invariants

1. **V4L Driver Rules:**
   - Never pass `-D` or enable Direct Sampling (`direct_sampling` is always `False`). The V4L engages its internal `28.8 MHz` upconverter automatically.
   - Sample rate must never exceed `2_560_000` Hz (default `2_400_000` Hz).
   - `bias_t` is strictly `False` by default and requires explicit `confirm_bias_t: true` in `/api/hardware/settings`.
   - Always register new modes with `hw.register_stop_callback(...)` in `backend/main.py` and keep single-dongle ownership in both `HardwareManager` and `BrowserHostEngine`.

2. **Relay Container Isolation (`Dockerfile.relay`):**
   - `Dockerfile.relay` only installs `fastapi`, `uvicorn`, `websockets`, and `httpx` — **NOT `numpy` or `scipy`**.
   - `backend/relay_server.py` must **never** import `backend.adsb_service`, `backend.ais_service`, `backend.radio_service`, `backend.gps_service`, `backend.flipper_chat_service`, `numpy`, or `scipy`.

3. **Preset & UI Invariants:**
   - `scripts/test_backend.py` asserts `len(presets["channels"]) == 60`. Do not alter `channels` count unintentionally.
   - In `frontend/src/App.tsx`, `waterfallFrame` must only be cleared when `status?.mode !== 'radio' && status?.mode !== 'chat'`.
   - Never leak encryption passwords or raw hex keys in `/api/chat/snapshot` or `/ws/chat`. Only expose `encryption_mode`, `key_configured`, and the 8-char `key_fingerprint` (`SHA-256(key)[:4]`).

---

## 4. Flipper Zero Sub-GHz Chat Protocol (`esubghz_chat` & `subghz chat`, RX-Only)

Both `backend/flipper_chat_service.py` (Python) and `frontend/src/webusb/dsp.ts` (`WebFlipperChatDecoder`, TypeScript) implement identical DSP and cryptographic decoding:

- **Physical / CC1101 Layer (`FuriHalSubGhzPresetGFSK9_99KbAsync`):**
  - Modulation: GFSK (`BT = 0.5`), `9992.98095703125` baud, `±19042.96875` Hz deviation.
  - Framing (`PKTCTRL0 = 0x05`, `MDMCFG2 = 0x13`, `SYNC1 = 0x46`, `SYNC0 = 0x4C`):
    `4 × 0xAA` preamble → `0x46 0x4C 0x46 0x4C` repeated 32-bit sync → `L` (`1..62`) length byte → `L` payload bytes → 2-byte big-endian CRC-16 (`poly = 0x8005`, `init = 0xFFFF`, MSB-first, no final XOR over `[L] + payload`).
- **Long-Range SDR Receiver Pipeline:**
  - Tunes RTL-SDR to `freq_hz - 64_000` at `256_000` S/s (`CHAT_OFFSET_HZ = -64_000`), avoiding the RTL2832U DC spike.
  - Digital `-fs/4` NCO shift (`[1, -j, -1, +j]`) centers the Flipper signal at `0 Hz`.
  - 6th-order lowpass (`32 kHz` in `long_range` mode, `48 kHz` in wide crystal-offset mode) + decimate by 2 → `128_000` S/s (`~12.809` samples/symbol).
  - Quadrature FM discriminator + 11-tap moving average matched filter + overlapping tail (`max_packet_samples`) so packets crossing 64 ms IQ chunk boundaries are never lost.
  - 48-bit zero-mean normalized correlation (`0xAAAA464C464C`, threshold `>= 0.62`), preamble-locked AFC DC-bias / CFO estimation, fine timing search (`0, ±0.35` sym), and **1-bit soft Chase CRC recovery** over the 16 weakest soft symbols when `long_range` is enabled.
- **Application & `esubghz_chat` Encryption Layer:**
  - Plaintext bursts (CLI `subghz chat` or unencrypted `esubghz_chat`) reassemble until `\n` or `250 ms` gap.
  - Key derivation: `password` → `SHA-256(password)`, `hex` → 32-byte raw AES-256 key.
  - Primary wire format: `run_id (8 B) || counter (4 B BE) || iv (12 B) || tag (16 B) || ciphertext`, with `AAD = run_id || counter`. Secondary fallback tries `iv (12 B) || tag (16 B) || ciphertext` with empty AAD and `run_id || counter` inside plaintext.
  - Tracks per-`run_id` max counter (`replay_warning = True` on `counter <= prev_max`) and keeps raw bytes of `locked` messages in memory for **retroactive decryption** when a key is supplied later.

---

## 5. REST & WebSocket Endpoints

- **Status & Hardware:** `GET /api/status`, `GET /api/presets`, `POST /api/hardware/settings`, `POST /api/hardware/release`, `POST /api/hardware/resume`, `GET /api/location/ip`, `POST /api/location`
- **Modes:** `POST /api/mode/adsb`, `POST /api/mode/ais`, `POST /api/mode/radio`, `POST /api/radio/scan-fm`, `POST /api/mode/gps`, `POST /api/gps/locate`, `POST /api/mode/chat`
- **Flipper Chat:** `GET /api/chat/snapshot`, `POST /api/chat/config`, `POST /api/chat/clear`
- **Snapshots & Enrichment:** `GET /api/adsb/snapshot`, `GET /api/ais/snapshot`, `GET /api/gps/snapshot`, `GET /api/enrich/aircraft/{icao_hex}`, `GET /api/enrich/vessel/{mmsi}`
- **Tracker, Storage & Alerts:** `/api/tracker/rules`, `/api/tracker/alerts`, `/api/tracker/tracks`, `/api/tracker/timeline/{kind}`, `GET /api/storage/status`
- **WebSockets:** `/ws/status`, `/ws/adsb`, `/ws/ais`, `/ws/waterfall`, `/ws/gps`, `/ws/chat`, `/ws/audio`, `/ws/tracker`, and (Relay Hub only) `/ws/host`.

---

## 6. Verification & Deployment

```bash
# 1. Backend tests (local + relay + Flipper Chat DSP & AES-GCM)
PYTHONPATH=. .venv/bin/pytest -v scripts/test_backend.py

# 2. Frontend typecheck & production build
cd frontend && npx tsc --noEmit && npm run build

# 3. Verify relay_server imports without numpy/scipy
.venv/bin/python -c 'import backend.relay_server'
```
