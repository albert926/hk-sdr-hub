"""Configuration, paths, Hong Kong reference coordinates, and Antenna Coach rules."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict

REPO_ROOT = Path(__file__).resolve().parent.parent
VENDOR_PREFIX = REPO_ROOT / "vendor" / "local"
VENDOR_BIN = VENDOR_PREFIX / "bin"
VENDOR_LIB = VENDOR_PREFIX / "lib"

LIBRTLSDR_PATH = VENDOR_LIB / "librtlsdr.dylib"
READSB_BIN = VENDOR_BIN / "readsb"
AIS_CATCHER_BIN = VENDOR_BIN / "AIS-catcher"
RTL_SDR_BIN = VENDOR_BIN / "rtl_sdr"

PRESETS_PATH = REPO_ROOT / "presets" / "hk_frequencies.json"
FRONTEND_DIST = REPO_ROOT / "frontend" / "dist"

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
SDRPP_PROCESS_PATTERN = r"SDR\+\+\.app/Contents/MacOS/sdrpp"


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


def resolve_antenna_band(app_mode: str, freq_hz: int | None = None) -> str:
    """Determine the dipole antenna band ID for the active mode or tuned frequency."""
    if app_mode == "adsb":
        return "adsb"
    if app_mode == "ais":
        return "marine"
    if freq_hz is not None:
        if freq_hz < 30_000_000:
            return "hf"
        if 87_000_000 <= freq_hz <= 108_500_000:
            return "fm"
        if 108_500_000 < freq_hz <= 144_000_000:
            return "airband"
        if 144_000_000 < freq_hz <= 200_000_000:
            return "marine"
        if freq_hz >= 900_000_000:
            return "adsb"
    return "airband"


def get_antenna_coach(app_mode: str, freq_hz: int | None = None) -> Dict[str, Any]:
    """Return the matching Dipole Antenna Coach profile for the active mode/frequency."""
    presets = load_presets()
    band = resolve_antenna_band(app_mode, freq_hz)
    profiles = presets.get("antenna_profiles", {})
    raw = dict(profiles.get(band) or profiles["airband"])

    leg_min = raw.get("leg_cm_min")
    leg_max = raw.get("leg_cm_max")
    if "leg_length_cm" not in raw and leg_min is not None and leg_max is not None:
        if leg_min == leg_max:
            raw["leg_length_cm"] = f"~{int(leg_min)} cm (max)"
        else:
            raw["leg_length_cm"] = f"{leg_min:g}–{leg_max:g} cm"

    gain_min = raw.get("gain_min_db")
    gain_max = raw.get("gain_max_db")
    if "gain_range_db" not in raw and gain_min is not None and gain_max is not None:
        raw["gain_range_db"] = f"{int(gain_min)}–{int(gain_max)} dB"

    default_gain = float(raw.get("default_gain_db", raw.get("gain_default_db", 28.0)))
    raw["default_gain_db"] = default_gain
    raw["gain_default_db"] = default_gain
    raw["freq_range"] = raw.get("freq_range") or raw.get("freq_range_mhz", "")
    raw["leg_length_in"] = raw.get("leg_length_in") or raw.get("leg_in", "")
    raw["leg_cm_numeric"] = float(raw.get("leg_cm_numeric", raw.get("leg_cm_target", 50.0)))
    raw["notes"] = raw.get("notes") or raw.get("note", "")

    raw["active_mode"] = app_mode
    raw["tuned_freq_hz"] = freq_hz
    raw["upconverter_active"] = bool(freq_hz is not None and freq_hz < 28_800_000)
    raw["direct_sampling"] = False
    return raw
