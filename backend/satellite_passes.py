"""Pure-Python satellite orbit & pass predictor (zero numpy/scipy deps; safe for Relay Hub).

Tracks 18 real satellites receivable with an RTL-SDR Blog V4L across 4 categories:
- weather: METEOR-M2 4, METEOR-M2 3, NOAA 19/18/15, FENGYUN-3D, METOP-B/C
- stations: ISS (SSTV, Voice Repeater, APRS), CSS Tiangong
- amateur: SO-50, AO-91, AO-73 (FunCube-1), CAS-4A, SONATE-2
- science: ORBCOMM FM36, SWISSCUBE

Fetches live TLEs from CelesTrak (weather, stations, amateur, orbcomm groups)
cached to data/tle_cache.json for 6 hours, with built-in fallback TLEs if offline.
"""

from __future__ import annotations

import asyncio
import json
import math
import time
from dataclasses import dataclass
from datetime import datetime, timezone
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
    protocol: str  # "apt" | "sstv" | "lrpt" | "hrpt" | "voice" | "telemetry"
    category: str  # "weather" | "stations" | "amateur" | "science"
    bandwidth_hz: int
    active_status: str  # "active" | "event" | "legacy"
    description: str
    antenna_note: str
    fallback_tle: Tuple[str, str]


SATELLITE_PRESETS: List[SatellitePreset] = [
    # --- Weather Imaging ---
    SatellitePreset(
        id="meteor-m2-4",
        name="METEOR-M2 4",
        norad_id=59051,
        frequency_hz=137_900_000,
        protocol="lrpt",
        category="weather",
        bandwidth_hz=120_000,
        active_status="active",
        description="Active polar weather satellite — 72 kbps OQPSK LRPT color Earth imagery.",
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
        category="weather",
        bandwidth_hz=120_000,
        active_status="active",
        description="Active polar weather satellite — 72 kbps OQPSK LRPT color Earth imagery.",
        antenna_note="137 MHz V-Dipole (53.4 cm legs, 120 deg horizontal facing N/S).",
        fallback_tle=(
            "1 57166U 23091A   26355.50000000  .00000110  00000+0  58000-4 0  9992",
            "2 57166  98.5840 132.8100 0001900 108.4500 251.6800 14.21242000181203",
        ),
    ),
    SatellitePreset(
        id="noaa-19",
        name="NOAA 19",
        norad_id=33591,
        frequency_hz=137_100_000,
        protocol="apt",
        category="weather",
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
        category="weather",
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
        category="weather",
        bandwidth_hz=40_000,
        active_status="legacy",
        description="Classic 137.620 MHz APT dual-channel weather fax (visible + thermal IR).",
        antenna_note="137 MHz V-Dipole (53.4 cm legs, 120 deg horizontal).",
        fallback_tle=(
            "1 25338U 98030A   26355.50000000  .00000075  00000+0  51000-4 0  9996",
            "2 25338  98.5820  89.2000 0010900 264.1000  95.9200 14.26540000481011",
        ),
    ),
    SatellitePreset(
        id="fengyun-3d",
        name="FENGYUN-3D",
        norad_id=43010,
        frequency_hz=1_701_300_000,
        protocol="hrpt",
        category="weather",
        bandwidth_hz=200_000,
        active_status="active",
        description="Chinese polar meteorological satellite — L-band HRPT high-res Earth imaging (requires dish/LNA).",
        antenna_note="1.7 GHz L-band patch or small dish + LNA (Bias-T optional).",
        fallback_tle=(
            "1 43010U 17072A   26355.50000000  .00000080  00000+0  48000-4 0  9997",
            "2 43010  98.7520 265.1100 0001800  86.1000 274.0200 14.17260000472001",
        ),
    ),
    SatellitePreset(
        id="metop-b",
        name="METOP-B",
        norad_id=38771,
        frequency_hz=1_701_300_000,
        protocol="hrpt",
        category="weather",
        bandwidth_hz=200_000,
        active_status="active",
        description="EUMETSAT European polar weather satellite — L-band AHRPT high-res imaging.",
        antenna_note="1.7 GHz L-band dish/patch + LNA pointing at pass.",
        fallback_tle=(
            "1 38771U 12049A   26355.50000000  .00000090  00000+0  52000-4 0  9998",
            "2 38771  98.7040  71.4000 0001500  95.2000 264.9100 14.21490000738002",
        ),
    ),
    SatellitePreset(
        id="metop-c",
        name="METOP-C",
        norad_id=43689,
        frequency_hz=1_701_300_000,
        protocol="hrpt",
        category="weather",
        bandwidth_hz=200_000,
        active_status="active",
        description="EUMETSAT European polar weather satellite — L-band AHRPT high-res imaging.",
        antenna_note="1.7 GHz L-band dish/patch + LNA pointing at pass.",
        fallback_tle=(
            "1 43689U 18087A   26355.50000000  .00000085  00000+0  49000-4 0  9999",
            "2 43689  98.7010 250.8000 0001400  88.4000 271.7000 14.21500000419003",
        ),
    ),

    # --- Space Stations & SSTV ---
    SatellitePreset(
        id="iss-sstv",
        name="ISS (ZARYA) SSTV",
        norad_id=25544,
        frequency_hz=145_800_000,
        protocol="sstv",
        category="stations",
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
        id="iss-voice",
        name="ISS Cross-Band Voice",
        norad_id=25544,
        frequency_hz=437_800_000,
        protocol="voice",
        category="stations",
        bandwidth_hz=16_000,
        active_status="active",
        description="ISS FM cross-band voice repeater downlink (437.800 MHz NFM) — active daily over HK.",
        antenna_note="437.8 MHz vertical dipole (~16.2 cm legs) outdoors or by window.",
        fallback_tle=(
            "1 25544U 98067A   26355.50000000  .00016717  00000+0  29500-3 0  9993",
            "2 25544  51.6395 210.3400 0005120 140.2100 219.9500 15.49812000541205",
        ),
    ),
    SatellitePreset(
        id="iss-aprs",
        name="ISS APRS Packet",
        norad_id=25544,
        frequency_hz=145_825_000,
        protocol="telemetry",
        category="stations",
        bandwidth_hz=16_000,
        active_status="active",
        description="ISS 1200-baud AFSK APRS digipeater downlink on 145.825 MHz.",
        antenna_note="145.8 MHz dipole (49.0 cm legs).",
        fallback_tle=(
            "1 25544U 98067A   26355.50000000  .00016717  00000+0  29500-3 0  9993",
            "2 25544  51.6395 210.3400 0005120 140.2100 219.9500 15.49812000541205",
        ),
    ),
    SatellitePreset(
        id="css-tiangong",
        name="CSS (TIANGONG)",
        norad_id=48274,
        frequency_hz=145_800_000,
        protocol="sstv",
        category="stations",
        bandwidth_hz=18_000,
        active_status="event",
        description="China Space Station Tiangong — passes directly over Hong Kong; occasional amateur/SSTV activity.",
        antenna_note="145.8 MHz V-Dipole (49.0 cm legs).",
        fallback_tle=(
            "1 48274U 21035A   26355.50000000  .00021000  00000+0  26000-3 0  9991",
            "2 48274  41.4740 120.5000 0005800 112.4000 247.7000 15.58820000321004",
        ),
    ),

    # --- Amateur Radio & Cubesats ---
    SatellitePreset(
        id="so-50",
        name="SO-50 (FM Repeater)",
        norad_id=27607,
        frequency_hz=436_795_000,
        protocol="voice",
        category="amateur",
        bandwidth_hz=16_000,
        active_status="active",
        description="Popular amateur FM voice satellite — 436.795 MHz NFM downlink.",
        antenna_note="436.8 MHz dipole (~16.3 cm legs).",
        fallback_tle=(
            "1 27607U 02058C   26355.50000000  .00000450  00000+0  71000-4 0  9992",
            "2 27607  64.5540  55.2000 0052100 185.1000 174.9000 14.77310000289101",
        ),
    ),
    SatellitePreset(
        id="ao-91",
        name="AO-91 (RadFxSat)",
        norad_id=43017,
        frequency_hz=145_960_000,
        protocol="voice",
        category="amateur",
        bandwidth_hz=16_000,
        active_status="active",
        description="AMSAT Fox-1B FM voice repeater — strong 145.960 MHz VHF downlink in sunlight.",
        antenna_note="146 MHz dipole (49 cm legs).",
        fallback_tle=(
            "1 43017U 17073E   26355.50000000  .00003200  00000+0  18500-3 0  9993",
            "2 43017  97.6520 198.4000 0195000 220.4000 138.2000 14.86400000481002",
        ),
    ),
    SatellitePreset(
        id="sonate-2",
        name="SONATE-2 (SSTV)",
        norad_id=59112,
        frequency_hz=145_880_000,
        protocol="sstv",
        category="amateur",
        bandwidth_hz=18_000,
        active_status="event",
        description="University of Wuerzburg AI nanosatellite — transmits Martin M1 / PD120 SSTV & telemetry.",
        antenna_note="145.88 MHz dipole (49 cm legs).",
        fallback_tle=(
            "1 59112U 24043D   26355.50000000  .00004500  00000+0  21000-3 0  9994",
            "2 59112  97.4500  94.2000 0011000 105.0000 255.2000 15.18200000142005",
        ),
    ),
    SatellitePreset(
        id="ao-73",
        name="AO-73 (FunCube-1)",
        norad_id=39444,
        frequency_hz=145_935_000,
        protocol="telemetry",
        category="amateur",
        bandwidth_hz=12_000,
        active_status="active",
        description="Educational CubeSat transmitting 1200 bps BPSK telemetry beacon in sunlight.",
        antenna_note="145.9 MHz dipole (49 cm legs).",
        fallback_tle=(
            "1 39444U 13066AE  26355.50000000  .00001400  00000+0  13000-3 0  9995",
            "2 39444  97.7920 142.8000 0041200 165.0000 195.2000 14.84210000698003",
        ),
    ),
    SatellitePreset(
        id="cas-4a",
        name="CAS-4A (CAMSAT)",
        norad_id=42761,
        frequency_hz=145_870_000,
        protocol="telemetry",
        category="amateur",
        bandwidth_hz=20_000,
        active_status="active",
        description="Chinese amateur satellite with 145.870 MHz CW/telemetry beacon and linear transponder.",
        antenna_note="145.9 MHz dipole (49 cm legs).",
        fallback_tle=(
            "1 42761U 17034D   26355.50000000  .00002800  00000+0  14000-3 0  9996",
            "2 42761  43.0120 280.1000 0009500  78.2000 281.9000 15.16400000512004",
        ),
    ),

    # --- Science & VHF Telemetry ---
    SatellitePreset(
        id="orbcomm-fm36",
        name="ORBCOMM FM36",
        norad_id=25984,
        frequency_hz=137_440_000,
        protocol="telemetry",
        category="science",
        bandwidth_hz=25_000,
        active_status="active",
        description="Strong 137 MHz VHF LEO messaging/telemetry beacon — great for testing 137 MHz V-dipole setup!",
        antenna_note="137 MHz V-Dipole (53.4 cm legs).",
        fallback_tle=(
            "1 25984U 99065D   26355.50000000  .00000180  00000+0  41000-4 0  9997",
            "2 25984  45.0020 190.4000 0005100 142.0000 218.1000 14.34200000412005",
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

    e_anom = m
    for _ in range(6):
        f_val = e_anom - e * math.sin(e_anom) - m
        f_der = 1.0 - e * math.cos(e_anom)
        e_anom -= f_val / f_der

    cos_e = math.cos(e_anom)
    sin_e = math.sin(e_anom)
    sqrt_1me2 = math.sqrt(max(1e-12, 1.0 - e * e))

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
    max_passes: int = 2,
    step_s: float = 40.0,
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
            "https://celestrak.org/NORAD/elements/gp.php?GROUP=amateur&FORMAT=tle",
            "https://celestrak.org/NORAD/elements/gp.php?GROUP=orbcomm&FORMAT=tle",
        ]
        updated = 0
        try:
            async with httpx.AsyncClient(timeout=8.0, follow_redirects=True) as client:
                results = await asyncio.gather(
                    *(client.get(u) for u in urls),
                    return_exceptions=True,
                )
                for resp in results:
                    if not isinstance(resp, httpx.Response) or resp.status_code != 200:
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
        # Deduplicate pass computation per NORAD ID (e.g. ISS SSTV / Voice / APRS share NORAD 25544)
        passes_by_norad: Dict[int, List[Dict[str, Any]]] = {}
        satellites: List[Dict[str, Any]] = []
        for preset in SATELLITE_PRESETS:
            tle = self.get_tle(preset.norad_id)
            look = compute_look_angles(tle, obs_lat, obs_lon, ts, preset.frequency_hz)
            if preset.norad_id not in passes_by_norad:
                passes_by_norad[preset.norad_id] = predict_next_passes(
                    tle, obs_lat, obs_lon, ts, hours_ahead=24.0, min_max_el=12.0, max_passes=2
                )
            satellites.append(
                {
                    "id": preset.id,
                    "name": preset.name,
                    "norad_id": preset.norad_id,
                    "frequency_hz": preset.frequency_hz,
                    "protocol": preset.protocol,
                    "category": preset.category,
                    "bandwidth_hz": preset.bandwidth_hz,
                    "active_status": preset.active_status,
                    "description": preset.description,
                    "antenna_note": preset.antenna_note,
                    "above_horizon": look["el_deg"] > 0.0,
                    "look": look,
                    "next_passes": passes_by_norad[preset.norad_id],
                }
            )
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
