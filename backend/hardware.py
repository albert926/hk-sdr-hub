"""Single-owner hardware manager for the RTL-SDR Blog V4L dongle."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from fastapi import WebSocket

from .config import (
    DEFAULT_AUDIO_RATE,
    DEFAULT_SAMPLE_RATE,
    MAX_STABLE_SAMPLE_RATE,
    SDRPP_PROCESS_PATTERN,
    VENDOR_LIB,
    get_antenna_coach,
)
from .decoders.adsb import AdsbTracker, build_readsb_cmd
from .decoders.ais import AisTracker, build_ais_cmd
from .decoders.radio import AudioDspPipeline, build_rtl_fm_cmd

USB_BUSY_MARKERS = (
    "usb_claim_interface",
    "detaching kernel driver failed",
    "library error -1",
    "error -6",
    "claimed by second instance",
    "libusb_error_access",
    "libusb_error_busy",
    "rtlsdr: cannot open",
    "cannot open rtl-sdr",
)

USB_MISSING_MARKERS = (
    "no supported devices found",
    "no rtl-sdr devices found",
    "no matching device",
    "device not found",
)


def _probe_usb_sync() -> Dict[str, Any]:
    """Inspect macOS IORegistry for RTL-SDR Blog V4L and check if SDR++.app is running."""
    ioreg = subprocess.run(["ioreg", "-p", "IOUSB", "-l"], capture_output=True, text=True)
    usb_text = ioreg.stdout or ""
    has_v4l = (
        "Blog V4L" in usb_text
        or "RTL2838" in usb_text
        or ("3034" in usb_text and "10296" in usb_text)
        or ("0x0bda" in usb_text.lower() and "0x2838" in usb_text.lower())
    )
    serial_match = re.search(r'"USB Serial Number"\s*=\s*"([^"]+)"', usb_text) if has_v4l else None

    pgrep = subprocess.run(["pgrep", "-f", SDRPP_PROCESS_PATTERN], capture_output=True, text=True)
    sdrpp_running = pgrep.returncode == 0

    return {
        "connected": has_v4l,
        "product": "RTL-SDR Blog V4L (R828S)" if has_v4l else None,
        "vendor": "RTLSDRBlog" if has_v4l else None,
        "serial": serial_match.group(1) if serial_match else ("00000001" if has_v4l else None),
        "usb_id": "0BDA:2838" if has_v4l else None,
        "sdrpp_running": sdrpp_running,
    }


class HardwareManager:
    """Owns the single RTL-SDR Blog V4L dongle and guarantees exclusive decoder access."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self.mode: str = "idle"  # idle | adsb | ais | radio
        self.released_for_sdrpp: bool = False
        self.gain_db: float = 28.0
        self.sample_rate: int = DEFAULT_SAMPLE_RATE
        self.bias_t: bool = False
        self.direct_sampling: bool = False  # Always False for V4L

        self.device: Dict[str, Any] = {
            "connected": False,
            "product": None,
            "vendor": None,
            "serial": None,
            "usb_id": None,
        }
        self.sdrpp_running: bool = False
        self.conflict: Optional[str] = None  # None | sdrpp_busy | device_missing | decoder_error
        self.last_error: Optional[str] = None

        self.radio_state: Dict[str, Any] = {
            "frequency_hz": 94_800_000,
            "mode": "WFM",
            "bandwidth_hz": 200_000,
            "squelch": 0,
            "preset_name": "RTHK Radio 2 (Mt Gough)",
            "audio_rate": DEFAULT_AUDIO_RATE,
            "audio_dbfs": -80.0,
            "spectrum": [0.0] * 24,
        }

        self._proc: Optional[asyncio.subprocess.Process] = None
        self._tasks: List[asyncio.Task[Any]] = []
        self._adsb_dir: Optional[Path] = None
        self._generation: int = 0

        self.adsb_tracker = AdsbTracker()
        self.ais_tracker = AisTracker()
        self._latest_adsb: Dict[str, Any] = self.adsb_tracker.process_snapshot({"aircraft": [], "messages": 0})
        self._latest_ais: Dict[str, Any] = self.ais_tracker.snapshot()

        self.status_clients: Set[WebSocket] = set()
        self.adsb_clients: Set[WebSocket] = set()
        self.ais_clients: Set[WebSocket] = set()
        self.audio_clients: Set[WebSocket] = set()
        self._monitor_task: Optional[asyncio.Task[Any]] = None

    async def start_background(self) -> None:
        await self.refresh_probe()
        self._monitor_task = asyncio.create_task(self._probe_loop())

    async def shutdown(self) -> None:
        if self._monitor_task:
            self._monitor_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._monitor_task
        async with self._lock:
            await self._stop_active_locked()

    async def _probe_loop(self) -> None:
        while True:
            try:
                await asyncio.sleep(2.0)
                changed = await self.refresh_probe()
                if changed:
                    await self.broadcast_status()
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(2.0)

    async def refresh_probe(self) -> bool:
        info = await asyncio.to_thread(_probe_usb_sync)
        prev = (self.device.get("connected"), self.sdrpp_running, self.conflict)
        self.device = {
            "connected": info["connected"],
            "product": info["product"],
            "vendor": info["vendor"],
            "serial": info["serial"],
            "usb_id": info["usb_id"],
        }
        self.sdrpp_running = info["sdrpp_running"]
        if not info["connected"] and self.mode == "idle":
            self.conflict = "device_missing"
        elif info["connected"] and self.conflict == "device_missing":
            self.conflict = None
            self.last_error = None
        if not info["sdrpp_running"] and self.conflict == "sdrpp_busy":
            self.conflict = None
            self.last_error = None
        curr = (self.device.get("connected"), self.sdrpp_running, self.conflict)
        return curr != prev

    def _subprocess_env(self) -> Dict[str, str]:
        env = dict(os.environ)
        existing = env.get("DYLD_LIBRARY_PATH", "")
        env["DYLD_LIBRARY_PATH"] = f"{VENDOR_LIB}:{existing}" if existing else str(VENDOR_LIB)
        return env

    async def _stop_active_locked(self) -> None:
        self._generation += 1
        for task in self._tasks:
            task.cancel()
        for task in self._tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._tasks.clear()

        if self._proc is not None:
            proc = self._proc
            self._proc = None
            if proc.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    with contextlib.suppress(ProcessLookupError):
                        proc.kill()
                    with contextlib.suppress(Exception):
                        await proc.wait()
            # Brief settle so macOS IOUSBHostInterface releases cleanly before next claim
            await asyncio.sleep(0.25)

        if self._adsb_dir and self._adsb_dir.exists():
            shutil.rmtree(self._adsb_dir, ignore_errors=True)
            self._adsb_dir = None

    def get_status(self) -> Dict[str, Any]:
        freq_hz = self.radio_state["frequency_hz"] if self.mode == "radio" else None
        coach = get_antenna_coach(self.mode, freq_hz)
        return {
            "mode": self.mode,
            "released_for_sdrpp": self.released_for_sdrpp,
            "gain_db": round(self.gain_db, 1),
            "sample_rate": self.sample_rate,
            "max_sample_rate": MAX_STABLE_SAMPLE_RATE,
            "bias_t": self.bias_t,
            "direct_sampling": False,
            "device": self.device,
            "sdrpp_running": self.sdrpp_running,
            "conflict": self.conflict,
            "last_error": self.last_error,
            "radio": dict(self.radio_state),
            "antenna_coach": coach,
        }

    async def broadcast_status(self) -> None:
        payload = json.dumps({"type": "status", "data": self.get_status()})
        stale: List[WebSocket] = []
        for ws in list(self.status_clients):
            try:
                await ws.send_text(payload)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.status_clients.discard(ws)

    async def _broadcast_json(self, clients: Set[WebSocket], payload: Dict[str, Any]) -> None:
        if not clients:
            return
        text = json.dumps(payload)
        stale: List[WebSocket] = []
        for ws in list(clients):
            try:
                await ws.send_text(text)
            except Exception:
                stale.append(ws)
        for ws in stale:
            clients.discard(ws)

    def _classify_decoder_error(self, stderr_text: str) -> tuple[str, str]:
        lower = stderr_text.lower()
        if any(m in lower for m in USB_MISSING_MARKERS) or not self.device.get("connected"):
            return (
                "device_missing",
                "RTL-SDR Blog V4L dongle not detected on USB. Check cable connection and retry.",
            )
        if any(m in lower for m in USB_BUSY_MARKERS) or self.sdrpp_running:
            return (
                "sdrpp_busy",
                "SDR++.app is currently holding the RTL-SDR Blog V4L dongle. Stop SDR++ playback (or quit SDR++.app), then retry.",
            )
        snippet = stderr_text.strip().splitlines()[-1] if stderr_text.strip() else "Decoder process exited unexpectedly."
        return ("decoder_error", snippet)

    async def _watch_stderr_and_exit(self, proc: asyncio.subprocess.Process, gen: int, label: str) -> None:
        lines: List[str] = []
        try:
            if proc.stderr is not None:
                while True:
                    raw = await proc.stderr.readline()
                    if not raw:
                        break
                    line = raw.decode("utf-8", errors="replace").strip()
                    if line:
                        lines.append(line)
                        if len(lines) > 40:
                            lines.pop(0)
                        lower = line.lower()
                        if any(m in lower for m in USB_BUSY_MARKERS):
                            await self.refresh_probe()
                            if gen == self._generation:
                                self.conflict = "sdrpp_busy"
                                self.last_error = (
                                    "SDR++.app is currently holding the RTL-SDR Blog V4L dongle. "
                                    "Stop SDR++ playback (or quit SDR++.app), then retry."
                                )
                                await self.broadcast_status()
            rc = await proc.wait()
            if gen != self._generation:
                return
            if rc != 0:
                await self.refresh_probe()
                conflict_kind, message = self._classify_decoder_error("\n".join(lines))
                self.conflict = conflict_kind
                self.last_error = message
                self.mode = "idle"
                await self.broadcast_status()
        except asyncio.CancelledError:
            pass

    async def start_adsb(self, gain_db: Optional[float] = None, bias_t: Optional[bool] = None) -> Dict[str, Any]:
        async with self._lock:
            await self.refresh_probe()
            await self._stop_active_locked()

            self.released_for_sdrpp = False
            self.conflict = None
            self.last_error = None
            self.sample_rate = DEFAULT_SAMPLE_RATE
            self.gain_db = float(gain_db) if gain_db is not None else 36.0
            if bias_t is not None:
                self.bias_t = bool(bias_t)

            if not self.device.get("connected"):
                self.mode = "idle"
                self.conflict = "device_missing"
                self.last_error = "RTL-SDR Blog V4L dongle not found on USB."
                await self.broadcast_status()
                return self.get_status()

            self.adsb_tracker.reset()
            self._latest_adsb = self.adsb_tracker.process_snapshot({"aircraft": [], "messages": 0})
            self._adsb_dir = Path(tempfile.mkdtemp(prefix="hk-sdr-adsb-"))
            cmd = build_readsb_cmd(self._adsb_dir, self.gain_db, bias_t=self.bias_t)

            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
                env=self._subprocess_env(),
            )
            self._proc = proc
            gen = self._generation
            self.mode = "adsb"

            self._tasks.append(asyncio.create_task(self._watch_stderr_and_exit(proc, gen, "readsb")))
            self._tasks.append(asyncio.create_task(self._adsb_poll_loop(self._adsb_dir, gen)))

        await self.broadcast_status()
        return self.get_status()

    async def _adsb_poll_loop(self, json_dir: Path, gen: int) -> None:
        aircraft_file = json_dir / "aircraft.json"
        while gen == self._generation:
            try:
                if aircraft_file.exists():
                    raw = aircraft_file.read_text(encoding="utf-8")
                    if raw.strip():
                        data = json.loads(raw)
                        snap = self.adsb_tracker.process_snapshot(data)
                        self._latest_adsb = snap
                        await self._broadcast_json(self.adsb_clients, {"type": "adsb", "data": snap})
                await asyncio.sleep(1.0)
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(1.0)

    async def start_ais(self, gain_db: Optional[float] = None, bias_t: Optional[bool] = None) -> Dict[str, Any]:
        async with self._lock:
            await self.refresh_probe()
            await self._stop_active_locked()

            self.released_for_sdrpp = False
            self.conflict = None
            self.last_error = None
            self.sample_rate = DEFAULT_SAMPLE_RATE
            self.gain_db = float(gain_db) if gain_db is not None else 28.0
            if bias_t is not None:
                self.bias_t = bool(bias_t)

            if not self.device.get("connected"):
                self.mode = "idle"
                self.conflict = "device_missing"
                self.last_error = "RTL-SDR Blog V4L dongle not found on USB."
                await self.broadcast_status()
                return self.get_status()

            self.ais_tracker.reset()
            self._latest_ais = self.ais_tracker.snapshot()
            cmd = build_ais_cmd(self.gain_db, bias_t=self.bias_t)

            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=self._subprocess_env(),
            )
            self._proc = proc
            gen = self._generation
            self.mode = "ais"

            self._tasks.append(asyncio.create_task(self._watch_stderr_and_exit(proc, gen, "AIS-catcher")))
            self._tasks.append(asyncio.create_task(self._ais_read_loop(proc, gen)))
            self._tasks.append(asyncio.create_task(self._ais_broadcast_loop(gen)))

        await self.broadcast_status()
        return self.get_status()

    async def _ais_read_loop(self, proc: asyncio.subprocess.Process, gen: int) -> None:
        try:
            while gen == self._generation and proc.stdout is not None:
                raw = await proc.stdout.readline()
                if not raw:
                    break
                text = raw.decode("utf-8", errors="replace").strip()
                if not text.startswith("{"):
                    continue
                with contextlib.suppress(json.JSONDecodeError):
                    msg = json.loads(text)
                    self.ais_tracker.ingest_message(msg)
        except asyncio.CancelledError:
            pass

    async def _ais_broadcast_loop(self, gen: int) -> None:
        while gen == self._generation:
            try:
                snap = self.ais_tracker.snapshot()
                self._latest_ais = snap
                await self._broadcast_json(self.ais_clients, {"type": "ais", "data": snap})
                await asyncio.sleep(1.0)
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(1.0)

    async def start_radio(
        self,
        frequency_hz: int,
        demod_mode: str,
        bandwidth_hz: int,
        gain_db: Optional[float] = None,
        squelch: Optional[int] = None,
        preset_name: Optional[str] = None,
        bias_t: Optional[bool] = None,
    ) -> Dict[str, Any]:
        async with self._lock:
            await self.refresh_probe()
            await self._stop_active_locked()

            self.released_for_sdrpp = False
            self.conflict = None
            self.last_error = None

            freq_clamped = max(500_000, min(1_766_000_000, int(frequency_hz)))
            norm_mode = demod_mode.upper()
            if gain_db is not None:
                self.gain_db = float(gain_db)
            else:
                coach = get_antenna_coach("radio", freq_clamped)
                self.gain_db = float(coach.get("gain_default_db", 24.0))

            if squelch is not None:
                sq_val = max(0, min(100, int(squelch)))
            else:
                sq_val = int(self.radio_state.get("squelch", 0))

            if bias_t is not None:
                self.bias_t = bool(bias_t)

            cmd, rtl_rate = build_rtl_fm_cmd(
                freq_hz=freq_clamped,
                mode=norm_mode,
                bandwidth_hz=bandwidth_hz,
                gain_db=self.gain_db,
                squelch=sq_val,
                bias_t=self.bias_t,
            )
            self.sample_rate = rtl_rate
            self.radio_state = {
                "frequency_hz": freq_clamped,
                "mode": norm_mode,
                "bandwidth_hz": int(bandwidth_hz),
                "squelch": sq_val,
                "preset_name": preset_name or f"{freq_clamped / 1_000_000:.3f} MHz",
                "audio_rate": DEFAULT_AUDIO_RATE,
                "audio_dbfs": -80.0,
                "spectrum": [0.0] * 24,
            }

            if not self.device.get("connected"):
                self.mode = "idle"
                self.conflict = "device_missing"
                self.last_error = "RTL-SDR Blog V4L dongle not found on USB."
                await self.broadcast_status()
                return self.get_status()

            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=self._subprocess_env(),
            )
            self._proc = proc
            gen = self._generation
            self.mode = "radio"

            self._tasks.append(asyncio.create_task(self._watch_stderr_and_exit(proc, gen, "rtl_fm")))
            self._tasks.append(asyncio.create_task(self._radio_audio_loop(proc, norm_mode, gen)))

        await self.broadcast_status()
        return self.get_status()

    async def _radio_audio_loop(self, proc: asyncio.subprocess.Process, mode: str, gen: int) -> None:
        dsp = AudioDspPipeline(mode=mode, sample_rate=DEFAULT_AUDIO_RATE)
        # 4096 samples * 2 bytes = 8192 bytes (~85 ms frames at 48 kHz)
        chunk_bytes = 8192
        last_meter_ts = 0.0
        try:
            while gen == self._generation and proc.stdout is not None:
                raw = await proc.stdout.read(chunk_bytes)
                if not raw:
                    break
                # Ensure even byte count for int16
                if len(raw) % 2 == 1:
                    raw = raw[:-1]
                if not raw:
                    continue

                pcm_bytes, dbfs, bins = await asyncio.to_thread(dsp.process_chunk, raw)
                self.radio_state["audio_dbfs"] = dbfs
                self.radio_state["spectrum"] = bins

                stale: List[WebSocket] = []
                for ws in list(self.audio_clients):
                    try:
                        await ws.send_bytes(pcm_bytes)
                    except Exception:
                        stale.append(ws)
                for ws in stale:
                    self.audio_clients.discard(ws)

                now = time.monotonic()
                if (now - last_meter_ts) >= 0.12 and self.audio_clients:
                    last_meter_ts = now
                    await self._broadcast_json(
                        self.audio_clients,
                        {"type": "meter", "dbfs": dbfs, "spectrum": bins},
                    )
        except asyncio.CancelledError:
            pass

    async def update_hardware_settings(
        self,
        gain_db: Optional[float] = None,
        bias_t: Optional[bool] = None,
        bias_t_confirmed: bool = False,
    ) -> Dict[str, Any]:
        if bias_t is True and not bias_t_confirmed:
            raise ValueError("Bias-T requires explicit confirmation before enabling 4.5V DC output.")

        target_gain = max(0.0, min(49.6, float(gain_db))) if gain_db is not None else self.gain_db
        target_bias = bool(bias_t) if bias_t is not None else self.bias_t

        if self.mode == "adsb":
            return await self.start_adsb(gain_db=target_gain, bias_t=target_bias)
        if self.mode == "ais":
            return await self.start_ais(gain_db=target_gain, bias_t=target_bias)
        if self.mode == "radio":
            return await self.start_radio(
                frequency_hz=self.radio_state["frequency_hz"],
                demod_mode=self.radio_state["mode"],
                bandwidth_hz=self.radio_state["bandwidth_hz"],
                gain_db=target_gain,
                squelch=self.radio_state["squelch"],
                preset_name=self.radio_state["preset_name"],
                bias_t=target_bias,
            )

        async with self._lock:
            self.gain_db = target_gain
            self.bias_t = target_bias
        await self.broadcast_status()
        return self.get_status()

    async def release_for_sdrpp(self) -> Dict[str, Any]:
        async with self._lock:
            await self._stop_active_locked()
            self.mode = "idle"
            self.released_for_sdrpp = True
            self.conflict = None
            self.last_error = None
            await self.refresh_probe()
        await self.broadcast_status()
        return self.get_status()
