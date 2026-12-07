"""ADS-B (1090 MHz) decoder wrapper around native readsb and aircraft.json parser."""

from __future__ import annotations

import math
import time
from pathlib import Path
from typing import Any, Dict, List, Tuple

from ..config import DEFAULT_SAMPLE_RATE, HK_CENTER_LAT, HK_CENTER_LON, READSB_BIN

EARTH_RADIUS_NM = 3440.065


def haversine_nm_bearing(lat1: float, lon1: float, lat2: float, lon2: float) -> Tuple[float, float]:
    """Return great-circle distance in nautical miles and initial bearing in degrees."""
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2.0) ** 2
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
    dist_nm = EARTH_RADIUS_NM * c

    y = math.sin(dlambda) * math.cos(phi2)
    x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(dlambda)
    bearing = (math.degrees(math.atan2(y, x)) + 360.0) % 360.0
    return round(dist_nm, 1), round(bearing, 0)


def build_readsb_cmd(json_dir: Path, gain_db: float, bias_t: bool = False) -> List[str]:
    """Build native readsb command for 1090 MHz RTL-SDR Blog V4L (2.4 MSPS, no direct sampling)."""
    cmd = [
        str(READSB_BIN),
        "--device-type",
        "rtlsdr",
        "--gain",
        f"{gain_db:.1f}",
        "--lat",
        f"{HK_CENTER_LAT:.4f}",
        "--lon",
        f"{HK_CENTER_LON:.4f}",
        "--max-range",
        "300",
        "--fix",
        "--write-json",
        str(json_dir),
        "--write-json-every",
        "1",
        "--quiet",
    ]
    if bias_t:
        cmd.append("--enable-biastee")
    return cmd


class AdsbTracker:
    """Normalizes readsb aircraft.json snapshots and maintains recent flight trails."""

    def __init__(self, max_trail_points: int = 120, trail_ttl_sec: float = 90.0) -> None:
        self.max_trail_points = max_trail_points
        self.trail_ttl_sec = trail_ttl_sec
        self.trails: Dict[str, List[List[float]]] = {}
        self.last_seen_wall: Dict[str, float] = {}
        self.prev_messages: int | None = None
        self.prev_now: float | None = None

    def reset(self) -> None:
        self.trails.clear()
        self.last_seen_wall.clear()
        self.prev_messages = None
        self.prev_now = None

    def process_snapshot(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        now_ts = float(payload.get("now") or time.time())
        wall_now = time.time()
        total_messages = int(payload.get("messages") or 0)

        msg_rate = 0.0
        if self.prev_messages is not None and self.prev_now is not None and now_ts > self.prev_now:
            dt = now_ts - self.prev_now
            dm = max(0, total_messages - self.prev_messages)
            msg_rate = round(dm / dt, 1)
        self.prev_messages = total_messages
        self.prev_now = now_ts

        aircraft_list: List[Dict[str, Any]] = []
        active_hexes = set()

        for raw in payload.get("aircraft", []):
            hex_id = str(raw.get("hex") or "").strip().upper()
            if not hex_id:
                continue
            seen = float(raw.get("seen") or 0.0)
            if seen > 60.0:
                continue
            active_hexes.add(hex_id)
            self.last_seen_wall[hex_id] = wall_now

            lat = raw.get("lat")
            lon = raw.get("lon")
            dist_nm = None
            bearing = None
            if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
                dist_nm, bearing = haversine_nm_bearing(HK_CENTER_LAT, HK_CENTER_LON, float(lat), float(lon))
                pts = self.trails.setdefault(hex_id, [])
                if not pts or abs(pts[-1][0] - lat) > 0.0003 or abs(pts[-1][1] - lon) > 0.0003:
                    pts.append([round(float(lat), 5), round(float(lon), 5)])
                    if len(pts) > self.max_trail_points:
                        del pts[: len(pts) - self.max_trail_points]

            alt_baro = raw.get("alt_baro")
            if alt_baro == "ground":
                alt_ft = 0
                on_ground = True
            elif isinstance(alt_baro, (int, float)):
                alt_ft = int(alt_baro)
                on_ground = False
            else:
                alt_geom = raw.get("alt_geom")
                alt_ft = int(alt_geom) if isinstance(alt_geom, (int, float)) else None
                on_ground = False

            flight = str(raw.get("flight") or "").strip()
            aircraft_list.append(
                {
                    "hex": hex_id,
                    "callsign": flight or hex_id,
                    "lat": round(float(lat), 5) if isinstance(lat, (int, float)) else None,
                    "lon": round(float(lon), 5) if isinstance(lon, (int, float)) else None,
                    "alt_ft": alt_ft,
                    "on_ground": on_ground,
                    "gs_kt": round(float(raw["gs"]), 0) if isinstance(raw.get("gs"), (int, float)) else None,
                    "track_deg": round(float(raw["track"]), 1) if isinstance(raw.get("track"), (int, float)) else 0.0,
                    "baro_rate_fpm": int(raw["baro_rate"]) if isinstance(raw.get("baro_rate"), (int, float)) else None,
                    "squawk": str(raw.get("squawk") or "") or None,
                    "category": str(raw.get("category") or "") or None,
                    "rssi": round(float(raw["rssi"]), 1) if isinstance(raw.get("rssi"), (int, float)) else None,
                    "seen_sec": round(seen, 1),
                    "dist_nm": dist_nm,
                    "bearing_deg": bearing,
                    "messages": int(raw.get("messages") or 0),
                    "trail": self.trails.get(hex_id, []),
                }
            )

        # Prune stale trails
        expired = [hx for hx, ts in self.last_seen_wall.items() if (wall_now - ts) > self.trail_ttl_sec and hx not in active_hexes]
        for hx in expired:
            self.last_seen_wall.pop(hx, None)
            self.trails.pop(hx, None)

        aircraft_list.sort(key=lambda a: (a["lat"] is None, a["dist_nm"] if a["dist_nm"] is not None else 9999.0))
        with_pos = sum(1 for a in aircraft_list if a["lat"] is not None)

        return {
            "timestamp": wall_now,
            "sample_rate": DEFAULT_SAMPLE_RATE,
            "total_aircraft": len(aircraft_list),
            "positioned_aircraft": with_pos,
            "total_messages": total_messages,
            "msg_rate": msg_rate,
            "aircraft": aircraft_list,
        }
