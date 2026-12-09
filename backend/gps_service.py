"""GPS L1 C/A (1575.42 MHz) PRN 1-32 Gold code acquisition via V4L IQ capture."""

from __future__ import annotations

import asyncio
import math
import time
from typing import Any, Callable, Coroutine, Dict, List, Optional, Set

import numpy as np

from backend.config import VENDOR_BIN, get_subprocess_env
from backend.radio_service import set_bias_t_hardware

RTL_SDR_BIN = VENDOR_BIN / "rtl_sdr"
GPS_L1_HZ = 1_575_420_000
GPS_SAMPLE_RATE = 2_048_000  # Exact 2048 samples per 1 ms C/A code epoch

GpsListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]

# Standard IS-GPS-200 G2 tap pairs for PRN 1..32
_G2_TAPS: Dict[int, tuple[int, int]] = {
    1: (2, 6), 2: (3, 7), 3: (4, 8), 4: (5, 9), 5: (1, 9), 6: (2, 10), 7: (1, 8), 8: (2, 9),
    9: (3, 10), 10: (2, 3), 11: (3, 4), 12: (5, 6), 13: (6, 7), 14: (7, 8), 15: (8, 9), 16: (9, 10),
    17: (1, 4), 18: (2, 5), 19: (3, 6), 20: (4, 7), 21: (5, 8), 22: (6, 9), 23: (1, 3), 24: (4, 6),
    25: (5, 7), 26: (6, 8), 27: (7, 9), 28: (8, 10), 29: (1, 6), 30: (2, 7), 31: (3, 8), 32: (4, 9),
}


def generate_ca_code(prn: int) -> np.ndarray:
    """Generate 1023-chip GPS L1 C/A Gold code (+1 / -1) for PRN 1..32."""
    t1, t2 = _G2_TAPS[prn]
    g1 = [1] * 10
    g2 = [1] * 10
    chips = np.empty(1023, dtype=np.float32)
    for idx in range(1023):
        c_g1 = g1[9]
        c_g2 = g2[t1 - 1] ^ g2[t2 - 1]
        chips[idx] = -1.0 if (c_g1 ^ c_g2) else 1.0

        fb1 = g1[2] ^ g1[9]
        g1 = [fb1] + g1[:-1]

        fb2 = g2[1] ^ g2[2] ^ g2[5] ^ g2[7] ^ g2[8] ^ g2[9]
        g2 = [fb2] + g2[:-1]
    return chips


def sample_ca_code_2048(prn: int) -> np.ndarray:
    """Sample 1023-chip C/A code at 2.048 MS/s (2048 samples = 1 ms)."""
    chips = generate_ca_code(prn)
    idx = (np.arange(2048) * 1023) // 2048
    return chips[idx]


# Precompute conjugate FFT of every PRN 1..32 once at import time (~1 ms)
_PRN_FFT_CONJ: Dict[int, np.ndarray] = {
    prn: np.conj(np.fft.fft(sample_ca_code_2048(prn))) for prn in range(1, 33)
}


def acquire_gps_prns(iq: np.ndarray, sample_rate: int = GPS_SAMPLE_RATE, eco_mode: bool = False) -> Dict[str, Any]:
    """Run FFT parallel code-phase search across PRNs 1..32 on 1575.42 MHz IQ samples."""
    epoch_len = 2048
    n_epochs = min(8 if eco_mode else 16, iq.size // epoch_len)
    if n_epochs < 1:
        raise ValueError("Insufficient IQ samples for GPS C/A acquisition")

    iq = iq[: n_epochs * epoch_len]
    noise_std = float(np.std(np.real(iq)))

    # L1 spectral profile (64 bins)
    n_spec = 64
    seg = iq[:n_spec] * np.hanning(n_spec)
    sp = np.fft.fftshift(np.fft.fft(seg)) / n_spec
    l1_spectrum = np.clip((10.0 * np.log10(np.abs(sp) ** 2 + 1e-12) + 70.0) / 60.0, 0.0, 1.0).round(3).tolist()

    dopplers = np.arange(-4000, 4500, 1000) if eco_mode else np.arange(-5000, 5500, 500)
    t = np.arange(epoch_len, dtype=np.float64) / float(sample_rate)

    # Precompute carrier-stripped FFTs for each epoch & Doppler bin
    epoch_slices = iq.reshape(n_epochs, epoch_len)
    doppler_ffts: List[np.ndarray] = []
    for f_d in dopplers:
        carrier = np.exp(-1j * 2.0 * math.pi * float(f_d) * t)
        doppler_ffts.append(np.fft.fft(epoch_slices * carrier, axis=1))

    # Calibrated CFAR + peak-to-second-peak thresholds to reject thermal-noise false positives
    ratio_threshold = 4.2 if eco_mode else 3.8
    p2_threshold = 1.55

    satellites: List[Dict[str, Any]] = []
    for prn in range(1, 33):
        prn_conj = _PRN_FFT_CONJ[prn]
        best_metric = 0.0
        best_p2 = 0.0
        best_doppler = 0
        best_phase = 0

        for d_idx, f_d in enumerate(dopplers):
            corr_epochs = np.fft.ifft(doppler_ffts[d_idx] * prn_conj, axis=1)
            # Non-coherent integration across 1 ms epochs
            metric_vec = np.mean(np.abs(corr_epochs) ** 2, axis=0)
            peak_idx = int(np.argmax(metric_vec))
            peak_val = float(metric_vec[peak_idx])
            mean_val = float(np.mean(metric_vec) + 1e-12)
            ratio = peak_val / mean_val
            if ratio > best_metric:
                best_metric = ratio
                best_doppler = int(f_d)
                best_phase = peak_idx
                # Compute peak-to-second-peak ratio excluding +/- 4 samples around the main peak
                mask = np.ones(epoch_len, dtype=bool)
                for off in range(-4, 5):
                    mask[(peak_idx + off) % epoch_len] = False
                sec_val = float(np.max(metric_vec[mask]) + 1e-12)
                best_p2 = peak_val / sec_val

        detected = (best_metric >= ratio_threshold) and (best_p2 >= p2_threshold)
        satellites.append(
            {
                "prn": prn,
                "snr_ratio": round(best_metric, 2),
                "peak_to_second": round(best_p2, 2),
                "doppler_hz": best_doppler,
                "code_phase": best_phase,
                "detected": detected,
            }
        )

    satellites.sort(key=lambda s: (-int(s["detected"]), -s["snr_ratio"], s["prn"]))
    detected_count = sum(1 for s in satellites if s["detected"])

    return {
        "center_hz": GPS_L1_HZ,
        "sample_rate_hz": sample_rate,
        "detected_count": detected_count,
        "noise_floor_std": round(noise_std, 4),
        "l1_spectrum": l1_spectrum,
        "satellites": satellites,
    }


def build_gps_capture_args(gain_db: float, num_samples: int = 41000) -> List[str]:
    """Build rtl_sdr GPS L1 capture args using -S (sync mode) to avoid libusb async-cancel hangs."""
    return [
        str(RTL_SDR_BIN),
        "-S",
        "-b",
        "131072",
        "-f",
        str(GPS_L1_HZ),
        "-s",
        str(GPS_SAMPLE_RATE),
        "-g",
        f"{gain_db:.1f}",
        "-n",
        str(int(num_samples)),
        "-",
    ]


async def _capture_iq_sync(gain_db: float, num_samples: int = 41000, timeout_s: float = 10.0) -> bytes:
    """Run rtl_sdr in sync mode and read target IQ bytes without hanging on async teardown."""
    target_bytes = int(num_samples) * 2
    cmd = build_gps_capture_args(gain_db=gain_db, num_samples=num_samples)
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=get_subprocess_env(),
    )

    buf = bytearray()

    async def _read_samples() -> None:
        assert proc.stdout is not None
        while len(buf) < target_bytes:
            chunk = await proc.stdout.read(min(32768, target_bytes - len(buf)))
            if not chunk:
                break
            buf.extend(chunk)

    timed_out = False
    try:
        await asyncio.wait_for(_read_samples(), timeout=timeout_s)
    except asyncio.TimeoutError:
        timed_out = True

    # If rtl_sdr already wrote the requested IQ bytes, don't let a slow USB close fail the capture.
    if proc.returncode is None:
        try:
            await asyncio.wait_for(proc.wait(), timeout=1.5 if not timed_out else 0.2)
        except asyncio.TimeoutError:
            proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=1.0)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()

    stderr_b = b""
    if proc.stderr is not None:
        try:
            stderr_b = await asyncio.wait_for(proc.stderr.read(), timeout=0.5)
        except Exception:
            stderr_b = b""

    if len(buf) >= 2048 * 2:
        return bytes(buf)

    if timed_out:
        err = stderr_b.decode("utf-8", errors="replace").strip()
        raise RuntimeError(err or "rtl_sdr timed out during GPS L1 capture")

    err = stderr_b.decode("utf-8", errors="replace").strip()
    raise RuntimeError(err or "GPS L1 capture returned insufficient samples")


class GpsService:
    """Manages periodic or one-shot GPS L1 C/A scans on the V4L dongle."""

    def __init__(self, on_error: Callable[[str], None]) -> None:
        self._on_error = on_error
        self._loop_task: Optional[asyncio.Task[None]] = None
        self._listeners: Set[GpsListener] = set()
        self._running = False
        self._latest: Dict[str, Any] = {
            "running": False,
            "scanning": False,
            "timestamp": 0.0,
            "center_hz": GPS_L1_HZ,
            "detected_count": 0,
            "bias_t_enabled": False,
            "fix_status": "Standby",
            "note": "Attach an active 1575.42 MHz GPS patch antenna (with Bias-T enabled) facing open sky, or use browser/device GPS on the map.",
            "l1_spectrum": [],
            "satellites": [],
        }

    def subscribe(self, listener: GpsListener) -> None:
        self._listeners.add(listener)

    def unsubscribe(self, listener: GpsListener) -> None:
        self._listeners.discard(listener)

    def snapshot(self) -> Dict[str, Any]:
        return self._latest

    async def _broadcast(self) -> None:
        dead = []
        for listener in list(self._listeners):
            try:
                await listener(self._latest)
            except Exception:
                dead.append(listener)
        for d in dead:
            self._listeners.discard(d)

    async def run_once(self, gain_db: float, bias_t: bool = False, eco_mode: bool = False) -> Dict[str, Any]:
        if not RTL_SDR_BIN.exists():
            raise RuntimeError(f"rtl_sdr binary missing at {RTL_SDR_BIN}")

        self._latest["scanning"] = True
        await self._broadcast()

        try:
            if bias_t:
                set_bias_t_hardware(True)

            # Retry once if USB is still settling right after stopping ADS-B / AIS / Radio
            last_exc: Optional[Exception] = None
            stdout_b = b""
            for attempt in range(2):
                try:
                    stdout_b = await _capture_iq_sync(gain_db=gain_db, num_samples=41000, timeout_s=10.0)
                    last_exc = None
                    break
                except Exception as exc:
                    last_exc = exc
                    if attempt == 0:
                        await asyncio.sleep(0.45)
            if last_exc is not None:
                raise last_exc

            u8 = np.frombuffer(stdout_b, dtype=np.uint8).astype(np.float32)
            iq = ((u8[0::2] - 127.5) + 1j * (u8[1::2] - 127.5)) / 128.0
            iq -= np.mean(iq)

            acq = await asyncio.to_thread(acquire_gps_prns, iq, GPS_SAMPLE_RATE, eco_mode)
            detected = acq["detected_count"]
            if detected >= 4:
                fix_status = f"Acquired {detected} GPS L1 PRNs (nav ready)"
                note = "4+ GPS L1 satellites acquired on 1575.42 MHz."
            elif detected > 0:
                fix_status = f"Weak lock ({detected} PRN{'s' if detected != 1 else ''})"
                note = "Move active GPS antenna closer to open sky (4+ PRNs needed for 3D fix)."
            elif not bias_t:
                fix_status = "0 SVs (Bias-T is off)"
                note = "V4L tuned cleanly to 1575.42 MHz, but passive dipole / unpowered LNA cannot see -130 dBm GPS. Connect an active GPS patch antenna and enable Bias-T, or use Browser GPS on the map."
            else:
                fix_status = "0 SVs acquired indoors"
                note = "Bias-T is on, but no GPS L1 PRNs cleared threshold. Place the active GPS patch outdoors with clear sky view."

            self._latest = {
                "running": self._running,
                "scanning": False,
                "timestamp": time.time(),
                "bias_t_enabled": bias_t,
                "fix_status": fix_status,
                "note": note,
                **acq,
            }
            await self._broadcast()
            return self._latest
        except Exception:
            self._latest["scanning"] = False
            await self._broadcast()
            raise

    async def start(self, gain_db: float, bias_t: bool = False, eco_mode: bool = False) -> None:
        await self.stop()
        self._running = True
        self._latest["running"] = True
        try:
            await self.run_once(gain_db=gain_db, bias_t=bias_t, eco_mode=eco_mode)
        except Exception as exc:
            self._running = False
            self._latest["running"] = False
            self._latest["scanning"] = False
            self._on_error(str(exc))
            raise
        self._loop_task = asyncio.create_task(self._poll_loop(gain_db, bias_t, eco_mode))

    async def _poll_loop(self, gain_db: float, bias_t: bool, eco_mode: bool) -> None:
        while self._running:
            await asyncio.sleep(6.0 if eco_mode else 4.0)
            if not self._running:
                break
            try:
                await self.run_once(gain_db=gain_db, bias_t=bias_t, eco_mode=eco_mode)
            except Exception as exc:
                self._running = False
                self._latest["running"] = False
                self._on_error(str(exc))
                break

    async def stop(self) -> None:
        self._running = False
        self._latest["running"] = False
        self._latest["scanning"] = False
        if self._loop_task is not None and not self._loop_task.done():
            self._loop_task.cancel()
            try:
                await self._loop_task
            except asyncio.CancelledError:
                pass
        self._loop_task = None
