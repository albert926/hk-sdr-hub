"""Single-owner hardware manager for the RTL-SDR Blog V4L dongle."""

from __future__ import annotations

import asyncio
import json
import re
import subprocess
from typing import Any, Callable, Coroutine, Dict, Optional, Set

from backend.config import (
    DEFAULT_SAMPLE_RATE,
    LIBRTLSDR_PATH,
    MAX_STABLE_SAMPLE_RATE,
    SDRPP_PROCESS_PATTERN,
    get_antenna_coach,
    load_presets,
)

StatusListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]


def check_v4l_driver_verified() -> bool:
    if not LIBRTLSDR_PATH.exists():
        return False
    res = subprocess.run(["strings", str(LIBRTLSDR_PATH)], capture_output=True, text=True)
    return "Blog V4L" in res.stdout


def probe_usb_and_sdrpp() -> Dict[str, Any]:
    """Non-invasively inspect USB device presence, USB interface holder, and SDR++ status."""
    ioreg = subprocess.run(["ioreg", "-p", "IOUSB", "-w", "0"], capture_output=True, text=True).stdout
    dongle_connected = ("Blog V4L" in ioreg) or ("RTL2838" in ioreg) or ("2838" in ioreg)
    dongle_name = "RTL-SDR Blog V4L (R828S)" if "Blog V4L" in ioreg else ("RTL2838U SDR" if dongle_connected else "Not detected")

    # Check if SDR++.app is running
    pgrep = subprocess.run(["pgrep", "-f", SDRPP_PROCESS_PATTERN], capture_output=True, text=True)
    sdrpp_running = pgrep.returncode == 0

    # Check which user-space process currently holds Bulk-In Interface@0 if any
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


class HardwareManager:
    """Enforces single-dongle ownership across ADS-B, Marine AIS, Radio, and SDR++."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._listeners: Set[StatusListener] = set()
        self._driver_v4l_verified = check_v4l_driver_verified()
        self._presets = load_presets()

        self.mode: str = "idle"
        self.gain_db: float = 28.0
        self.sample_rate_hz: int = DEFAULT_SAMPLE_RATE
        self.bias_t: bool = False  # Strictly OFF by default
        self.direct_sampling: bool = False  # NEVER enabled on V4L

        self.active_freq_hz: Optional[int] = 119100000
        self.radio_mode: str = "AM"
        self.bandwidth_hz: int = 10000
        self.squelch_db: float = -55.0
        self.active_preset_id: Optional[str] = "hk-approach-primary"
        self.active_preset_name: Optional[str] = "Hong Kong Approach (Primary)"

        self.dongle_connected: bool = False
        self.dongle_name: str = "Checking..."
        self.sdrpp_running: bool = False
        self.usb_holder: Optional[str] = None
        self.usb_conflict: Optional[str] = None
        self.last_error: Optional[str] = None
        self.released_for_sdrpp: bool = False

        # Service hooks wired by main.py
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

        return {
            "mode": self.mode,
            "gain_db": round(self.gain_db, 1),
            "sample_rate_hz": min(self.sample_rate_hz, MAX_STABLE_SAMPLE_RATE),
            "bias_t": bool(self.bias_t),
            "direct_sampling": False,
            "active_freq_hz": self.active_freq_hz,
            "radio_mode": self.radio_mode,
            "bandwidth_hz": self.bandwidth_hz,
            "squelch_db": self.squelch_db,
            "active_preset_id": self.active_preset_id,
            "active_preset_name": self.active_preset_name,
            "dongle_connected": self.dongle_connected,
            "dongle_name": self.dongle_name,
            "sdrpp_running": self.sdrpp_running,
            "usb_holder": self.usb_holder,
            "usb_conflict": self.usb_conflict,
            "last_error": self.last_error,
            "released_for_sdrpp": self.released_for_sdrpp,
            "driver_v4l_verified": self._driver_v4l_verified,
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
        for name, cb in self._stop_callbacks.items():
            try:
                await cb()
            except Exception:
                pass
        # Allow libusb on macOS a short moment to complete interface release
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

    async def prepare_mode_transition(
        self,
        target_mode: str,
        gain_db: Optional[float] = None,
        bias_t: Optional[bool] = None,
    ) -> None:
        """Stop active decoder, confirm USB readiness, and validate hardware limits."""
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
