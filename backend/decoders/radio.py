"""Radio & ATC live audio decoder (rtl_fm + stateful Python DSP)."""

from __future__ import annotations

import math
from typing import List, Tuple

import numpy as np
from scipy import signal

from ..config import DEFAULT_AUDIO_RATE, VENDOR_BIN

RTL_FM_BIN = VENDOR_BIN / "rtl_fm"
ALLOWED_RADIO_MODES = ("WFM", "NFM", "AM", "USB", "LSB")


def build_rtl_fm_cmd(
    freq_hz: int,
    mode: str,
    bandwidth_hz: int,
    gain_db: float,
    squelch: int = 0,
    bias_t: bool = False,
) -> Tuple[List[str], int]:
    """Build native rtl_fm command for V4L (direct sampling disabled; Bias-T off unless explicit)."""
    norm_mode = mode.upper()
    if norm_mode not in ALLOWED_RADIO_MODES:
        raise ValueError(f"Unsupported radio mode: {mode}")

    # Clamp frequency to V4L range (500 kHz - 1.766 GHz)
    clamped_freq = max(500_000, min(1_766_000_000, int(freq_hz)))
    clamped_gain = max(0.0, min(49.6, float(gain_db)))
    squelch_val = max(0, min(100, int(squelch)))
    rtl_squelch = 0 if squelch_val == 0 else squelch_val * 3

    if norm_mode == "WFM":
        demod_arg = "fm"
        rtl_rate = max(170_000, min(220_000, int(bandwidth_hz or 200_000)))
    elif norm_mode == "NFM":
        demod_arg = "fm"
        rtl_rate = max(8_000, min(50_000, int(bandwidth_hz or 12_500)))
    elif norm_mode == "AM":
        demod_arg = "am"
        rtl_rate = max(6_000, min(24_000, int(bandwidth_hz or 10_000)))
    elif norm_mode == "USB":
        demod_arg = "usb"
        rtl_rate = max(6_000, min(24_000, int(bandwidth_hz or 12_000)))
    else:  # LSB
        demod_arg = "lsb"
        rtl_rate = max(6_000, min(24_000, int(bandwidth_hz or 12_000)))

    cmd = [
        str(RTL_FM_BIN),
        "-f",
        str(clamped_freq),
        "-M",
        demod_arg,
        "-s",
        str(rtl_rate),
        "-r",
        str(DEFAULT_AUDIO_RATE),
        "-g",
        f"{clamped_gain:.1f}",
        "-l",
        str(rtl_squelch),
        "-F",
        "9",
    ]
    if bias_t:
        cmd.append("-T")
    # Direct sampling is never enabled on RTL-SDR Blog V4L; 28.8 MHz HF upconverter is automatic.
    return cmd, rtl_rate


class AudioDspPipeline:
    """Stateful post-demodulation filter (50us HK FM de-emphasis, AM DC-block, SSB voice filter)."""

    def __init__(self, mode: str, sample_rate: int = DEFAULT_AUDIO_RATE) -> None:
        self.mode = mode.upper()
        self.sample_rate = sample_rate
        self.sos = None
        self.zi = None
        self.b = None
        self.a = None

        if self.mode == "WFM":
            # Exact 50 us IIR de-emphasis for Hong Kong FM broadcast
            dt = 1.0 / float(sample_rate)
            tau = 50e-6
            alpha = dt / (tau + dt)
            self.b = np.array([alpha], dtype=np.float64)
            self.a = np.array([1.0, -(1.0 - alpha)], dtype=np.float64)
            self.zi = signal.lfilter_zi(self.b, self.a) * 0.0
        elif self.mode == "AM":
            # High-pass 180 Hz to strip AM carrier DC thump
            self.sos = signal.butter(2, 180.0, btype="highpass", fs=sample_rate, output="sos")
            self.zi = signal.sosfilt_zi(self.sos) * 0.0
        elif self.mode in ("USB", "LSB"):
            # Crisp HF/SSB voice passband (300 - 2800 Hz)
            self.sos = signal.butter(4, [300.0, 2800.0], btype="bandpass", fs=sample_rate, output="sos")
            self.zi = signal.sosfilt_zi(self.sos) * 0.0
        elif self.mode == "NFM":
            # Gentle 250 Hz - 4200 Hz voice filter for VHF Marine / NFM
            self.sos = signal.butter(2, [250.0, 4200.0], btype="bandpass", fs=sample_rate, output="sos")
            self.zi = signal.sosfilt_zi(self.sos) * 0.0

    def process_chunk(self, raw_pcm_bytes: bytes) -> Tuple[bytes, float, List[float]]:
        """Filter int16 PCM bytes and return (filtered_int16_bytes, rms_dbfs, 24_spectrum_bins)."""
        if not raw_pcm_bytes:
            return b"", -90.0, [0.0] * 24

        samples = np.frombuffer(raw_pcm_bytes, dtype=np.int16).astype(np.float64)
        if samples.size == 0:
            return b"", -90.0, [0.0] * 24

        if self.b is not None and self.a is not None:
            filtered, self.zi = signal.lfilter(self.b, self.a, samples, zi=self.zi)
        elif self.sos is not None:
            filtered, self.zi = signal.sosfilt(self.sos, samples, zi=self.zi)
        else:
            filtered = samples

        # Soft safety clip to int16 range
        clipped = np.clip(filtered, -32767.0, 32767.0).astype(np.int16)

        norm = filtered / 32768.0
        rms = float(np.sqrt(np.mean(norm * norm) + 1e-12))
        dbfs = round(max(-80.0, min(0.0, 20.0 * math.log10(rms))), 1)

        # 24-bin log-magnitude spectrum (0..6 kHz voice/FM audio band)
        bins = self._compute_spectrum(norm)
        return clipped.tobytes(), dbfs, bins

    def _compute_spectrum(self, norm: np.ndarray) -> List[float]:
        n = min(norm.size, 1024)
        if n < 64:
            return [0.0] * 24
        seg = norm[-n:] * np.hanning(n)
        spec = np.abs(np.fft.rfft(seg))
        freqs = np.fft.rfftfreq(n, d=1.0 / self.sample_rate)
        # Focus 0 - 6000 Hz across 24 evenly spaced bands
        out: List[float] = []
        edges = np.linspace(80.0, 6000.0, 25)
        for i in range(24):
            mask = (freqs >= edges[i]) & (freqs < edges[i + 1])
            val = float(np.mean(spec[mask])) if np.any(mask) else 0.0
            db = 20.0 * math.log10(val / max(n * 0.25, 1.0) + 1e-6)
            scaled = max(0.0, min(1.0, (db + 72.0) / 60.0))
            out.append(round(scaled, 3))
        return out
