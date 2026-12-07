"""Mode 1: Live HK ADS-B 1090 MHz service backed by V4L-linked readsb."""

from __future__ import annotations

import asyncio
import json
import math
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Coroutine, Dict, List, Optional, Set

from backend.config import HK_CENTER_LAT, HK_CENTER_LON, READSB_BIN, get_subprocess_env

AdsbListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]


def haversine_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r_nm = 3440.065
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r_nm * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1 - a)))


def initial_bearing(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


class AdsbService:
    """Manages readsb subprocess and distributes live HK aircraft + trails."""

    def __init__(self, on_error: Callable[[str], None]) -> None:
        self._on_error = on_error
        self._proc: Optional[asyncio.subprocess.Process] = None
        self._json_dir: Optional[Path] = None
        self._poll_task: Optional[asyncio.Task[None]] = None
        self._stderr_task: Optional[asyncio.Task[None]] = None
        self._listeners: Set[AdsbListener] = set()

        self._ref_lat = HK_CENTER_LAT
        self._ref_lon = HK_CENTER_LON
        self._trails: Dict[str, List[List[float]]] = {}
        self._last_seen: Dict[str, float] = {}
        self._latest_snapshot: Dict[str, Any] = {
            "running": False,
            "now": time.time(),
            "messages": 0,
            "msg_rate": 0.0,
            "aircraft_count": 0,
            "with_pos_count": 0,
            "aircraft": [],
        }
        self._prev_messages = 0
        self._prev_time = time.time()

    def subscribe(self, listener: AdsbListener) -> None:
        self._listeners.add(listener)

    def unsubscribe(self, listener: AdsbListener) -> None:
        self._listeners.discard(listener)

    def snapshot(self) -> Dict[str, Any]:
        return self._latest_snapshot

    async def _broadcast(self) -> None:
        dead = []
        for listener in list(self._listeners):
            try:
                await listener(self._latest_snapshot)
            except Exception:
                dead.append(listener)
        for d in dead:
            self._listeners.discard(d)

    def set_reference_location(self, lat: float, lon: float) -> None:
        self._ref_lat = lat
        self._ref_lon = lon

    async def start(self, gain_db: float, bias_t: bool = False) -> None:
        await self.stop()
        if not READSB_BIN.exists():
            raise RuntimeError(f"readsb binary missing at {READSB_BIN}")

        self._json_dir = Path(tempfile.mkdtemp(prefix="hk-sdr-adsb-"))
        self._prev_messages = 0
        self._prev_time = time.time()

        cmd = [
            str(READSB_BIN),
            "--device-type",
            "rtlsdr",
            "--gain",
            f"{gain_db:.1f}",
            "--lat",
            f"{HK_CENTER_LAT}",
            "--lon",
            f"{HK_CENTER_LON}",
            "--write-json",
            str(self._json_dir),
            "--write-json-every",
            "1",
            "--quiet",
        ]
        # Bias-T strictly OFF by default; only pass if explicitly armed
        if bias_t:
            cmd.append("--enable-biastee")

        self._proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=get_subprocess_env(),
        )
        self._latest_snapshot["running"] = True
        self._stderr_task = asyncio.create_task(self._watch_stderr())
        self._poll_task = asyncio.create_task(self._poll_loop())

    async def _watch_stderr(self) -> None:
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
                            "no supported",
                            "libusb_error",
                        )
                    ):
                        self._on_error("\n".join(stderr_lines[-5:]))

        rc = await self._proc.wait()
        if rc != 0 and self._latest_snapshot.get("running"):
            msg = "\n".join(stderr_lines[-5:]) or f"readsb exited with code {rc}"
            self._latest_snapshot["running"] = False
            self._on_error(msg)

    async def _poll_loop(self) -> None:
        while self._proc is not None and self._proc.returncode is None:
            if self._json_dir is not None:
                ac_file = self._json_dir / "aircraft.json"
                if ac_file.exists():
                    try:
                        data = json.loads(ac_file.read_text(encoding="utf-8"))
                        self._process_aircraft_json(data)
                        await self._broadcast()
                    except Exception:
                        pass
            await asyncio.sleep(0.5)

    def _process_aircraft_json(self, data: Dict[str, Any]) -> None:
        now = float(data.get("now") or time.time())
        messages = int(data.get("messages") or 0)
        dt = max(0.1, now - self._prev_time)
        msg_rate = max(0.0, (messages - self._prev_messages) / dt) if messages >= self._prev_messages else 0.0
        self._prev_messages = messages
        self._prev_time = now

        enriched: List[Dict[str, Any]] = []
        with_pos = 0
        for ac in data.get("aircraft", []):
            hex_code = str(ac.get("hex", "")).upper()
            if not hex_code:
                continue
            lat = ac.get("lat")
            lon = ac.get("lon")
            alt = ac.get("alt_baro")
            if alt is None:
                alt = ac.get("alt_geom")
            callsign = str(ac.get("flight") or "").strip() or None
            gs = ac.get("gs")
            track = ac.get("track")
            vrate = ac.get("baro_rate") if ac.get("baro_rate") is not None else ac.get("geom_rate")
            squawk = ac.get("squawk")
            rssi = ac.get("rssi")
            seen = ac.get("seen", 0.0)

            dist_nm = None
            bearing = None
            trail: List[List[float]] = self._trails.get(hex_code, [])

            if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
                with_pos += 1
                dist_nm = round(haversine_nm(self._ref_lat, self._ref_lon, float(lat), float(lon)), 1)
                bearing = round(initial_bearing(self._ref_lat, self._ref_lon, float(lat), float(lon)), 0)
                if not trail or (abs(trail[-1][0] - lat) > 0.0005 or abs(trail[-1][1] - lon) > 0.0005):
                    trail.append([round(float(lat), 5), round(float(lon), 5)])
                    if len(trail) > 80:
                        trail = trail[-80:]
                    self._trails[hex_code] = trail

            self._last_seen[hex_code] = now
            enriched.append(
                {
                    "hex": hex_code,
                    "callsign": callsign,
                    "lat": lat,
                    "lon": lon,
                    "alt_ft": alt if isinstance(alt, (int, float)) else None,
                    "alt_label": str(alt) if alt is not None else None,
                    "gs_kt": round(float(gs), 1) if isinstance(gs, (int, float)) else None,
                    "track_deg": round(float(track), 1) if isinstance(track, (int, float)) else None,
                    "vrate_fpm": int(vrate) if isinstance(vrate, (int, float)) else None,
                    "squawk": squawk,
                    "rssi_dbfs": round(float(rssi), 1) if isinstance(rssi, (int, float)) else None,
                    "dist_nm": dist_nm,
                    "bearing_deg": bearing,
                    "seen_s": round(float(seen), 1),
                    "messages": ac.get("messages", 0),
                    "category": ac.get("category"),
                    "trail": trail,
                }
            )

        # Prune trails stale > 90s
        stale = [k for k, t in self._last_seen.items() if now - t > 90.0]
        for k in stale:
            self._last_seen.pop(k, None)
            self._trails.pop(k, None)

        enriched.sort(key=lambda item: (item["lat"] is None, item["dist_nm"] if item["dist_nm"] is not None else 9999.0))
        self._latest_snapshot = {
            "running": True,
            "now": now,
            "messages": messages,
            "msg_rate": round(msg_rate, 1),
            "aircraft_count": len(enriched),
            "with_pos_count": with_pos,
            "aircraft": enriched,
        }

    async def stop(self) -> None:
        self._latest_snapshot["running"] = False
        for task in (self._poll_task, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        self._poll_task = None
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

        if self._json_dir is not None and self._json_dir.exists():
            shutil.rmtree(self._json_dir, ignore_errors=True)
            self._json_dir = None
