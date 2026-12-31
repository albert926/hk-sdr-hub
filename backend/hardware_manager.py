"""Single-owner hardware manager for the RTL-SDR Blog V4L dongle (macOS & Linux)."""

from __future__ import annotations

import asyncio
import re
import subprocess
from pathlib import Path
from typing import Any, Callable, Coroutine, Dict, Optional, Set

from fastapi import HTTPException

from backend.config import (
    DEFAULT_SAMPLE_RATE,
    HK_CENTER_LAT,
    HK_CENTER_LON,
    IS_MACOS,
    LIBRTLSDR_PATH,
    MAX_STABLE_SAMPLE_RATE,
    SDRPP_PROCESS_PATTERN,
    detect_eco_default,
    get_antenna_coach,
)

StatusListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]


def check_v4l_driver_verified() -> bool:
    if not LIBRTLSDR_PATH.exists():
        return False
    res = subprocess.run(["strings", str(LIBRTLSDR_PATH)], capture_output=True, text=True)
    return "Blog V4L" in res.stdout


def probe_usb_and_sdrpp() -> Dict[str, Any]:
    """Non-invasively inspect USB device presence, USB interface holder, and SDR++ status."""
    if IS_MACOS:
        ioreg = subprocess.run(["ioreg", "-p", "IOUSB", "-w", "0"], capture_output=True, text=True).stdout
        dongle_connected = ("Blog V4L" in ioreg) or ("RTL2838" in ioreg) or ("2838" in ioreg)
        dongle_name = (
            "RTL-SDR Blog V4L (R828S)"
            if "Blog V4L" in ioreg
            else ("RTL2838U SDR" if dongle_connected else "Not detected")
        )
        pgrep = subprocess.run(["pgrep", "-f", SDRPP_PROCESS_PATTERN], capture_output=True, text=True)
        sdrpp_running = pgrep.returncode == 0

        usb_holder: Optional[str] = None
        if dongle_connected:
            detail = subprocess.run(["ioreg", "-r", "-n", "Blog V4L", "-l"], capture_output=True, text=True).stdout
            m = re.search(r"Bulk-In, Interface@0.*?(?=\+-o\s|\Z)", detail, re.DOTALL)
            if m:
                clients = re.findall(r"\+-o\s+([^\s<]+)\s+<class AppleUSBHostInterfaceUserClient", m.group(0))
                if clients:
                    usb_holder = ", ".join(clients)
        return {
            "dongle_connected": dongle_connected,
            "dongle_name": dongle_name,
            "sdrpp_running": sdrpp_running,
            "usb_holder": usb_holder,
        }

    # Linux (e.g. Raspberry Pi Zero 2 W): inspect sysfs USB devices cleanly without claiming USB
    dongle_connected = False
    dongle_name = "Not detected"
    usb_dir = Path("/sys/bus/usb/devices")
    if usb_dir.exists():
        for dev in usb_dir.iterdir():
            vid_file = dev / "idVendor"
            pid_file = dev / "idProduct"
            if vid_file.exists() and pid_file.exists():
                try:
                    vid = vid_file.read_text().strip().lower()
                    pid = pid_file.read_text().strip().lower()
                    if vid == "0bda" and pid in ("2838", "2832"):
                        dongle_connected = True
                        prod_file = dev / "product"
                        dongle_name = prod_file.read_text().strip() if prod_file.exists() else "RTL-SDR Blog V4L"
                        break
                except Exception:
                    pass

    return {
        "dongle_connected": dongle_connected,
        "dongle_name": dongle_name,
        "sdrpp_running": False,
        "usb_holder": None,
    }


class HardwareManager:
    """Enforces single-dongle ownership across ADS-B, Marine AIS, Radio, GPS, and SDR++."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._listeners: Set[StatusListener] = set()
        self._driver_v4l_verified = check_v4l_driver_verified()

        self.mode: str = "idle"
        self.gain_db: float = 28.0
        self.sample_rate_hz: int = DEFAULT_SAMPLE_RATE
        self.bias_t: bool = False  # Strictly OFF by default
        self.direct_sampling: bool = False  # NEVER enabled on V4L
        self.eco_mode: bool = detect_eco_default()

        self.active_freq_hz: Optional[int] = 94800000
        self.radio_mode: str = "WFM"
        self.bandwidth_hz: int = 200000
        self.squelch_db: float = -75.0
        self.active_preset_id: Optional[str] = "rthk2-gough"
        self.active_preset_name: Optional[str] = "RTHK Radio 2 (Mt Gough)"
        self.chat_freq_hz: int = 433_920_000
        self.satellite_freq_hz: int = 137_900_000
        self.scanner_freq_hz: int = 127_500_000

        self.user_lat: float = HK_CENTER_LAT
        self.user_lon: float = HK_CENTER_LON
        self.location_source: str = "default_hk"

        self.dongle_connected: bool = False
        self.dongle_name: str = "Checking..."
        self.sdrpp_running: bool = False
        self.usb_holder: Optional[str] = None
        self.usb_conflict: Optional[str] = None
        self.last_error: Optional[str] = None
        self.released_for_sdrpp: bool = False

        self._stop_callbacks: Dict[str, Callable[[], Coroutine[Any, Any, None]]] = {}

    def register_stop_callback(self, mode_name: str, cb: Callable[[], Coroutine[Any, Any, None]]) -> None:
        self._stop_callbacks[mode_name] = cb

    def subscribe(self, listener: StatusListener) -> None:
        self._listeners.add(listener)

    def unsubscribe(self, listener: StatusListener) -> None:
        self._listeners.discard(listener)

    async def notify(self) -> None:
        snap = self.snapshot()
        dead = []
        for listener in list(self._listeners):
            try:
                await listener(snap)
            except Exception:
                dead.append(listener)
        for d in dead:
            self._listeners.discard(d)

    def refresh_probe(self) -> Dict[str, Any]:
        info = probe_usb_and_sdrpp()
        self.dongle_connected = info["dongle_connected"]
        self.dongle_name = info["dongle_name"]
        self.sdrpp_running = info["sdrpp_running"]
        self.usb_holder = info["usb_holder"]
        if not self.dongle_connected and self.mode == "idle":
            self.usb_conflict = "device_missing"
        elif self.dongle_connected and self.usb_conflict == "device_missing":
            self.usb_conflict = None
        return info

    def snapshot(self) -> Dict[str, Any]:
        coach_freq = self.active_freq_hz
        if self.mode == "adsb":
            coach_freq = 1090000000
        elif self.mode == "ais":
            coach_freq = 162000000
        elif self.mode == "gps":
            coach_freq = 1575420000
        elif self.mode == "chat":
            coach_freq = self.chat_freq_hz
        elif self.mode == "satellite":
            coach_freq = self.satellite_freq_hz
        elif self.mode == "scanner":
            coach_freq = self.scanner_freq_hz

        return {
            "mode": self.mode,
            "gain_db": round(self.gain_db, 1),
            "sample_rate_hz": min(self.sample_rate_hz, MAX_STABLE_SAMPLE_RATE),
            "bias_t": bool(self.bias_t),
            "direct_sampling": False,
            "eco_mode": bool(self.eco_mode),
            "active_freq_hz": self.active_freq_hz,
            "radio_mode": self.radio_mode,
            "bandwidth_hz": self.bandwidth_hz,
            "squelch_db": self.squelch_db,
            "active_preset_id": self.active_preset_id,
            "active_preset_name": self.active_preset_name,
            "chat_freq_hz": self.chat_freq_hz,
            "satellite_freq_hz": self.satellite_freq_hz,
            "user_lat": round(self.user_lat, 5),
            "user_lon": round(self.user_lon, 5),
            "location_source": self.location_source,
            "dongle_connected": self.dongle_connected,
            "dongle_name": self.dongle_name,
            "sdrpp_running": self.sdrpp_running,
            "usb_holder": self.usb_holder,
            "usb_conflict": self.usb_conflict,
            "last_error": self.last_error,
            "released_for_sdrpp": self.released_for_sdrpp,
            "driver_v4l_verified": self._driver_v4l_verified,
            "platform": "macos" if IS_MACOS else "linux",
            "connected_clients": len(self._listeners),
            "antenna_coach": get_antenna_coach(self.mode, coach_freq),
        }

    def report_decoder_error(self, message: str) -> None:
        self.refresh_probe()
        lower = message.lower()
        if any(
            k in lower
            for k in (
                "usb_claim_interface",
                "detaching kernel driver failed",
                "failed to open",
                "libusb_error_access",
                "libusb_error_busy",
                "no supported devices",
            )
        ):
            if not self.dongle_connected:
                self.usb_conflict = "device_missing"
                self.last_error = "RTL-SDR Blog V4L dongle not detected on USB."
            elif self.sdrpp_running:
                self.usb_conflict = "sdrpp_busy"
                self.last_error = "SDR++.app is currently holding the V4L dongle. Stop playback or quit SDR++ and retry."
            elif self.usb_holder:
                self.usb_conflict = "usb_busy"
                self.last_error = f"USB interface is claimed by {self.usb_holder}. Close that process or re-plug the V4L and retry."
            else:
                self.usb_conflict = "usb_busy"
                self.last_error = message.strip()
        else:
            self.usb_conflict = "decoder_error"
            self.last_error = message.strip()

    async def stop_all_decoders(self) -> None:
        for cb in self._stop_callbacks.values():
            try:
                await cb()
            except Exception:
                pass
        await asyncio.sleep(0.25)

    async def release_for_sdrpp(self) -> Dict[str, Any]:
        async with self._lock:
            await self.stop_all_decoders()
            self.mode = "idle"
            self.released_for_sdrpp = True
            self.usb_conflict = None
            self.last_error = None
            self.refresh_probe()
        await self.notify()
        return self.snapshot()

    async def resume_from_pause(self) -> Dict[str, Any]:
        async with self._lock:
            self.released_for_sdrpp = False
            self.usb_conflict = None
            self.last_error = None
            self.refresh_probe()
        await self.notify()
        return self.snapshot()

    async def prepare_mode_transition(
        self,
        target_mode: str,
        gain_db: Optional[float] = None,
        bias_t: Optional[bool] = None,
    ) -> None:
        """Stop active decoder, confirm USB readiness, and validate hardware limits."""
        if self.released_for_sdrpp:
            raise HTTPException(
                status_code=409,
                detail="SDR is paused — press Resume to start receiving.",
            )
        await self.stop_all_decoders()
        self.refresh_probe()
        self.released_for_sdrpp = False
        self.usb_conflict = None
        self.last_error = None
        self.sample_rate_hz = DEFAULT_SAMPLE_RATE

        if gain_db is not None:
            self.gain_db = max(0.0, min(49.6, float(gain_db)))
        if bias_t is not None:
            self.bias_t = bool(bias_t)

        if not self.dongle_connected:
            self.mode = "idle"
            self.usb_conflict = "device_missing"
            self.last_error = "No RTL-SDR Blog V4L detected on USB."
            raise RuntimeError(self.last_error)

    def lock(self) -> asyncio.Lock:
        return self._lock
