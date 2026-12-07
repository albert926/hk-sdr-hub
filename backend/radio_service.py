"""Mode 3: All-HK Radio & ATC audio tuner backed by V4L-linked rtl_fm + Python DSP."""

from __future__ import annotations

import asyncio
import math
import os
from typing import Any, Callable, Coroutine, Dict, List, Optional, Set, Tuple

import numpy as np
from scipy import signal

from backend.config import DEFAULT_AUDIO_RATE, VENDOR_BIN, VENDOR_LIB

RTL_FM_BIN = VENDOR_BIN / "rtl_fm"
AudioBinaryListener = Callable[[bytes], Coroutine[Any, Any, None]]
AudioMetaListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]


def get_rtl_fm_rates(demod_mode: str, bandwidth_hz: int) -> Tuple[int, int]:
    """Return (rtl_fm_sample_rate, upsample_factor) ensuring rtl_fm never hits fast/slow == 0."""
    mode_u = demod_mode.upper()
    if mode_u == "WFM":
        return 48000, 1
    if mode_u in ("USB", "LSB"):
        return 12000, 4
    # NFM / AM run at 24 kHz in rtl_fm and upsample 2x cleanly to 48 kHz in Python
    return 24000, 2


class AudioDspChain:
    """Real-time stateful DSP filter chain outputting 48 kHz mono int16 PCM."""

    def __init__(self, demod_mode: str, bandwidth_hz: int = 10000, out_rate: int = DEFAULT_AUDIO_RATE) -> None:
        self.demod_mode = demod_mode.upper()
        self.bandwidth_hz = int(bandwidth_hz)
        self.out_rate = out_rate
        self.in_rate, self.upsample_factor = get_rtl_fm_rates(self.demod_mode, self.bandwidth_hz)

        # 50 us Hong Kong FM broadcast de-emphasis IIR filter at 48 kHz
        dt = 1.0 / float(self.in_rate)
        tau = 50e-6
        alpha = dt / (tau + dt)
        self._deemp_b = np.array([alpha], dtype=np.float64)
        self._deemp_a = np.array([1.0, -(1.0 - alpha)], dtype=np.float64)
        self._deemp_zi = signal.lfilter_zi(self._deemp_b, self._deemp_a) * 0.0

        # Voice / AM DC-block highpass (120 Hz) + bandwidth lowpass
        self._hp_sos = signal.butter(2, 120.0, btype="highpass", fs=self.in_rate, output="sos")
        self._hp_zi = signal.sosfilt_zi(self._hp_sos) * 0.0

        lp_cutoff = min(self.in_rate * 0.45, max(2400.0, self.bandwidth_hz * 0.55))
        self._lp_sos = signal.butter(4, lp_cutoff, btype="lowpass", fs=self.in_rate, output="sos")
        self._lp_zi = signal.sosfilt_zi(self._lp_sos) * 0.0

        # SSB bandpass (250 Hz .. min(5000, bw))
        ssb_hi = min(self.in_rate * 0.45, max(1800.0, min(5000.0, float(self.bandwidth_hz))))
        self._ssb_sos = signal.butter(4, [250.0, ssb_hi], btype="bandpass", fs=self.in_rate, output="sos")
        self._ssb_zi = signal.sosfilt_zi(self._ssb_sos) * 0.0

    def process(self, pcm_bytes: bytes) -> tuple[bytes, float, List[float]]:
        samples = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float64) / 32768.0
        if samples.size == 0:
            return pcm_bytes, -90.0, [0.0] * 24

        if self.demod_mode == "WFM":
            samples, self._deemp_zi = signal.lfilter(self._deemp_b, self._deemp_a, samples, zi=self._deemp_zi)
            samples *= 1.35
        elif self.demod_mode in ("USB", "LSB"):
            samples, self._ssb_zi = signal.sosfilt(self._ssb_sos, samples, zi=self._ssb_zi)
            samples *= 1.65
        elif self.demod_mode in ("AM", "NFM"):
            samples, self._hp_zi = signal.sosfilt(self._hp_sos, samples, zi=self._hp_zi)
            samples, self._lp_zi = signal.sosfilt(self._lp_sos, samples, zi=self._lp_zi)
            samples *= 1.3

        if self.upsample_factor > 1:
            samples = signal.resample_poly(samples, self.upsample_factor, 1)

        # Soft limiter to prevent harsh clipping on strong local HK transmitters
        samples = np.tanh(samples)
        rms = float(np.sqrt(np.mean(samples * samples) + 1e-12))
        rms_db = max(-90.0, min(0.0, 20.0 * math.log10(rms + 1e-12)))

        # Compute 24-bin log-spaced audio spectrum bars (0..1) up to 12 kHz
        n_fft = min(512, samples.size)
        window = np.hanning(n_fft)
        mag = np.abs(np.fft.rfft(samples[-n_fft:] * window)) / (n_fft * 0.5)
        freqs = np.fft.rfftfreq(n_fft, d=1.0 / self.out_rate)
        edges = np.geomspace(80.0, 12000.0, 25)
        bars: List[float] = []
        for idx in range(24):
            mask = (freqs >= edges[idx]) & (freqs < edges[idx + 1])
            val = float(np.max(mag[mask])) if np.any(mask) else 0.0
            db = 20.0 * math.log10(val + 1e-6)
            norm = max(0.0, min(1.0, (db + 65.0) / 55.0))
            bars.append(round(norm, 3))

        out_i16 = np.clip(samples * 32767.0, -32768.0, 32767.0).astype(np.int16)
        return out_i16.tobytes(), round(rms_db, 1), bars


def build_rtl_fm_args(
    frequency_hz: int,
    demod_mode: str,
    bandwidth_hz: int,
    gain_db: float,
    squelch_db: float,
    bias_t: bool = False,
) -> List[str]:
    """Build rtl_fm arguments strictly respecting V4L rules (Direct Sampling NEVER enabled)."""
    mode_u = demod_mode.upper()
    in_rate, _ = get_rtl_fm_rates(mode_u, bandwidth_hz)

    if mode_u == "WFM":
        rtl_mod = "fm"
        bw = max(150000, min(220000, int(bandwidth_hz)))
    elif mode_u == "AM":
        rtl_mod = "am"
        bw = in_rate
    elif mode_u == "USB":
        rtl_mod = "usb"
        bw = in_rate
    elif mode_u == "LSB":
        rtl_mod = "lsb"
        bw = in_rate
    else:
        rtl_mod = "fm"
        bw = in_rate

    # Convert UI squelch dB (-100 .. 0) to rtl_fm squelch level (0 = open, higher = tighter)
    squelch_level = 0
    if squelch_db > -80.0 and mode_u != "WFM":
        squelch_level = int(max(0, min(350, (squelch_db + 80.0) * 4.5)))

    cmd = [
        str(RTL_FM_BIN),
        "-f",
        str(int(frequency_hz)),
        "-M",
        rtl_mod,
        "-s",
        str(bw),
    ]
    # Only pass -r when strictly <= -s (WFM: 48000 <= 200000) to avoid rtl_fm fast/slow == 0 SIGFPE
    if mode_u == "WFM":
        cmd.extend(["-r", str(in_rate)])

    cmd.extend(
        [
            "-g",
            f"{gain_db:.1f}",
            "-l",
            str(squelch_level),
            "-A",
            "fast",
            "-F",
            "9",
        ]
    )
    if mode_u == "AM":
        cmd.extend(["-E", "dc"])
    # Bias-T strictly OFF by default; only enabled if user explicitly arms it
    if bias_t:
        cmd.append("-T")
    # NEVER pass -E direct or -E direct2 on RTL-SDR Blog V4L
    return cmd


class RadioService:
    """Streams live demodulated 48 kHz int16 PCM audio from rtl_fm over WebSocket."""

    def __init__(self, on_error: Callable[[str], None]) -> None:
        self._on_error = on_error
        self._proc: Optional[asyncio.subprocess.Process] = None
        self._audio_task: Optional[asyncio.Task[None]] = None
        self._stderr_task: Optional[asyncio.Task[None]] = None
        self._bin_listeners: Set[AudioBinaryListener] = set()
        self._meta_listeners: Set[AudioMetaListener] = set()
        self._running: bool = False
        self._dsp: Optional[AudioDspChain] = None
        self._last_meta_ts: float = 0.0

    def subscribe(self, on_binary: AudioBinaryListener, on_meta: AudioMetaListener) -> None:
        self._bin_listeners.add(on_binary)
        self._meta_listeners.add(on_meta)

    def unsubscribe(self, on_binary: AudioBinaryListener, on_meta: AudioMetaListener) -> None:
        self._bin_listeners.discard(on_binary)
        self._meta_listeners.discard(on_meta)

    async def start(
        self,
        frequency_hz: int,
        demod_mode: str,
        bandwidth_hz: int,
        gain_db: float,
        squelch_db: float,
        bias_t: bool = False,
    ) -> None:
        await self.stop()
        if not RTL_FM_BIN.exists():
            raise RuntimeError(f"rtl_fm binary missing at {RTL_FM_BIN}")

        if frequency_hz < 500_000 or frequency_hz > 1_766_000_000:
            raise ValueError("Frequency outside RTL-SDR Blog V4L range (0.500 – 1766.000 MHz)")

        self._dsp = AudioDspChain(demod_mode=demod_mode, bandwidth_hz=bandwidth_hz, out_rate=DEFAULT_AUDIO_RATE)
        cmd = build_rtl_fm_args(
            frequency_hz=frequency_hz,
            demod_mode=demod_mode,
            bandwidth_hz=bandwidth_hz,
            gain_db=gain_db,
            squelch_db=squelch_db,
            bias_t=bias_t,
        )

        env = dict(os.environ)
        env["DYLD_LIBRARY_PATH"] = str(VENDOR_LIB)

        self._proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
        )
        self._running = True
        self._audio_task = asyncio.create_task(self._stream_audio())
        self._stderr_task = asyncio.create_task(self._watch_stderr())

    async def _stream_audio(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None and self._dsp is not None
        # Keep frame duration consistent (~42.6 ms -> 2048 samples @ 48 kHz after upsampling)
        chunk_bytes = 4096 // self._dsp.upsample_factor
        loop = asyncio.get_running_loop()

        while self._running:
            try:
                raw = await self._proc.stdout.readexactly(chunk_bytes)
            except asyncio.IncompleteReadError:
                break
            except Exception:
                break

            processed, rms_db, spectrum = self._dsp.process(raw)

            dead_bin = []
            for listener in list(self._bin_listeners):
                try:
                    await listener(processed)
                except Exception:
                    dead_bin.append(listener)
            for d in dead_bin:
                self._bin_listeners.discard(d)

            now = loop.time()
            if now - self._last_meta_ts >= 0.08:
                self._last_meta_ts = now
                meta = {"type": "audio_meta", "rms_db": rms_db, "spectrum": spectrum, "sample_rate": DEFAULT_AUDIO_RATE}
                dead_meta = []
                for listener in list(self._meta_listeners):
                    try:
                        await listener(meta)
                    except Exception:
                        dead_meta.append(listener)
                for d in dead_meta:
                    self._meta_listeners.discard(d)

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
                            "library error",
                            "libusb_error",
                        )
                    ):
                        self._on_error("\n".join(stderr_lines[-5:]))

        rc = await self._proc.wait()
        if rc != 0 and self._running:
            self._running = False
            msg = "\n".join(stderr_lines[-5:]) or f"rtl_fm exited with code {rc}"
            self._on_error(msg)

    async def stop(self) -> None:
        self._running = False
        for task in (self._audio_task, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        self._audio_task = None
        self._stderr_task = None

        if self._proc is not None:
            if self._proc.returncode is None:
                self._proc.terminate()
                try:
                    await asyncio.wait_for(self._proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    self._proc.kill()
                    await self._proc.wait()
            self._proc = None
