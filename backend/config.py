"""Configuration, cross-platform paths, Hong Kong FM ranking, and Antenna Coach rules."""

from __future__ import annotations

import json
import math
import os
import platform
from pathlib import Path
from typing import Any, Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
VENDOR_PREFIX = REPO_ROOT / "vendor" / "local"
VENDOR_BIN = VENDOR_PREFIX / "bin"
VENDOR_LIB = VENDOR_PREFIX / "lib"

IS_MACOS = platform.system() == "Darwin"
LIBRTLSDR_PATH = VENDOR_LIB / ("librtlsdr.dylib" if IS_MACOS else "librtlsdr.so")
READSB_BIN = VENDOR_BIN / "readsb"
AIS_CATCHER_BIN = VENDOR_BIN / "AIS-catcher"
RTL_SDR_BIN = VENDOR_BIN / "rtl_sdr"

PRESETS_PATH = REPO_ROOT / "presets" / "hk_frequencies.json"
FRONTEND_DIST = REPO_ROOT / "frontend" / "dist"
DATA_DIR = Path(os.environ.get("HK_SDR_DATA_DIR", str(REPO_ROOT / "data")))
TRACKS_DB_PATH = DATA_DIR / "tracks.db"

# Hong Kong reference coordinates
HK_CENTER_LAT = 22.3193
HK_CENTER_LON = 114.1694
VHHH_LAT = 22.3080
VHHH_LON = 113.9185
VICTORIA_HARBOUR_LAT = 22.2900
VICTORIA_HARBOUR_LON = 114.1700

# RTL-SDR Blog V4L hardware limits (NON-NEGOTIABLE)
MAX_STABLE_SAMPLE_RATE = 2560000
DEFAULT_SAMPLE_RATE = 2400000
DEFAULT_AUDIO_RATE = 48000
ECO_AUDIO_RATE = 24000
SDRPP_PROCESS_PATTERN = r"SDR\+\+\.app/Contents/MacOS/sdrpp"


def detect_eco_default() -> bool:
    """Enable Eco mode automatically via ECO_MODE=1 or on <1 GB RAM boards (e.g. Pi Zero 2 W)."""
    env_flag = os.environ.get("ECO_MODE", "").strip().lower()
    if env_flag in ("1", "true", "yes", "on"):
        return True
    if env_flag in ("0", "false", "no", "off"):
        return False
    if not IS_MACOS:
        try:
            meminfo = Path("/proc/meminfo").read_text(encoding="utf-8")
            for line in meminfo.splitlines():
                if line.startswith("MemTotal:"):
                    kb = int(line.split()[1])
                    return kb < 1_048_576
        except Exception:
            pass
    return False


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r_km = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r_km * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def get_subprocess_env() -> Dict[str, str]:
    env = dict(os.environ)
    key = "DYLD_LIBRARY_PATH" if IS_MACOS else "LD_LIBRARY_PATH"
    existing = env.get(key, "")
    env[key] = f"{VENDOR_LIB}:{existing}" if existing else str(VENDOR_LIB)
    return env


def load_presets() -> Dict[str, Any]:
    raw = json.loads(PRESETS_PATH.read_text(encoding="utf-8"))
    if "channels" not in raw and "lists" in raw:
        channels = []
        for list_name, list_obj in raw["lists"].items():
            for bm_name, bm in list_obj.get("bookmarks", {}).items():
                freq_hz = int(bm["frequency"])
                channels.append(
                    {
                        "id": f"{list_name}:{bm_name}".lower().replace(" ", "-"),
                        "name": bm_name,
                        "frequency_hz": freq_hz,
                        "frequency_mhz": round(freq_hz / 1_000_000.0, 4),
                        "mode": bm["mode"],
                        "bandwidth_hz": int(bm["bandwidth"]),
                        "deemphasis_us": int(bm.get("deemphasis_us", 0)),
                        "category": list_name.replace("HK - ", ""),
                        "sdrpp_list": list_name,
                        "antenna_band": bm.get("band", "airband"),
                        "direct_sampling": False,
                        "web_action": bm.get("web_action"),
                        "notes": bm.get("notes", ""),
                    }
                )
        raw["channels"] = channels
    return raw


def get_fm_networks_sorted(
    user_lat: float = HK_CENTER_LAT,
    user_lon: float = HK_CENTER_LON,
    measured_db: Optional[Dict[int, float]] = None,
) -> List[Dict[str, Any]]:
    """Return all HK & PRD FM networks with per-site signal estimation, sorted strongest-first."""
    raw = load_presets()
    networks = raw.get("fm_networks", [])
    measured_db = measured_db or {}
    enriched_networks: List[Dict[str, Any]] = []

    for net in networks:
        tx_list: List[Dict[str, Any]] = []
        for tx in net.get("transmitters", []):
            dist_km = round(haversine_km(user_lat, user_lon, float(tx["lat"]), float(tx["lon"])), 1)
            erp_kw = float(tx.get("erp_kw", 3.0))
            # Path-loss estimate: ERP (dBW) - 20*log10(dist_km), shifted to 0..100 scale
            raw_score = 10.0 * math.log10(max(0.05, erp_kw) * 1000.0) - 20.0 * math.log10(max(0.8, dist_km))
            est_pct = int(max(5, min(100, round((raw_score + 5.0) * 2.1))))
            freq_hz = int(tx["frequency_hz"])
            meas = measured_db.get(freq_hz)
            if meas is not None:
                # Map -65 dBFS .. -5 dBFS -> 0..100
                meas_pct = int(max(0, min(100, round((meas + 65.0) / 60.0 * 100.0))))
                rank_score = float(meas)
                bars = max(1, min(5, 1 + meas_pct // 22))
            else:
                meas_pct = None
                rank_score = float(est_pct)
                bars = max(1, min(5, 1 + est_pct // 22))

            tx_list.append(
                {
                    **tx,
                    "distance_km": dist_km,
                    "est_strength_pct": est_pct,
                    "measured_dbfs": round(meas, 1) if meas is not None else None,
                    "measured_pct": meas_pct,
                    "signal_bars": bars,
                    "_rank": rank_score,
                }
            )

        tx_list.sort(key=lambda item: (-item["_rank"], item["distance_km"]))
        best = tx_list[0] if tx_list else None
        best_rank = best["_rank"] if best else -999.0
        for item in tx_list:
            item.pop("_rank", None)

        enriched_networks.append(
            {
                "id": net["id"],
                "name": net["name"],
                "region": net.get("region", "Hong Kong"),
                "language": net.get("language", ""),
                "category": net.get("category", ""),
                "best_tx": best,
                "transmitters": tx_list,
                "_rank": best_rank,
            }
        )

    enriched_networks.sort(key=lambda item: -item["_rank"])
    for item in enriched_networks:
        item.pop("_rank", None)
    return enriched_networks


def resolve_antenna_band(app_mode: str, freq_hz: int | None = None) -> str:
    """Determine the dipole antenna band ID for the active mode or tuned frequency."""
    if app_mode == "adsb":
        return "adsb"
    if app_mode == "ais":
        return "marine"
    if app_mode == "gps":
        return "gps"
    if app_mode == "chat":
        return "subghz"
    if app_mode == "satellite":
        return "satellite"
    if freq_hz is not None:
        if freq_hz < 30_000_000:
            return "hf"
        if 87_000_000 <= freq_hz <= 108_500_000:
            return "fm"
        if 108_500_000 < freq_hz <= 144_000_000:
            return "airband"
        if 144_000_000 < freq_hz <= 200_000_000:
            return "marine"
        if 1_570_000_000 <= freq_hz <= 1_580_000_000:
            return "gps"
        if freq_hz >= 900_000_000:
            return "adsb"
    return "airband"


def get_antenna_coach(app_mode: str, freq_hz: int | None = None) -> Dict[str, Any]:
    """Return the matching Dipole Antenna Coach profile for the active mode/frequency."""
    presets = load_presets()
    band = resolve_antenna_band(app_mode, freq_hz)
    profiles = presets.get("antenna_profiles", {})
    profile = dict(profiles.get(band) or profiles["airband"])
    if band == "subghz" and freq_hz is not None and freq_hz > 0:
        freq_mhz = freq_hz / 1_000_000.0
        leg_cm = round(max(4.5, min(100.0, 7125.0 / freq_mhz)), 1)
        leg_in = round(leg_cm / 2.54, 1)
        profile["freq_range_mhz"] = f"{freq_mhz:.2f} MHz"
        profile["label"] = f"Sub-GHz Flipper Chat ({freq_mhz:.2f} MHz)"
        profile["leg_cm_target"] = leg_cm
        profile["leg_cm_min"] = round(max(4.0, leg_cm * 0.96), 1)
        profile["leg_cm_max"] = round(min(105.0, leg_cm * 1.04), 1)
        profile["leg_in"] = f"~{leg_in} in"
        profile["leg_ratio"] = round(max(0.05, min(1.0, leg_cm / 100.0)), 2)
    profile["active_mode"] = app_mode
    profile["tuned_freq_hz"] = freq_hz
    profile["upconverter_active"] = bool(freq_hz is not None and freq_hz < 28_800_000)
    profile["direct_sampling"] = False
    return profile
