"""Pure-Python satellite orbit & pass predictor (zero numpy/scipy deps; safe for Relay Hub).

Tracks imaging satellites receivable with an RTL-SDR Blog V4L + V-dipole:
- METEOR-M2 3 (137.900 MHz LRPT — active)
- METEOR-M2 4 (137.900 MHz LRPT — active)
- ISS (ZARYA) (145.800 MHz SSTV PD120 / Robot36 — active)
- NOAA 19 (137.100 MHz APT — legacy/test)
- NOAA 18 (137.9125 MHz APT — legacy/test)
- NOAA 15 (137.620 MHz APT — legacy/test)

Fetches live TLEs from CelesTrak (cached to data/tle_cache.json for 6 hours)
with built-in fallback TLEs if offline, and propagates orbits using Keplerian + J2
secular perturbation equations (accurate to ~1-2 deg for pass planning & Doppler).
"""

from __future__ import annotations

import json
import math
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import httpx

from backend.config import DATA_DIR

TLE_CACHE_PATH = DATA_DIR / "tle_cache.json"
TLE_CACHE_TTL_S = 6 * 3600

# Earth physical constants (WGS-84 / EGM96)
MU_EARTH = 398600.4418  # km^3 / s^2
R_EARTH_KM = 6378.137
F_EARTH = 1.0 / 298.257223563
J2 = 1.08262668e-3
C_LIGHT = 299792.458  # km/s
OMEGA_EARTH = 7.2921150e-5  # rad/s


@dataclass(frozen=True)
class SatellitePreset:
    id: str
    name: str
    norad_id: int
    frequency_hz: int
    protocol: str  # "apt" | "sstv" | "lrpt"
    bandwidth_hz: int
    active_status: str  # "active" | "event" | "legacy"
    description: str
    antenna_note: str
    fallback_tle: Tuple[str, str]


SATELLITE_PRESETS: List[SatellitePreset] = [
    SatellitePreset(
        id="meteor-m2-4",
        name="METEOR-M2 4",
        norad_id=59051,
        frequency_hz=137_900_000,
        protocol="lrpt",
        bandwidth_hz=120_000,
        active_status="active",
        description="Active Russian polar weather satellite — 72 kbps OQPSK LRPT color Earth imagery.",
        antenna_note="137 MHz V-Dipole (53.4 cm legs, 120 deg horizontal facing N/S).",
        fallback_tle=(
            "1 59051U 24039A   26355.50000000  .00000120  00000+0  61000-4 0  9991",
            "2 59051  98.6012 315.4210 0002100  92.1400 268.0000 14.20675000145001",
        ),
    ),
    SatellitePreset(
        id="meteor-m2-3",
        name="METEOR-M2 3",
        norad_id=57166,
        frequency_hz=137_900_000,
        protocol="lrpt",
        bandwidth_hz=120_000,
        active_status="active",
        description="Active Russian polar weather satellite — 72 kbps OQPSK LRPT color Earth imagery.",
        antenna_note="137 MHz V-Dipole (53.4 cm legs, 120 deg horizontal facing N/S).",
        fallback_tle=(
            "1 57166U 23091A   26355.50000000  .00000110  00000+0  58000-4 0  9992",
            "2 57166  98.5840 132.8100 0001900 108.4500 251.6800 14.21242000181203",
        ),
    ),
    SatellitePreset(
        id="iss-sstv",
        name="ISS (ZARYA) SSTV",
        norad_id=25544,
        frequency_hz=145_800_000,
        protocol="sstv",
        bandwidth_hz=18_000,
        active_status="event",
        description="International Space Station — PD120 / Robot36 color SSTV photos during ARISS events.",
        antenna_note="145.8 MHz V-Dipole (49.0 cm legs, horizontal or slight tilt toward pass).",
        fallback_tle=(
            "1 25544U 98067A   26355.50000000  .00016717  00000+0  29500-3 0  9993",
            "2 25544  51.6395 210.3400 0005120 140.2100 219.9500 15.49812000541205",
        ),
    ),
    SatellitePreset(
        id="noaa-19",
        name="NOAA 19",
        norad_id=33591,
        frequency_hz=137_100_000,
        protocol="apt",
        bandwidth_hz=40_000,
        active_status="legacy",
        description="Classic 137.100 MHz APT dual-channel weather fax (visible + thermal IR).",
        antenna_note="137 MHz V-Dipole (53.4 cm legs, 120 deg horizontal).",
        fallback_tle=(
            "1 33591U 09005A   26355.50000000  .00000090  00000+0  72000-4 0  9994",
            "2 33591  99.0410  45.1200 0013800 198.2000 161.8500 14.12920000912007",
        ),
    ),
    SatellitePreset(
        id="noaa-18",
        name="NOAA 18",
        norad_id=28654,
        frequency_hz=137_912_500,
        protocol="apt",
        bandwidth_hz=40_000,
        active_status="legacy",
        description="Classic 137.9125 MHz APT dual-channel weather fax (visible + thermal IR).",
        antenna_note="137 MHz V-Dipole (53.4 cm legs, 120 deg horizontal).",
        fallback_tle=(
            "1 28654U 05018A   26355.50000000  .00000080  00000+0  68000-4 0  9995",
            "2 28654  98.9850 168.4000 0014200 212.5000 147.5500 14.13180000110509",
        ),
    ),
    SatellitePreset(
        id="noaa-15",
        name="NOAA 15",
        norad_id=25338,
        frequency_hz=137_620_000,
        protocol="apt",
        bandwidth_hz=40_000,
        active_status="legacy",
        description="Classic 137.620 MHz APT dual-channel weather fax (visible + thermal IR).",
        antenna_note="137 MHz V-Dipole (53.4 cm legs, 120 deg horizontal).",
        fallback_tle=(
            "1 25338U 98030A   26355.50000000  .00000075  00000+0  51000-4 0  9996",
            "2 25338  98.5820  89.2000 0010900 264.1000  95.9200 14.26540000481011",
        ),
    ),
]

SATELLITE_BY_ID: Dict[str, SatellitePreset] = {p.id: p for p in SATELLITE_PRESETS}


def _parse_tle(line1: str, line2: str) -> Dict[str, float]:
    """Parse standard 2-line element set into orbital elements (radians, km, Unix epoch)."""
    epoch_yr = int(line1[18:20])
    year = 2000 + epoch_yr if epoch_yr < 57 else 1900 + epoch_yr
    epoch_day = float(line1[20:32])
    jan1 = datetime(year, 1, 1, tzinfo=timezone.utc).timestamp()
    epoch_unix = jan1 + (epoch_day - 1.0) * 86400.0

    inc = math.radians(float(line2[8:16]))
    raan = math.radians(float(line2[17:25]))
    ecc = float("0." + line2[26:33].strip())
    argp = math.radians(float(line2[34:42]))
    m0 = math.radians(float(line2[43:51]))
    n_rev_day = float(line2[52:63])
    n_rad_s = n_rev_day * 2.0 * math.pi / 86400.0
    a_km = (MU_EARTH / (n_rad_s * n_rad_s)) ** (1.0 / 3.0)

    return {
        "epoch_unix": epoch_unix,
        "inc": inc,
        "raan": raan,
        "ecc": ecc,
        "argp": argp,
        "m0": m0,
        "n": n_rad_s,
        "a": a_km,
    }


def _gmst_rad(unix_ts: float) -> float:
    """Greenwich Mean Sidereal Time (radians) from Unix timestamp."""
    jd = unix_ts / 86400.0 + 2440587.5
    t = (jd - 2451545.0) / 36525.0
    gmst_deg = (
        280.46061837
        + 360.98564736629 * (jd - 2451545.0)
        + 0.000387933 * t * t
        - (t * t * t) / 38710000.0
    )
    return math.radians(gmst_deg % 360.0)


def _propagate_eci(elem: Dict[str, float], unix_ts: float) -> Tuple[Tuple[float, float, float], Tuple[float, float, float]]:
    """Propagate Keplerian + J2 secular orbit to ECI position (km) & velocity (km/s)."""
    dt = unix_ts - elem["epoch_unix"]
    a = elem["a"]
    e = elem["ecc"]
    inc = elem["inc"]
    n0 = elem["n"]

    p = a * (1.0 - e * e)
    j2_factor = 1.5 * J2 * (R_EARTH_KM / p) ** 2 * n0
    raan_dot = -j2_factor * math.cos(inc)
    argp_dot = 0.5 * j2_factor * (5.0 * math.cos(inc) ** 2 - 1.0)
    m_dot = n0 + 0.5 * j2_factor * math.sqrt(max(1e-9, 1.0 - e * e)) * (3.0 * math.cos(inc) ** 2 - 1.0)

    raan = elem["raan"] + raan_dot * dt
    argp = elem["argp"] + argp_dot * dt
    m = (elem["m0"] + m_dot * dt) % (2.0 * math.pi)

    # Solve Kepler's equation E - e*sin(E) = M via Newton-Raphson
    e_anom = m
    for _ in range(6):
        f_val = e_anom - e * math.sin(e_anom) - m
        f_der = 1.0 - e * math.cos(e_anom)
        e_anom -= f_val / f_der

    cos_e = math.cos(e_anom)
    sin_e = math.sin(e_anom)
    sqrt_1me2 = math.sqrt(max(1e-12, 1.0 - e * e))

    # Perifocal position & velocity
    r_mag = a * (1.0 - e * cos_e)
    x_p = a * (cos_e - e)
    y_p = a * sqrt_1me2 * sin_e
    v_factor = math.sqrt(MU_EARTH * a) / max(1.0, r_mag)
    vx_p = -v_factor * sin_e
    vy_p = v_factor * sqrt_1me2 * cos_e

    c_o, s_o = math.cos(raan), math.sin(raan)
    c_w, s_w = math.cos(argp), math.sin(argp)
    c_i, s_i = math.cos(inc), math.sin(inc)

    px = c_o * c_w - s_o * s_w * c_i
    py = s_o * c_w + c_o * s_w * c_i
    pz = s_w * s_i
    qx = -c_o * s_w - s_o * c_w * c_i
    qy = -s_o * s_w + c_o * c_w * c_i
    qz = c_w * s_i

    pos = (x_p * px + y_p * qx, x_p * py + y_p * qy, x_p * pz + y_p * qz)
    vel = (vx_p * px + vy_p * qx, vx_p * py + vy_p * qy, vx_p * pz + vy_p * qz)
    return pos, vel


def _observer_eci(lat_deg: float, lon_deg: float, alt_km: float, unix_ts: float) -> Tuple[Tuple[float, float, float], Tuple[float, float, float]]:
    lat = math.radians(lat_deg)
    lon = math.radians(lon_deg)
    theta = _gmst_rad(unix_ts) + lon

    e2 = 2.0 * F_EARTH - F_EARTH * F_EARTH
    n_val = R_EARTH_KM / math.sqrt(1.0 - e2 * math.sin(lat) ** 2)
    x = (n_val + alt_km) * math.cos(lat) * math.cos(theta)
    y = (n_val + alt_km) * math.cos(lat) * math.sin(theta)
    z = (n_val * (1.0 - e2) + alt_km) * math.sin(lat)

    vx = -OMEGA_EARTH * y
    vy = OMEGA_EARTH * x
    vz = 0.0
    return (x, y, z), (vx, vy, vz)


def compute_look_angles(
    tle: Tuple[str, str],
    obs_lat: float,
    obs_lon: float,
    unix_ts: float,
    freq_hz: int = 137_900_000,
) -> Dict[str, float]:
    """Compute Azimuth, Elevation, Range, Doppler shift, and Sub-Satellite Lat/Lon."""
    elem = _parse_tle(tle[0], tle[1])
    sat_pos, sat_vel = _propagate_eci(elem, unix_ts)
    obs_pos, obs_vel = _observer_eci(obs_lat, obs_lon, 0.05, unix_ts)

    rx = sat_pos[0] - obs_pos[0]
    ry = sat_pos[1] - obs_pos[1]
    rz = sat_pos[2] - obs_pos[2]
    rvx = sat_vel[0] - obs_vel[0]
    rvy = sat_vel[1] - obs_vel[1]
    rvz = sat_vel[2] - obs_vel[2]

    range_km = math.sqrt(rx * rx + ry * ry + rz * rz)
    range_rate_kms = (rx * rvx + ry * rvy + rz * rvz) / max(1e-6, range_km)
    doppler_hz = -(range_rate_kms / C_LIGHT) * float(freq_hz)

    lat = math.radians(obs_lat)
    theta = _gmst_rad(unix_ts) + math.radians(obs_lon)
    sin_lat, cos_lat = math.sin(lat), math.cos(lat)
    sin_th, cos_th = math.sin(theta), math.cos(theta)

    south = sin_lat * cos_th * rx + sin_lat * sin_th * ry - cos_lat * rz
    east = -sin_th * rx + cos_th * ry
    up = cos_lat * cos_th * rx + cos_lat * sin_th * ry + sin_lat * rz

    el_deg = math.degrees(math.asin(max(-1.0, min(1.0, up / max(1e-6, range_km)))))
    az_deg = math.degrees(math.atan2(east, -south)) % 360.0

    # Sub-satellite point
    gmst = _gmst_rad(unix_ts)
    sat_lon = math.degrees(math.atan2(sat_pos[1], sat_pos[0]) - gmst)
    sat_lon = ((sat_lon + 180.0) % 360.0) - 180.0
    sat_r_xy = math.hypot(sat_pos[0], sat_pos[1])
    sat_lat = math.degrees(math.atan2(sat_pos[2], sat_r_xy))
    sat_alt_km = math.sqrt(sat_pos[0] ** 2 + sat_pos[1] ** 2 + sat_pos[2] ** 2) - R_EARTH_KM

    return {
        "az_deg": round(az_deg, 1),
        "el_deg": round(el_deg, 1),
        "range_km": round(range_km, 1),
        "range_rate_kms": round(range_rate_kms, 3),
        "doppler_hz": round(doppler_hz, 1),
        "sat_lat": round(sat_lat, 3),
        "sat_lon": round(sat_lon, 3),
        "sat_alt_km": round(sat_alt_km, 1),
    }


def predict_next_passes(
    tle: Tuple[str, str],
    obs_lat: float,
    obs_lon: float,
    start_ts: float,
    hours_ahead: float = 24.0,
    min_max_el: float = 12.0,
    max_passes: int = 3,
    step_s: float = 30.0,
) -> List[Dict[str, Any]]:
    """Scan forward in coarse steps to find upcoming overhead passes above min_max_el."""
    passes: List[Dict[str, Any]] = []
    t = start_ts
    end_ts = start_ts + hours_ahead * 3600.0
    in_pass = False
    aos_ts = start_ts
    aos_az = 0.0
    max_el = -90.0
    max_el_ts = start_ts
    max_el_az = 0.0

    while t <= end_ts and len(passes) < max_passes:
        look = compute_look_angles(tle, obs_lat, obs_lon, t)
        el = look["el_deg"]
        if el > 0.0:
            if not in_pass:
                in_pass = True
                aos_ts = t
                aos_az = look["az_deg"]
                max_el = el
                max_el_ts = t
                max_el_az = look["az_deg"]
            elif el > max_el:
                max_el = el
                max_el_ts = t
                max_el_az = look["az_deg"]
        elif in_pass:
            if max_el >= min_max_el:
                passes.append(
                    {
                        "aos_ts": round(aos_ts, 1),
                        "tca_ts": round(max_el_ts, 1),
                        "los_ts": round(t, 1),
                        "duration_s": int(max(30, round(t - aos_ts))),
                        "max_el_deg": round(max_el, 1),
                        "aos_az_deg": round(aos_az, 1),
                        "max_el_az_deg": round(max_el_az, 1),
                        "los_az_deg": round(look["az_deg"], 1),
                        "in_progress": aos_ts <= start_ts + step_s,
                    }
                )
            in_pass = False
        t += step_s

    if in_pass and max_el >= min_max_el and len(passes) < max_passes:
        passes.append(
            {
                "aos_ts": round(aos_ts, 1),
                "tca_ts": round(max_el_ts, 1),
                "los_ts": round(t, 1),
                "duration_s": int(max(30, round(t - aos_ts))),
                "max_el_deg": round(max_el, 1),
                "aos_az_deg": round(aos_az, 1),
                "max_el_az_deg": round(max_el_az, 1),
                "los_az_deg": 0.0,
                "in_progress": aos_ts <= start_ts + step_s,
            }
        )
    return passes


class TleManager:
    """Caches live CelesTrak TLEs on disk and provides pass predictions."""

    def __init__(self) -> None:
        self._tles: Dict[int, Tuple[str, str]] = {p.norad_id: p.fallback_tle for p in SATELLITE_PRESETS}
        self._fetched_at: float = 0.0
        self._source: str = "fallback"
        self._load_cache()

    def _load_cache(self) -> None:
        if not TLE_CACHE_PATH.exists():
            return
        try:
            raw = json.loads(TLE_CACHE_PATH.read_text(encoding="utf-8"))
            tles = raw.get("tles", {})
            for k, v in tles.items():
                if isinstance(v, list) and len(v) == 2:
                    self._tles[int(k)] = (str(v[0]), str(v[1]))
            self._fetched_at = float(raw.get("fetched_at", 0.0))
            self._source = str(raw.get("source", "cache"))
        except Exception:
            pass

    def _save_cache(self) -> None:
        try:
            TLE_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
            payload = {
                "fetched_at": self._fetched_at,
                "source": self._source,
                "tles": {str(k): [v[0], v[1]] for k, v in self._tles.items()},
            }
            TLE_CACHE_PATH.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        except Exception:
            pass

    async def refresh_if_stale(self, force: bool = False) -> bool:
        now = time.time()
        if not force and (now - self._fetched_at) < TLE_CACHE_TTL_S and self._source == "celestrak":
            return False

        wanted_norads = {p.norad_id for p in SATELLITE_PRESETS}
        urls = [
            "https://celestrak.org/NORAD/elements/gp.php?GROUP=weather&FORMAT=tle",
            "https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=tle",
        ]
        updated = 0
        try:
            async with httpx.AsyncClient(timeout=8.0, follow_redirects=True) as client:
                for url in urls:
                    resp = await client.get(url)
                    if resp.status_code != 200:
                        continue
                    lines = [ln.strip() for ln in resp.text.splitlines() if ln.strip()]
                    i = 0
                    while i + 2 < len(lines):
                        l1, l2 = lines[i + 1], lines[i + 2]
                        if l1.startswith("1 ") and l2.startswith("2 "):
                            try:
                                norad = int(l1[2:7])
                                if norad in wanted_norads:
                                    self._tles[norad] = (l1, l2)
                                    updated += 1
                            except Exception:
                                pass
                            i += 3
                        else:
                            i += 1
            if updated > 0:
                self._fetched_at = now
                self._source = "celestrak"
                self._save_cache()
                return True
        except Exception:
            pass
        return False

    def get_tle(self, norad_id: int) -> Tuple[str, str]:
        if norad_id in self._tles:
            return self._tles[norad_id]
        for p in SATELLITE_PRESETS:
            if p.norad_id == norad_id:
                return p.fallback_tle
        return SATELLITE_PRESETS[0].fallback_tle

    def build_passes_payload(
        self,
        obs_lat: float,
        obs_lon: float,
        now_ts: Optional[float] = None,
    ) -> Dict[str, Any]:
        ts = now_ts if now_ts is not None else time.time()
        satellites: List[Dict[str, Any]] = []
        for preset in SATELLITE_PRESETS:
            tle = self.get_tle(preset.norad_id)
            look = compute_look_angles(tle, obs_lat, obs_lon, ts, preset.frequency_hz)
            passes = predict_next_passes(tle, obs_lat, obs_lon, ts, hours_ahead=24.0, min_max_el=12.0, max_passes=3)
            satellites.append(
                {
                    "id": preset.id,
                    "name": preset.name,
                    "norad_id": preset.norad_id,
                    "frequency_hz": preset.frequency_hz,
                    "protocol": preset.protocol,
                    "bandwidth_hz": preset.bandwidth_hz,
                    "active_status": preset.active_status,
                    "description": preset.description,
                    "antenna_note": preset.antenna_note,
                    "above_horizon": look["el_deg"] > 0.0,
                    "look": look,
                    "next_passes": passes,
                }
            )
        # Sort: currently overhead first, then active/event before legacy, then soonest pass
        satellites.sort(
            key=lambda s: (
                0 if s["above_horizon"] else 1,
                0 if s["active_status"] == "active" else (1 if s["active_status"] == "event" else 2),
                s["next_passes"][0]["aos_ts"] if s["next_passes"] else 9e18,
            )
        )
        return {
            "timestamp": round(ts, 1),
            "obs_lat": round(obs_lat, 5),
            "obs_lon": round(obs_lon, 5),
            "tle_source": self._source,
            "tle_fetched_at": round(self._fetched_at, 1),
            "satellites": satellites,
        }
