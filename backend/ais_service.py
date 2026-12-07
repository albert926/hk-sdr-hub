"""Mode 2: Live HK Marine AIS (161.975 & 162.025 MHz) backed by AIS-catcher."""

from __future__ import annotations

import asyncio
import json
import math
import time
from typing import Any, Callable, Coroutine, Dict, List, Optional, Set

from backend.config import (
    AIS_CATCHER_BIN,
    DEFAULT_SAMPLE_RATE,
    VICTORIA_HARBOUR_LAT,
    VICTORIA_HARBOUR_LON,
    get_subprocess_env,
)

AisListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]


def haversine_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r_nm = 3440.065
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r_nm * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1 - a)))


def classify_vessel(shiptype: Optional[int], shiptype_text: Optional[str]) -> str:
    if shiptype is None:
        return "other"
    if shiptype == 30:
        return "fishing"
    if 31 <= shiptype <= 34 or shiptype == 50 or shiptype == 52:
        return "tug_pilot"
    if 36 <= shiptype <= 37:
        return "pleasure"
    if 40 <= shiptype <= 49:
        return "hsc"
    if 60 <= shiptype <= 69:
        return "passenger"
    if 70 <= shiptype <= 79:
        return "cargo"
    if 80 <= shiptype <= 89:
        return "tanker"
    if shiptype_text:
        t = shiptype_text.lower()
        if "passenger" in t or "ferry" in t:
            return "passenger"
        if "cargo" in t:
            return "cargo"
        if "tanker" in t:
            return "tanker"
        if "tug" in t or "pilot" in t:
            return "tug_pilot"
    return "other"


class AisService:
    """Manages AIS-catcher subprocess decoding Ch 87B & 88B simultaneously."""

    def __init__(self, on_error: Callable[[str], None]) -> None:
        self._on_error = on_error
        self._proc: Optional[asyncio.subprocess.Process] = None
        self._stdout_task: Optional[asyncio.Task[None]] = None
        self._stderr_task: Optional[asyncio.Task[None]] = None
        self._flush_task: Optional[asyncio.Task[None]] = None
        self._listeners: Set[AisListener] = set()

        self._ref_lat = VICTORIA_HARBOUR_LAT
        self._ref_lon = VICTORIA_HARBOUR_LON
        self._vessels: Dict[str, Dict[str, Any]] = {}
        self._trails: Dict[str, List[List[float]]] = {}
        self._msg_count: int = 0
        self._running: bool = False
        self._dirty: bool = False

    def subscribe(self, listener: AisListener) -> None:
        self._listeners.add(listener)

    def unsubscribe(self, listener: AisListener) -> None:
        self._listeners.discard(listener)

    def snapshot(self) -> Dict[str, Any]:
        now = time.time()
        # Prune vessels unseen for 30 minutes
        stale = [m for m, v in self._vessels.items() if now - v["last_seen_ts"] > 1800.0]
        for m in stale:
            self._vessels.pop(m, None)
            self._trails.pop(m, None)

        vessels_list = []
        with_pos = 0
        for mmsi, v in self._vessels.items():
            item = dict(v)
            item["age_s"] = round(max(0.0, now - item["last_seen_ts"]), 1)
            item["trail"] = self._trails.get(mmsi, [])
            if item.get("lat") is not None and item.get("lon") is not None:
                with_pos += 1
            vessels_list.append(item)

        vessels_list.sort(key=lambda x: (x.get("lat") is None, x.get("dist_nm") if x.get("dist_nm") is not None else 9999.0))
        return {
            "running": self._running,
            "now": now,
            "messages": self._msg_count,
            "vessel_count": len(vessels_list),
            "with_pos_count": with_pos,
            "channels": ["161.975 MHz (87B/A)", "162.025 MHz (88B/B)"],
            "vessels": vessels_list,
        }

    async def _broadcast(self) -> None:
        snap = self.snapshot()
        dead = []
        for listener in list(self._listeners):
            try:
                await listener(snap)
            except Exception:
                dead.append(listener)
        for d in dead:
            self._listeners.discard(d)

    def set_reference_location(self, lat: float, lon: float) -> None:
        self._ref_lat = lat
        self._ref_lon = lon

    async def start(self, gain_db: float, bias_t: bool = False) -> None:
        await self.stop()
        if not AIS_CATCHER_BIN.exists():
            raise RuntimeError(f"AIS-catcher binary missing at {AIS_CATCHER_BIN}")

        biastee_str = "on" if bias_t else "off"
        # AIS-catcher captures 161.975 & 162.025 MHz simultaneously in one 2.4 MHz slice
        cmd = [
            str(AIS_CATCHER_BIN),
            "-d:0",
            "-s",
            str(DEFAULT_SAMPLE_RATE),
            "-gr",
            "TUNER",
            f"{gain_db:.1f}",
            "RTLAGC",
            "off",
            "BIASTEE",
            biastee_str,
            "-M",
            "TD",
            "-o",
            "5",
        ]

        self._proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=get_subprocess_env(),
        )
        self._running = True
        self._stdout_task = asyncio.create_task(self._read_stdout())
        self._stderr_task = asyncio.create_task(self._read_stderr())
        self._flush_task = asyncio.create_task(self._flush_loop())

    async def _read_stdout(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None
        while True:
            line = await self._proc.stdout.readline()
            if not line:
                break
            text = line.decode("utf-8", errors="replace").strip()
            if not text.startswith("{"):
                continue
            try:
                msg = json.loads(text)
                self._ingest_ais_json(msg)
                self._dirty = True
            except Exception:
                continue

    def ingest_ais_json(self, msg: Dict[str, Any]) -> None:
        """Public wrapper for testing and JSON ingestion."""
        self._ingest_ais_json(msg)

    def _ingest_ais_json(self, msg: Dict[str, Any]) -> None:
        mmsi_raw = msg.get("mmsi")
        if mmsi_raw is None:
            return
        mmsi = str(mmsi_raw).zfill(9)
        now = time.time()
        self._msg_count += 1

        existing = self._vessels.get(
            mmsi,
            {
                "mmsi": mmsi,
                "imo": None,
                "shipname": None,
                "callsign": None,
                "shiptype": None,
                "shiptype_text": None,
                "vessel_class": "other",
                "destination": None,
                "status_text": None,
                "eta": None,
                "draught_m": None,
                "length_m": None,
                "beam_m": None,
                "lat": None,
                "lon": None,
                "sog_kt": None,
                "cog_deg": None,
                "heading_deg": None,
                "channel": None,
                "signal_db": None,
                "dist_nm": None,
                "msg_count": 0,
                "last_seen_ts": now,
            },
        )

        existing["msg_count"] += 1
        existing["last_seen_ts"] = now

        for src, dst in (
            ("shipname", "shipname"),
            ("callsign", "callsign"),
            ("shiptype_text", "shiptype_text"),
            ("destination", "destination"),
            ("status_text", "status_text"),
            ("channel", "channel"),
            ("eta", "eta"),
        ):
            val = msg.get(src)
            if isinstance(val, str) and val.strip():
                existing[dst] = val.strip()

        if isinstance(msg.get("imo"), int) and msg["imo"] > 0:
            existing["imo"] = msg["imo"]
        if isinstance(msg.get("draught"), (int, float)) and float(msg["draught"]) > 0:
            existing["draught_m"] = round(float(msg["draught"]), 1)

        bow = msg.get("to_bow")
        stern = msg.get("to_stern")
        if isinstance(bow, int) and isinstance(stern, int) and (bow + stern) > 0:
            existing["length_m"] = bow + stern
        port = msg.get("to_port")
        starboard = msg.get("to_starboard")
        if isinstance(port, int) and isinstance(starboard, int) and (port + starboard) > 0:
            existing["beam_m"] = port + starboard

        if isinstance(msg.get("shiptype"), int):
            existing["shiptype"] = msg["shiptype"]

        existing["vessel_class"] = classify_vessel(existing["shiptype"], existing["shiptype_text"])

        if isinstance(msg.get("speed"), (int, float)):
            spd = float(msg["speed"])
            if 0.0 <= spd < 102.2:
                existing["sog_kt"] = round(spd, 1)
        if isinstance(msg.get("course"), (int, float)):
            cog = float(msg["course"])
            if 0.0 <= cog < 360.0:
                existing["cog_deg"] = round(cog, 1)
        if isinstance(msg.get("heading"), int):
            hdg = msg["heading"]
            if 0 <= hdg < 360:
                existing["heading_deg"] = hdg
        if isinstance(msg.get("signalpower"), (int, float)):
            existing["signal_db"] = round(float(msg["signalpower"]), 1)

        lat = msg.get("lat")
        lon = msg.get("lon")
        if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
            if -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0 and not (lat == 0.0 and lon == 0.0):
                existing["lat"] = round(float(lat), 5)
                existing["lon"] = round(float(lon), 5)
                existing["dist_nm"] = round(
                    haversine_nm(self._ref_lat, self._ref_lon, float(lat), float(lon)),
                    1,
                )
                trail = self._trails.get(mmsi, [])
                if not trail or abs(trail[-1][0] - lat) > 0.0002 or abs(trail[-1][1] - lon) > 0.0002:
                    trail.append([round(float(lat), 5), round(float(lon), 5)])
                    if len(trail) > 60:
                        trail = trail[-60:]
                    self._trails[mmsi] = trail

        self._vessels[mmsi] = existing

    async def _read_stderr(self) -> None:
        assert self._proc is not None
        stderr_lines: List[str] = []
        if self._proc.stderr is not None:
            while True:
                line = await self._proc.stderr.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if text:
                    stderr_lines.append(text)
                    if any(
                        k in text.lower()
                        for k in (
                            "usb_claim_interface",
                            "detaching kernel driver failed",
                            "failed to open",
                            "no rtlsdr",
                            "cannot open device",
                            "libusb_error",
                        )
                    ):
                        self._on_error("\n".join(stderr_lines[-5:]))

        rc = await self._proc.wait()
        if rc != 0 and self._running:
            self._running = False
            msg = "\n".join(stderr_lines[-5:]) or f"AIS-catcher exited with code {rc}"
            self._on_error(msg)

    async def _flush_loop(self) -> None:
        while self._running:
            await asyncio.sleep(0.8)
            if self._dirty or self._listeners:
                self._dirty = False
                await self._broadcast()

    async def stop(self) -> None:
        self._running = False
        for task in (self._flush_task, self._stdout_task, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        self._flush_task = None
        self._stdout_task = None
        self._stderr_task = None

        if self._proc is not None:
            if self._proc.returncode is None:
                self._proc.terminate()
                try:
                    await asyncio.wait_for(self._proc.wait(), timeout=2.5)
                except asyncio.TimeoutError:
                    self._proc.kill()
                    await self._proc.wait()
            self._proc = None
