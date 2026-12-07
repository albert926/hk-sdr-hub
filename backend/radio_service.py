"""Mode 3: Real-time IQ Waterfall + Audio DSP + HK FM Band Scanner via V4L-linked rtl_sdr."""

from __future__ import annotations

import asyncio
import math
import time
from typing import Any, Callable, Coroutine, Dict, List, Optional, Set

import numpy as np
from scipy import signal

from backend.config import (
    DEFAULT_AUDIO_RATE,
    ECO_AUDIO_RATE,
    VENDOR_BIN,
    get_subprocess_env,
)

RTL_SDR_BIN = VENDOR_BIN / "rtl_sdr"
RTL_BIAST_BIN = VENDOR_BIN / "rtl_biast"

AudioBinaryListener = Callable[[bytes], Coroutine[Any, Any, None]]
AudioMetaListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]
WaterfallListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]


def set_bias_t_hardware(enable: bool) -> None:
    """Explicitly arm or disarm Bias-T on the V4L dongle before streaming."""
    if not RTL_BIAST_BIN.exists():
        return
    import subprocess

    subprocess.run(
        [str(RTL_BIAST_BIN), "-b", "1" if enable else "0"],
        capture_output=True,
        env=get_subprocess_env(),
        timeout=3,
    )


def build_rtl_sdr_iq_args(
    frequency_hz: int,
    iq_rate: int,
    gain_db: float,
) -> List[str]:
    """Build rtl_sdr IQ streaming args. NEVER passes -D (direct sampling)."""
    return [
        str(RTL_SDR_BIN),
        "-f",
        str(int(frequency_hz)),
        "-s",
        str(int(iq_rate)),
        "-g",
        f"{gain_db:.1f}",
        "-",
    ]


class IqDspEngine:
    """Stateful vector IQ -> RF FFT waterfall + WFM(50us)/NFM/AM/USB/LSB audio engine."""

    def __init__(
        self,
        center_hz: int,
        demod_mode: str,
        bandwidth_hz: int,
        squelch_db: float,
        eco_mode: bool = False,
    ) -> None:
        self.center_hz = int(center_hz)
        self.demod_mode = demod_mode.upper()
        self.bandwidth_hz = int(bandwidth_hz)
        self.squelch_db = float(squelch_db)
        self.eco_mode = bool(eco_mode)

        self.iq_rate = 256_000 if self.eco_mode else 1_024_000
        self.audio_rate = ECO_AUDIO_RATE if self.eco_mode else DEFAULT_AUDIO_RATE
        self.fft_size = 128 if self.eco_mode else 256
        self.block_iq_samples = 16_384 if self.eco_mode else 65_536  # ~64 ms per block

        self._window = np.hanning(self.fft_size).astype(np.float32)
        self._window_norm = float(np.sum(self._window))

        # Stage 1 decimation: 1_024_000 -> 256_000 (decim 4) when not eco
        self._sos_stage1 = signal.butter(4, 110_000.0, btype="lowpass", fs=1_024_000.0, output="sos")
        self._zi_stage1 = signal.sosfilt_zi(self._sos_stage1).astype(np.complex128) * 0.0

        # Stage 2 decimation: 256_000 -> 32_000 (decim 8) for narrowband modes
        self._sos_stage2 = signal.butter(4, 14_000.0, btype="lowpass", fs=256_000.0, output="sos")
        self._zi_stage2 = signal.sosfilt_zi(self._sos_stage2).astype(np.complex128) * 0.0

        # WFM 50 us Hong Kong de-emphasis IIR at 256_000 Hz
        dt_wfm = 1.0 / 256_000.0
        alpha = dt_wfm / (50e-6 + dt_wfm)
        self._deemp_b = np.array([alpha], dtype=np.float64)
        self._deemp_a = np.array([1.0, -(1.0 - alpha)], dtype=np.float64)
        self._deemp_zi = signal.lfilter_zi(self._deemp_b, self._deemp_a) * 0.0

        # WFM audio post-filter before resampling 256k -> 48k/24k
        wfm_audio_cut = 11_000.0 if self.eco_mode else 16_000.0
        self._sos_wfm_audio = signal.butter(4, wfm_audio_cut, btype="lowpass", fs=256_000.0, output="sos")
        self._zi_wfm_audio = signal.sosfilt_zi(self._sos_wfm_audio) * 0.0

        # Narrowband channel filters at 32_000 Hz
        self._hp_32k = signal.butter(2, 120.0, btype="highpass", fs=32_000.0, output="sos")
        self._zi_hp_32k = signal.sosfilt_zi(self._hp_32k) * 0.0

        self._prev_wfm_iq = np.complex128(1.0 + 0.0j)
        self._prev_nfm_iq = np.complex128(1.0 + 0.0j)
        self._frame_counter = 0

        self._rebuild_channel_filter()

    def _rebuild_channel_filter(self) -> None:
        bw = max(2400.0, min(28_000.0, float(self.bandwidth_hz)))
        half_bw = min(14_000.0, max(1_400.0, bw * 0.55))
        self._sos_nb_iq = signal.butter(4, half_bw, btype="lowpass", fs=32_000.0, output="sos")
        self._zi_nb_iq = signal.sosfilt_zi(self._sos_nb_iq).astype(np.complex128) * 0.0

        ssb_hi = min(13_500.0, max(2_200.0, bw))
        self._sos_ssb_real = signal.butter(4, [250.0, ssb_hi], btype="bandpass", fs=32_000.0, output="sos")
        self._zi_ssb_real = signal.sosfilt_zi(self._sos_ssb_real) * 0.0

        # Hilbert/analytic shift for USB/LSB at 32 kHz (shift by +/- 1.5 kHz BFO)
        self._bfo_phase = 0.0

    def update_demod_params(self, demod_mode: str, bandwidth_hz: int, squelch_db: float) -> None:
        mode_u = demod_mode.upper()
        changed = mode_u != self.demod_mode or int(bandwidth_hz) != self.bandwidth_hz
        self.demod_mode = mode_u
        self.bandwidth_hz = int(bandwidth_hz)
        self.squelch_db = float(squelch_db)
        if changed:
            self._rebuild_channel_filter()

    def process_uint8_iq(self, raw_bytes: bytes) -> tuple[bytes, float, List[float], Optional[Dict[str, Any]]]:
        u8 = np.frombuffer(raw_bytes, dtype=np.uint8).astype(np.float32)
        if u8.size < 4:
            return b"", -90.0, [0.0] * 24, None

        iq = ((u8[0::2] - 127.5) + 1j * (u8[1::2] - 127.5)) / 128.0
        iq -= np.mean(iq)

        # 1. Waterfall FFT (averaged across up to 4 segments for smooth trace)
        wf_frame: Optional[Dict[str, Any]] = None
        self._frame_counter += 1
        emit_wf = (not self.eco_mode) or (self._frame_counter % 2 == 0)
        if emit_wf and iq.size >= self.fft_size:
            n_segs = min(4, iq.size // self.fft_size)
            segs = iq[: n_segs * self.fft_size].reshape(n_segs, self.fft_size) * self._window
            spec = np.fft.fftshift(np.fft.fft(segs, axis=1), axes=1) / self._window_norm
            pwr_db = 10.0 * np.log10(np.mean(np.abs(spec) ** 2, axis=0) + 1e-12)
            # Map [-75, -5] dBFS -> uint8 [0..255]
            norm = np.clip((pwr_db + 75.0) / 70.0 * 255.0, 0.0, 255.0).astype(np.uint8)
            wf_frame = {
                "type": "waterfall",
                "center_hz": self.center_hz,
                "span_hz": self.iq_rate,
                "bandwidth_hz": self.bandwidth_hz,
                "min_db": -75,
                "max_db": -5,
                "bins": norm.tolist(),
            }

        # 2. Downconvert to 256 kHz base IQ
        if self.iq_rate == 1_024_000:
            iq_256, self._zi_stage1 = signal.sosfilt(self._sos_stage1, iq.astype(np.complex128), zi=self._zi_stage1)
            iq_256 = iq_256[::4]
        else:
            iq_256 = iq.astype(np.complex128)

        # 3. Demodulate selected mode
        if self.demod_mode == "WFM":
            chan_db = 10.0 * math.log10(float(np.mean(np.abs(iq_256) ** 2)) + 1e-12)
            z = np.concatenate(([self._prev_wfm_iq], iq_256))
            self._prev_wfm_iq = iq_256[-1]
            demod = np.angle(z[1:] * np.conj(z[:-1])) * 0.55
            demod, self._deemp_zi = signal.lfilter(self._deemp_b, self._deemp_a, demod, zi=self._deemp_zi)
            demod, self._zi_wfm_audio = signal.sosfilt(self._sos_wfm_audio, demod, zi=self._zi_wfm_audio)
            if self.eco_mode:
                audio = signal.resample_poly(demod, 3, 32)
            else:
                audio = signal.resample_poly(demod, 3, 16)
            if self.squelch_db > -85.0 and chan_db < self.squelch_db:
                audio = audio * 0.0
        else:
            # Narrowband modes: decimate 256k -> 32k
            iq_32, self._zi_stage2 = signal.sosfilt(self._sos_stage2, iq_256, zi=self._zi_stage2)
            iq_32 = iq_32[::8]
            iq_32, self._zi_nb_iq = signal.sosfilt(self._sos_nb_iq, iq_32, zi=self._zi_nb_iq)
            chan_db = 10.0 * math.log10(float(np.mean(np.abs(iq_32) ** 2)) + 1e-12)

            if self.demod_mode == "AM":
                env = np.abs(iq_32)
                env, self._zi_hp_32k = signal.sosfilt(self._hp_32k, env, zi=self._zi_hp_32k)
                # Simple AGC normalization for AM voice
                agc = 0.25 / max(0.02, float(np.sqrt(np.mean(env * env) + 1e-9)))
                demod = env * min(12.0, agc)
            elif self.demod_mode in ("USB", "LSB"):
                # Weaver/analytic sideband shift by +/- 1.5 kHz so zero-IF maps cleanly to audio
                n = iq_32.size
                bfo_hz = 1500.0 if self.demod_mode == "USB" else -1500.0
                phases = self._bfo_phase + 2.0 * math.pi * bfo_hz * np.arange(n) / 32_000.0
                self._bfo_phase = float((phases[-1] + 2.0 * math.pi * bfo_hz / 32_000.0) % (2.0 * math.pi))
                shifted = np.real(iq_32 * np.exp(1j * phases))
                demod, self._zi_ssb_real = signal.sosfilt(self._sos_ssb_real, shifted, zi=self._zi_ssb_real)
                agc = 0.25 / max(0.01, float(np.sqrt(np.mean(demod * demod) + 1e-9)))
                demod = demod * min(16.0, agc)
            else:
                # NFM
                z = np.concatenate(([self._prev_nfm_iq], iq_32))
                self._prev_nfm_iq = iq_32[-1]
                demod = np.angle(z[1:] * np.conj(z[:-1])) * 0.45
                demod, self._zi_hp_32k = signal.sosfilt(self._hp_32k, demod, zi=self._zi_hp_32k)

            if self.squelch_db > -85.0 and chan_db < self.squelch_db:
                demod = demod * 0.0

            if self.eco_mode:
                audio = signal.resample_poly(demod, 3, 4)  # 32k -> 24k
            else:
                audio = signal.resample_poly(demod, 3, 2)  # 32k -> 48k

        # Soft limiter + RMS/spectrum telemetry
        audio = np.tanh(audio)
        rms = float(np.sqrt(np.mean(audio * audio) + 1e-12))
        rms_db = max(-90.0, min(0.0, 20.0 * math.log10(rms + 1e-12)))

        n_fft = min(512, audio.size)
        bars: List[float] = [0.0] * 24
        if n_fft >= 32:
            win = np.hanning(n_fft)
            mag = np.abs(np.fft.rfft(audio[-n_fft:] * win)) / (n_fft * 0.5)
            freqs = np.fft.rfftfreq(n_fft, d=1.0 / self.audio_rate)
            edges = np.geomspace(80.0, min(11500.0, self.audio_rate * 0.48), 25)
            bars = []
            for idx in range(24):
                mask = (freqs >= edges[idx]) & (freqs < edges[idx + 1])
                val = float(np.max(mag[mask])) if np.any(mask) else 0.0
                db = 20.0 * math.log10(val + 1e-6)
                bars.append(round(max(0.0, min(1.0, (db + 65.0) / 55.0)), 3))

        pcm = np.clip(audio * 32767.0, -32768.0, 32767.0).astype(np.int16).tobytes()
        return pcm, round(rms_db, 1), bars, wf_frame


class RadioService:
    """Streams live demodulated audio + RF waterfall from rtl_sdr IQ."""

    def __init__(self, on_error: Callable[[str], None]) -> None:
        self._on_error = on_error
        self._proc: Optional[asyncio.subprocess.Process] = None
        self._iq_task: Optional[asyncio.Task[None]] = None
        self._stderr_task: Optional[asyncio.Task[None]] = None
        self._bin_listeners: Set[AudioBinaryListener] = set()
        self._meta_listeners: Set[AudioMetaListener] = set()
        self._wf_listeners: Set[WaterfallListener] = set()
        self._running: bool = False
        self._engine: Optional[IqDspEngine] = None
        self._last_meta_ts: float = 0.0
        self.measured_fm_db: Dict[int, float] = {}

    def subscribe(self, on_binary: AudioBinaryListener, on_meta: AudioMetaListener) -> None:
        self._bin_listeners.add(on_binary)
        self._meta_listeners.add(on_meta)

    def unsubscribe(self, on_binary: AudioBinaryListener, on_meta: AudioMetaListener) -> None:
        self._bin_listeners.discard(on_binary)
        self._meta_listeners.discard(on_meta)

    def subscribe_waterfall(self, listener: WaterfallListener) -> None:
        self._wf_listeners.add(listener)

    def unsubscribe_waterfall(self, listener: WaterfallListener) -> None:
        self._wf_listeners.discard(listener)

    def update_live_demod(self, demod_mode: str, bandwidth_hz: int, squelch_db: float) -> bool:
        """Update demodulator parameters in place without restarting rtl_sdr."""
        if self._running and self._engine is not None:
            self._engine.update_demod_params(demod_mode, bandwidth_hz, squelch_db)
            return True
        return False

    async def start(
        self,
        frequency_hz: int,
        demod_mode: str,
        bandwidth_hz: int,
        gain_db: float,
        squelch_db: float,
        bias_t: bool = False,
        eco_mode: bool = False,
    ) -> int:
        await self.stop()
        if not RTL_SDR_BIN.exists():
            raise RuntimeError(f"rtl_sdr binary missing at {RTL_SDR_BIN}")

        if frequency_hz < 500_000 or frequency_hz > 1_766_000_000:
            raise ValueError("Frequency outside RTL-SDR Blog V4L range (0.500 – 1766.000 MHz)")

        if bias_t:
            set_bias_t_hardware(True)
        self._engine = IqDspEngine(
            center_hz=frequency_hz,
            demod_mode=demod_mode,
            bandwidth_hz=bandwidth_hz,
            squelch_db=squelch_db,
            eco_mode=eco_mode,
        )
        cmd = build_rtl_sdr_iq_args(
            frequency_hz=frequency_hz,
            iq_rate=self._engine.iq_rate,
            gain_db=gain_db,
        )

        self._proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=get_subprocess_env(),
        )
        self._running = True
        self._iq_task = asyncio.create_task(self._stream_iq())
        self._stderr_task = asyncio.create_task(self._watch_stderr())
        return self._engine.iq_rate

    async def _stream_iq(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None and self._engine is not None
        chunk_bytes = self._engine.block_iq_samples * 2
        loop = asyncio.get_running_loop()

        while self._running:
            try:
                raw = await self._proc.stdout.readexactly(chunk_bytes)
            except asyncio.IncompleteReadError:
                break
            except Exception:
                break

            pcm, rms_db, spectrum, wf_frame = self._engine.process_uint8_iq(raw)

            if pcm and self._bin_listeners:
                dead_bin = []
                for listener in list(self._bin_listeners):
                    try:
                        await listener(pcm)
                    except Exception:
                        dead_bin.append(listener)
                for d in dead_bin:
                    self._bin_listeners.discard(d)

            if wf_frame is not None and self._wf_listeners:
                dead_wf = []
                for listener in list(self._wf_listeners):
                    try:
                        await listener(wf_frame)
                    except Exception:
                        dead_wf.append(listener)
                for d in dead_wf:
                    self._wf_listeners.discard(d)

            now = loop.time()
            if now - self._last_meta_ts >= 0.08:
                self._last_meta_ts = now
                meta = {
                    "type": "audio_meta",
                    "rms_db": rms_db,
                    "spectrum": spectrum,
                    "sample_rate": self._engine.audio_rate,
                }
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
                            "detaching kernel driver",
                            "failed to open",
                            "no supported",
                            "library error",
                        )
                    ):
                        self._on_error("\n".join(stderr_lines[-5:]))

        rc = await self._proc.wait()
        if rc != 0 and self._running:
            self._running = False
            msg = "\n".join(stderr_lines[-5:]) or f"rtl_sdr exited with code {rc}"
            self._on_error(msg)

    async def stop(self) -> None:
        self._running = False
        for task in (self._iq_task, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        self._iq_task = None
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

    async def scan_fm_band(self, target_freqs_hz: List[int], gain_db: float, bias_t: bool = False) -> Dict[int, float]:
        """Sweep 87.5–108.0 MHz in 2.4 MS/s hops to measure real dBFS at every HK/PRD FM frequency."""
        if not RTL_SDR_BIN.exists():
            raise RuntimeError(f"rtl_sdr binary missing at {RTL_SDR_BIN}")

        if bias_t:
            set_bias_t_hardware(True)
        # 10 center frequencies covering 87.5..108.5 MHz at 2.4 MS/s (usable +/- 1.05 MHz each)
        centers = [88_500_000, 90_600_000, 92_700_000, 94_800_000, 96_900_000, 99_000_000, 101_100_000, 103_200_000, 105_300_000, 107_400_000]
        results: Dict[int, float] = {}
        env = get_subprocess_env()
        n_fft = 4096
        win = np.hanning(n_fft).astype(np.float32)
        win_norm = float(np.sum(win))

        for center in centers:
            # Capture 130000 samples (avoid exact multiple of 131072 bug in rtl_sdr.c!)
            proc = await asyncio.create_subprocess_exec(
                str(RTL_SDR_BIN),
                "-f",
                str(center),
                "-s",
                "2400000",
                "-g",
                f"{gain_db:.1f}",
                "-n",
                "130000",
                "-",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
            )
            try:
                stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=4.0)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
                continue

            if proc.returncode != 0 or len(stdout_b) < n_fft * 2:
                err_txt = stderr_b.decode("utf-8", errors="replace").strip()
                if err_txt:
                    raise RuntimeError(err_txt)
                continue

            u8 = np.frombuffer(stdout_b[: n_fft * 2 * 8], dtype=np.uint8).astype(np.float32)
            iq = ((u8[0::2] - 127.5) + 1j * (u8[1::2] - 127.5)) / 128.0
            iq -= np.mean(iq)
            n_segs = iq.size // n_fft
            if n_segs < 1:
                continue
            segs = iq[: n_segs * n_fft].reshape(n_segs, n_fft) * win
            spec = np.fft.fftshift(np.fft.fft(segs, axis=1), axes=1) / win_norm
            pwr_db = 10.0 * np.log10(np.mean(np.abs(spec) ** 2, axis=0) + 1e-12)
            freqs = center + np.fft.fftshift(np.fft.fftfreq(n_fft, d=1.0 / 2_400_000.0))

            for f_hz in target_freqs_hz:
                offset = abs(f_hz - center)
                if offset <= 1_050_000:
                    mask = np.abs(freqs - f_hz) <= 95_000
                    if np.any(mask):
                        peak_db = float(np.max(pwr_db[mask]))
                        prev = results.get(f_hz)
                        if prev is None or peak_db > prev:
                            results[f_hz] = round(peak_db, 1)

        self.measured_fm_db = results
        return results
