"""Marine AIS (161.975 & 162.025 MHz) decoder wrapper around native AIS-catcher."""

from __future__ import annotations

import time
from typing import Any, Dict, List

from ..config import AIS_CATCHER_BIN, DEFAULT_SAMPLE_RATE, VICTORIA_HARBOUR_LAT, VICTORIA_HARBOUR_LON
from .adsb import haversine_nm_bearing

VESSEL_CATEGORY_MAP = [
    (range(20, 30), "WIG / Craft"),
    (range(30, 31), "Fishing"),
    (range(31, 33), "Tug / Towing"),
    (range(33, 38), "Work / Pilot"),
    (range(40, 50), "High-Speed Craft"),
    (range(50, 56), "Pilot / SAR / Tug"),
    (range(60, 70), "Passenger / Ferry"),
    (range(70, 80), "Cargo"),
    (range(80, 90), "Tanker"),
]


def classify_shiptype(shiptype: int | None, shiptype_text: str | None) -> str:
    if shiptype is not None:
        for rng, label in VESSEL_CATEGORY_MAP:
            if shiptype in rng:
                return label
    if shiptype_text:
        lower = shiptype_text.lower()
        if "passenger" in lower or "ferry" in lower:
            return "Passenger / Ferry"
        if "cargo" in lower:
            return "Cargo"
        if "tanker" in lower:
            return "Tanker"
        if "tug" in lower or "pilot" in lower:
            return "Tug / Pilot"
        if "high speed" in lower:
            return "High-Speed Craft"
    return "Vessel"


def build_ais_cmd(gain_db: float, bias_t: bool = False) -> List[str]:
    """Build native AIS-catcher command tuning both 161.975 & 162.025 MHz in one 2.4 MSPS slice."""
    gain_val = max(0.0, min(49.6, float(gain_db)))
    return [
        str(AIS_CATCHER_BIN),
        "-d:0",
        "-s",
        str(DEFAULT_SAMPLE_RATE),
        "-gr",
        "TUNER",
        f"{gain_val:.1f}",
        "RTLAGC",
        "off",
        "BIASTEE",
        "on" if bias_t else "off",
        "-M",
        "D",
        "-o",
        "5",
    ]


class AisTracker:
    """Aggregates AIS-catcher JSON messages by MMSI into live Victoria Harbour vessel tracks."""

    def __init__(self, max_trail_points: int = 80, vessel_ttl_sec: float = 1800.0) -> None:
        self.max_trail_points = max_trail_points
        self.vessel_ttl_sec = vessel_ttl_sec
        self.vessels: Dict[str, Dict[str, Any]] = {}
        self.trails: Dict[str, List[List[float]]] = {}
        self.total_messages = 0
        self.ch_counts: Dict[str, int] = {"A": 0, "B": 0}

    def reset(self) -> None:
        self.vessels.clear()
        self.trails.clear()
        self.total_messages = 0
        self.ch_counts = {"A": 0, "B": 0}

    def ingest_message(self, msg: Dict[str, Any]) -> None:
        mmsi_raw = msg.get("mmsi")
        if mmsi_raw is None:
            return
        mmsi = str(mmsi_raw).strip()
        if not mmsi:
            return

        now = time.time()
        self.total_messages += 1

        ch = str(msg.get("channel") or "").strip().upper()
        if ch in self.ch_counts:
            self.ch_counts[ch] += 1

        rec = self.vessels.setdefault(
            mmsi,
            {
                "mmsi": mmsi,
                "name": None,
                "callsign": None,
                "shiptype": None,
                "shiptype_text": None,
                "category": "Vessel",
                "destination": None,
                "status_text": None,
                "lat": None,
                "lon": None,
                "sog_kt": None,
                "cog_deg": None,
                "heading_deg": None,
                "channel": None,
                "signal_db": None,
                "dist_nm": None,
                "bearing_deg": None,
                "messages": 0,
                "last_seen": now,
            },
        )
        rec["messages"] += 1
        rec["last_seen"] = now
        if ch:
            rec["channel"] = "87B (A)" if ch == "A" else ("88B (B)" if ch == "B" else ch)

        if isinstance(msg.get("signalpower"), (int, float)):
            rec["signal_db"] = round(float(msg["signalpower"]), 1)

        shipname = msg.get("shipname")
        if isinstance(shipname, str) and shipname.strip():
            rec["name"] = shipname.strip().rstrip("@")

        callsign = msg.get("callsign")
        if isinstance(callsign, str) and callsign.strip():
            rec["callsign"] = callsign.strip().rstrip("@")

        dest = msg.get("destination")
        if isinstance(dest, str) and dest.strip():
            rec["destination"] = dest.strip().rstrip("@")

        if isinstance(msg.get("shiptype"), int):
            rec["shiptype"] = int(msg["shiptype"])
        if isinstance(msg.get("shiptype_text"), str) and msg["shiptype_text"].strip():
            rec["shiptype_text"] = msg["shiptype_text"].strip()
        rec["category"] = classify_shiptype(rec["shiptype"], rec["shiptype_text"])

        if isinstance(msg.get("status_text"), str) and msg["status_text"].strip():
            rec["status_text"] = msg["status_text"].strip()

        lat = msg.get("lat")
        lon = msg.get("lon")
        if isinstance(lat, (int, float)) and isinstance(lon, (int, float)) and -90 <= lat <= 90 and -180 <= lon <= 180:
            # Filter out AIS undefined sentinel 91.0 / 181.0
            if abs(lat) <= 89.9 and abs(lon) <= 179.9:
                rec["lat"] = round(float(lat), 5)
                rec["lon"] = round(float(lon), 5)
                dist_nm, bearing = haversine_nm_bearing(VICTORIA_HARBOUR_LAT, VICTORIA_HARBOUR_LON, rec["lat"], rec["lon"])
                rec["dist_nm"] = dist_nm
                rec["bearing_deg"] = bearing
                pts = self.trails.setdefault(mmsi, [])
                if not pts or abs(pts[-1][0] - rec["lat"]) > 0.00015 or abs(pts[-1][1] - rec["lon"]) > 0.00015:
                    pts.append([rec["lat"], rec["lon"]])
                    if len(pts) > self.max_trail_points:
                        del pts[: len(pts) - self.max_trail_points]

        if isinstance(msg.get("speed"), (int, float)) and float(msg["speed"]) < 102.0:
            rec["sog_kt"] = round(float(msg["speed"]), 1)
        if isinstance(msg.get("course"), (int, float)) and float(msg["course"]) < 360.0:
            rec["cog_deg"] = round(float(msg["course"]), 1)
        if isinstance(msg.get("heading"), (int, float)) and float(msg["heading"]) < 360.0:
            rec["heading_deg"] = round(float(msg["heading"]), 0)

    def snapshot(self) -> Dict[str, Any]:
        now = time.time()
        expired = [m for m, rec in self.vessels.items() if (now - rec["last_seen"]) > self.vessel_ttl_sec]
        for m in expired:
            self.vessels.pop(m, None)
            self.trails.pop(m, None)

        out: List[Dict[str, Any]] = []
        for mmsi, rec in self.vessels.items():
            item = dict(rec)
            item["display_name"] = rec["name"] or f"MMSI {mmsi}"
            item["age_sec"] = round(max(0.0, now - rec["last_seen"]), 0)
            item["trail"] = self.trails.get(mmsi, [])
            out.append(item)

        out.sort(key=lambda v: (v["lat"] is None, v["dist_nm"] if v["dist_nm"] is not None else 9999.0))
        with_pos = sum(1 for v in out if v["lat"] is not None)
        return {
            "timestamp": now,
            "sample_rate": DEFAULT_SAMPLE_RATE,
            "total_vessels": len(out),
            "positioned_vessels": with_pos,
            "total_messages": self.total_messages,
            "channels": dict(self.ch_counts),
            "vessels": out,
        }
