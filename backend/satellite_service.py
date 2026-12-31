"""Real-time Weather & Imaging Satellite Decoder Service for RTL-SDR Blog V4L.

Supports:
- NOAA APT (137.100 / 137.620 / 137.9125 MHz): Live FM -> 2400 Hz AM envelope ->
  4160 Hz resampling -> Sync A/B correlation -> 4 enhancement palettes (MSA False Color,
  Thermal IR, Raw A+B, Visible) with progressive live preview.
- ISS SSTV (145.800 MHz): Live FM -> instantaneous frequency discriminator ->
  automatic VIS header detection (PD120 640x496 & Robot36 320x240) -> live RGB photos.
- METEOR-M2 3 / M2 4 LRPT (137.900 MHz): Live SatDump subprocess integration when
  `satdump` is installed, or native rtl_sdr waterfall + QPSK SNR monitor + IQ capture.
- WAV File Decoder & Synthetic Test Pass: Decode uploaded .wav recordings (APT or SSTV)
  or run a built-in synthetic test pass to verify the end-to-end imaging pipeline.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import math
import shutil
import struct
import time
import uuid
import wave
import zlib
from pathlib import Path
from typing import Any, Callable, Coroutine, Dict, List, Optional, Set, Tuple

import numpy as np
from scipy import signal

from backend.config import DATA_DIR, RTL_SDR_BIN, get_subprocess_env
from backend.satellite_passes import SATELLITE_BY_ID, SATELLITE_PRESETS, TleManager

SatListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]
WaterfallListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]

SATELLITE_DIR = DATA_DIR / "satellites"
APT_LINE_PIXELS = 2080
APT_SAMPLE_RATE = 4160  # 2 lines/sec * 2080 pixels/line


# ---------------------------------------------------------------------------
# Zero-dependency PNG encoder (stdlib zlib + struct)
# ---------------------------------------------------------------------------


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def encode_png_rgb(rgb: np.ndarray) -> bytes:
    """Encode an (H, W, 3) uint8 numpy array into a valid lossless PNG."""
    arr = np.ascontiguousarray(rgb, dtype=np.uint8)
    h, w, c = arr.shape
    assert c == 3
    # Prepend filter byte 0 to every row
    raw = np.empty((h, w * 3 + 1), dtype=np.uint8)
    raw[:, 0] = 0
    raw[:, 1:] = arr.reshape(h, w * 3)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    idat = zlib.compress(raw.tobytes(), level=6)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )


def encode_png_gray(gray: np.ndarray) -> bytes:
    """Encode an (H, W) uint8 numpy array into a valid lossless grayscale PNG."""
    arr = np.ascontiguousarray(gray, dtype=np.uint8)
    h, w = arr.shape
    raw = np.empty((h, w + 1), dtype=np.uint8)
    raw[:, 0] = 0
    raw[:, 1:] = arr
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)
    idat = zlib.compress(raw.tobytes(), level=6)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )


# ---------------------------------------------------------------------------
# NOAA APT Real-Time & Offline Decoder
# ---------------------------------------------------------------------------


def _build_apt_sync_a() -> np.ndarray:
    """Standard 39-pixel APT Sync A pattern: 4 black, 7 cycles of 1040 Hz (2 white, 2 black), 7 black."""
    pat = [0, 0, 0, 0]
    for _ in range(7):
        pat.extend([1, 1, 0, 0])
    pat.extend([0, 0, 0, 0, 0, 0, 0])
    arr = np.array(pat, dtype=np.float32)
    arr -= float(np.mean(arr))
    norm = float(np.linalg.norm(arr))
    return arr / (norm + 1e-9)


APT_SYNC_A = _build_apt_sync_a()


def _normalize_uint8(arr: np.ndarray, low_pct: float = 2.0, high_pct: float = 98.0) -> np.ndarray:
    if arr.size == 0:
        return np.zeros_like(arr, dtype=np.uint8)
    lo = float(np.percentile(arr, low_pct))
    hi = float(np.percentile(arr, high_pct))
    if hi - lo < 1e-6:
        return np.clip(arr * 255.0, 0, 255).astype(np.uint8)
    scaled = (arr - lo) / (hi - lo) * 255.0
    return np.clip(scaled, 0, 255).astype(np.uint8)


def _thermal_lut(ir_u8: np.ndarray) -> np.ndarray:
    """Meteorological thermal IR color lookup table (cold bright clouds -> yellow/red/white)."""
    # Keypoints: (val, R, G, B)
    x = np.array([0, 45, 95, 145, 185, 215, 238, 255], dtype=np.float32)
    r = np.array([10, 18, 24, 52, 230, 245, 225, 255], dtype=np.float32)
    g = np.array([18, 48, 120, 188, 215, 118, 42, 245], dtype=np.float32)
    b = np.array([56, 125, 178, 120, 52, 34, 62, 255], dtype=np.float32)
    vf = ir_u8.astype(np.float32)
    out = np.empty((*ir_u8.shape, 3), dtype=np.uint8)
    out[..., 0] = np.interp(vf, x, r).astype(np.uint8)
    out[..., 1] = np.interp(vf, x, g).astype(np.uint8)
    out[..., 2] = np.interp(vf, x, b).astype(np.uint8)
    return out


def render_apt_image(lines: np.ndarray, enhancement: str = "msa", max_width: int = 1040) -> bytes:
    """Render accumulated (N, 2080) float32 APT scanlines into a PNG in the chosen enhancement."""
    if lines.ndim != 2 or lines.shape[0] == 0:
        return encode_png_rgb(np.zeros((16, 16, 3), dtype=np.uint8))

    enh = (enhancement or "msa").lower()
    if enh == "raw":
        img = _normalize_uint8(lines)
        if img.shape[1] > max_width:
            img = img[:, ::2]
        return encode_png_gray(img)

    # APT line layout:
    # 0..38: Sync A, 39..85: Space A, 86..994: Image A (909 px), 995..1039: Telemetry A
    # 1040..1078: Sync B, 1079..1125: Space B, 1126..2034: Image B (909 px), 2035..2079: Telemetry B
    ch_a = _normalize_uint8(lines[:, 86:995])
    ch_b = _normalize_uint8(lines[:, 1126:2035])

    if enh == "visible":
        return encode_png_gray(ch_a)

    if enh == "thermal":
        rgb = _thermal_lut(ch_b)
        return encode_png_rgb(rgb)

    # Default: "msa" (Multispectral False Color combining Visible Ch A + Thermal IR Ch B)
    vis = ch_a.astype(np.float32) / 255.0
    ir = ch_b.astype(np.float32) / 255.0
    # Bright/cold pixels -> clouds (white)
    cloud = np.clip((vis * 0.55 + ir * 0.65 - 0.52) / 0.38, 0.0, 1.0)
    # Dark visible + warm IR -> ocean; moderate visible + warm IR -> land/vegetation
    land = np.clip((vis - 0.16) / 0.34, 0.0, 1.0) * (1.0 - cloud)
    sea = (1.0 - land) * (1.0 - cloud)

    r_f = sea * (0.06 + 0.08 * vis) + land * (0.18 + 0.42 * vis) + cloud * (0.86 + 0.14 * vis)
    g_f = sea * (0.16 + 0.18 * vis) + land * (0.34 + 0.38 * vis) + cloud * (0.88 + 0.12 * vis)
    b_f = sea * (0.36 + 0.28 * vis) + land * (0.18 + 0.20 * vis) + cloud * (0.91 + 0.09 * vis)

    rgb = np.stack(
        [
            np.clip(r_f * 255.0, 0, 255).astype(np.uint8),
            np.clip(g_f * 255.0, 0, 255).astype(np.uint8),
            np.clip(b_f * 255.0, 0, 255).astype(np.uint8),
        ],
        axis=-1,
    )
    return encode_png_rgb(rgb)


class AptLineDecoder:
    """Incremental 2400 Hz AM subcarrier -> 4160 Hz Sync-A locked APT line decoder."""

    def __init__(self, input_rate: int = 20800) -> None:
        self.input_rate = int(input_rate)
        self._phase: float = 0.0
        # 2400 Hz quadrature mixer + 1400 Hz lowpass
        self._lpf_sos = signal.butter(4, min(1450.0, input_rate * 0.42), btype="low", fs=input_rate, output="sos")
        self._zi_i = signal.sosfilt_zi(self._lpf_sos) * 0.0
        self._zi_q = signal.sosfilt_zi(self._lpf_sos) * 0.0
        self._frac_pos: float = 0.0
        self._step: float = float(input_rate) / float(APT_SAMPLE_RATE)
        self._env_buf = np.empty(0, dtype=np.float32)
        self.lines: List[np.ndarray] = []
        self.sync_score: float = 0.0
        self.sync_locked: bool = False
        self._last_sync_idx: Optional[int] = None

    def reset(self) -> None:
        self._phase = 0.0
        self._zi_i = signal.sosfilt_zi(self._lpf_sos) * 0.0
        self._zi_q = signal.sosfilt_zi(self._lpf_sos) * 0.0
        self._frac_pos = 0.0
        self._env_buf = np.empty(0, dtype=np.float32)
        self.lines.clear()
        self.sync_score = 0.0
        self.sync_locked = False
        self._last_sync_idx = None

    def push_audio(self, audio: np.ndarray) -> int:
        """Feed FM-demodulated audio samples; returns number of newly decoded scanlines."""
        if audio.size < 16:
            return 0
        x = audio.astype(np.float32, copy=False)
        n = x.size
        idx = np.arange(n, dtype=np.float64)
        ang = self._phase + 2.0 * math.pi * 2400.0 * idx / float(self.input_rate)
        self._phase = float((ang[-1] + 2.0 * math.pi * 2400.0 / float(self.input_rate)) % (2.0 * math.pi))

        mix_i = x * np.cos(ang).astype(np.float32)
        mix_q = x * np.sin(ang).astype(np.float32)
        fi, self._zi_i = signal.sosfilt(self._lpf_sos, mix_i, zi=self._zi_i)
        fq, self._zi_q = signal.sosfilt(self._lpf_sos, mix_q, zi=self._zi_q)
        env = (2.0 * np.hypot(fi, fq)).astype(np.float32)

        # Linearly resample envelope to 4160 Hz
        out_positions = np.arange(self._frac_pos, n - 1, self._step, dtype=np.float64)
        if out_positions.size > 0:
            i0 = out_positions.astype(np.int64)
            frac = (out_positions - i0).astype(np.float32)
            resampled = env[i0] * (1.0 - frac) + env[i0 + 1] * frac
            self._frac_pos = float(out_positions[-1] + self._step - n)
            if self._frac_pos < 0.0:
                self._frac_pos = 0.0
            self._env_buf = np.concatenate([self._env_buf, resampled])
        else:
            self._frac_pos = max(0.0, self._frac_pos - n)

        added = 0
        # Process complete lines with Sync A alignment
        while self._env_buf.size >= APT_LINE_PIXELS + 120:
            if not self.sync_locked:
                # Search across first full line + margin for strongest Sync A correlation
                search_len = min(self._env_buf.size - APT_SYNC_A.size, APT_LINE_PIXELS + 80)
                seg = self._env_buf[: search_len + APT_SYNC_A.size]
                best_idx, best_corr = self._find_sync(seg, 0, search_len)
                self.sync_score = round(float(best_corr), 3)
                if best_corr >= 0.42:
                    self.sync_locked = True
                    # Trim buffer to start right at Sync A
                    self._env_buf = self._env_buf[best_idx:]
                    if self._env_buf.size < APT_LINE_PIXELS:
                        break
                else:
                    # Emit unaligned line so user still sees live scrolling signal while tuning
                    line = self._env_buf[:APT_LINE_PIXELS].copy()
                    self.lines.append(line)
                    self._env_buf = self._env_buf[APT_LINE_PIXELS:]
                    added += 1
                    continue

            # Locked mode: fine-track Sync A within ±24 px around nominal 0
            fine_offset, fine_corr = self._find_sync(self._env_buf[: APT_SYNC_A.size + 48], 0, 48)
            self.sync_score = round(float(0.6 * self.sync_score + 0.4 * fine_corr), 3)
            if fine_corr >= 0.35 and fine_offset <= 24:
                start = fine_offset
            else:
                start = 0
                if self.sync_score < 0.22:
                    self.sync_locked = False

            if self._env_buf.size < start + APT_LINE_PIXELS:
                break
            line = self._env_buf[start : start + APT_LINE_PIXELS].copy()
            self.lines.append(line)
            self._env_buf = self._env_buf[start + APT_LINE_PIXELS :]
            added += 1

        # Cap in-memory lines to ~2200 (~18 min full horizon-to-horizon pass)
        if len(self.lines) > 2200:
            self.lines = self.lines[-2200:]
        return added

    @staticmethod
    def _find_sync(buf: np.ndarray, start: int, end: int) -> Tuple[int, float]:
        plen = APT_SYNC_A.size
        if end <= start or buf.size < end + plen:
            return start, 0.0
        # Vectorized normalized cross-correlation
        sub = buf[start : end + plen - 1].astype(np.float32)
        corr = np.correlate(sub, APT_SYNC_A, mode="valid")
        # Local window energy for normalization
        sq = sub * sub
        csum = np.concatenate(([0.0], np.cumsum(sq, dtype=np.float64)))
        win_sum = np.concatenate(([0.0], np.cumsum(sub, dtype=np.float64)))
        e_sq = csum[plen:] - csum[:-plen]
        mean = (win_sum[plen:] - win_sum[:-plen]) / float(plen)
        var = np.maximum(1e-8, e_sq - float(plen) * mean * mean)
        norm_corr = corr / np.sqrt(var)
        best_rel = int(np.argmax(norm_corr))
        return start + best_rel, float(norm_corr[best_rel])

    def get_lines_array(self) -> np.ndarray:
        if not self.lines:
            return np.empty((0, APT_LINE_PIXELS), dtype=np.float32)
        return np.vstack(self.lines)


# ---------------------------------------------------------------------------
# ISS SSTV Real-Time & Offline Decoder (PD120 & Robot36)
# ---------------------------------------------------------------------------


SSTV_MODES = {
    95: {"name": "PD120", "width": 640, "height": 496},
    96: {"name": "PD180", "width": 640, "height": 496},
    8: {"name": "Robot36", "width": 320, "height": 240},
    44: {"name": "Martin M1", "width": 320, "height": 256},
    60: {"name": "Scottie S1", "width": 320, "height": 256},
}


class SstvDecoder:
    """Real-time & offline ISS/Ham SSTV decoder (PD120, PD180, Robot36, Martin M1, Scottie S1)."""

    def __init__(self, sample_rate: int = 12000) -> None:
        self.sample_rate = int(sample_rate)
        self._freq_buf = np.empty(0, dtype=np.float32)
        self._bpf_sos = signal.butter(4, [950.0, 2600.0], btype="bandpass", fs=sample_rate, output="sos")
        self._zi = signal.sosfilt_zi(self._bpf_sos) * 0.0
        self.active_vis: Optional[int] = None
        self.mode_name: str = "Scanning VIS..."
        self.width: int = 640
        self.height: int = 496
        self.current_row: int = 0
        self.image: Optional[np.ndarray] = None
        self.completed_images: List[Tuple[str, np.ndarray]] = []
        self._cursor: float = 0.0

    def reset(self) -> None:
        self._freq_buf = np.empty(0, dtype=np.float32)
        self._zi = signal.sosfilt_zi(self._bpf_sos) * 0.0
        self.active_vis = None
        self.mode_name = "Scanning VIS..."
        self.current_row = 0
        self.image = None
        self._cursor = 0.0

    @staticmethod
    def _freq_to_luma(f: np.ndarray) -> np.ndarray:
        return np.clip((f - 1500.0) / 800.0 * 255.0, 0.0, 255.0)

    @staticmethod
    def _ycbcr_to_rgb(y: np.ndarray, cr: np.ndarray, cb: np.ndarray) -> np.ndarray:
        yf = y.astype(np.float32)
        crf = cr.astype(np.float32) - 128.0
        cbf = cb.astype(np.float32) - 128.0
        r = np.clip(yf + 1.402 * crf, 0.0, 255.0).astype(np.uint8)
        g = np.clip(yf - 0.344136 * cbf - 0.714136 * crf, 0.0, 255.0).astype(np.uint8)
        b = np.clip(yf + 1.772 * cbf, 0.0, 255.0).astype(np.uint8)
        return np.stack([r, g, b], axis=-1)

    def push_audio(self, audio: np.ndarray) -> int:
        """Feed FM-demodulated audio; returns number of newly decoded image rows."""
        if audio.size < 32:
            return 0
        filt, self._zi = signal.sosfilt(self._bpf_sos, audio.astype(np.float32, copy=False), zi=self._zi)
        analytic = signal.hilbert(filt)
        dphase = np.angle(analytic[1:] * np.conj(analytic[:-1]))
        inst_freq = (dphase * (self.sample_rate / (2.0 * math.pi))).astype(np.float32)
        # Light smoothing (~1.2 ms) to suppress FM noise spikes
        win = max(3, int(round(self.sample_rate * 0.0012)))
        kernel = np.ones(win, dtype=np.float32) / float(win)
        inst_freq = np.convolve(inst_freq, kernel, mode="same")
        self._freq_buf = np.concatenate([self._freq_buf, inst_freq])

        rows_added = 0
        if self.active_vis is None:
            found = self._search_vis()
            if not found:
                # Keep at most 2 seconds of audio while hunting for VIS header
                max_keep = self.sample_rate * 2
                if self._freq_buf.size > max_keep:
                    self._freq_buf = self._freq_buf[-max_keep:]
                return 0

        if self.active_vis == 95:
            rows_added = self._decode_pd_lines(seg_s=0.1216)
        elif self.active_vis == 96:
            rows_added = self._decode_pd_lines(seg_s=0.18304)
        elif self.active_vis == 8:
            rows_added = self._decode_robot36_lines()
        elif self.active_vis == 44:
            rows_added = self._decode_martin_m1_lines()
        elif self.active_vis == 60:
            rows_added = self._decode_scottie_s1_lines()
        return rows_added

    def _search_vis(self) -> bool:
        """Detect SSTV VIS header (1900 Hz leader -> 1200 Hz break -> 1900 Hz -> 1200 Hz start + 8 bits)."""
        fs = float(self.sample_rate)
        min_needed = int(fs * 0.65)
        if self._freq_buf.size < min_needed:
            return False

        # Look for 1200 Hz VIS start bit preceded by 1900 Hz leader
        step = max(1, int(fs * 0.005))
        leader_len = int(fs * 0.12)
        bit_len = int(fs * 0.030)
        total_bits_len = int(fs * 0.30)  # start(30ms) + 8 bits(240ms) + stop(30ms)

        limit = self._freq_buf.size - total_bits_len - 4
        for pos in range(leader_len, max(leader_len, limit), step):
            # Check ~1900 Hz leader right before pos
            pre = self._freq_buf[pos - leader_len : pos]
            if not (1800.0 <= float(np.median(pre)) <= 2000.0):
                continue
            # Check ~1200 Hz start bit at pos..pos+bit_len
            start_bit = self._freq_buf[pos : pos + bit_len]
            if not (1110.0 <= float(np.median(start_bit)) <= 1290.0):
                continue
            # Refine start edge within ±step
            edge = pos
            while edge > leader_len and self._freq_buf[edge - 1] < 1500.0:
                edge -= 1

            if edge + total_bits_len >= self._freq_buf.size:
                return False

            # Decode 7 data bits + 1 even-parity bit (LSB first: 1100 Hz = 1, 1300 Hz = 0)
            bits = []
            valid = True
            for b_idx in range(8):
                b_start = edge + int(round((b_idx + 1) * fs * 0.030))
                b_end = b_start + bit_len
                # Sample middle 60% of each 30ms bit
                margin = max(1, bit_len // 5)
                med = float(np.median(self._freq_buf[b_start + margin : b_end - margin]))
                if 1030.0 <= med <= 1190.0:
                    bits.append(1)
                elif 1210.0 <= med <= 1390.0:
                    bits.append(0)
                else:
                    valid = False
                    break
            if not valid:
                continue

            # Check stop bit (~1200 Hz)
            stop_start = edge + int(round(9 * fs * 0.030))
            stop_med = float(np.median(self._freq_buf[stop_start : stop_start + bit_len]))
            if not (1110.0 <= stop_med <= 1290.0):
                continue

            vis_code = sum(bit << i for i, bit in enumerate(bits[:7]))
            parity_ok = (sum(bits[:7]) % 2) == bits[7]
            if parity_ok and vis_code in SSTV_MODES:
                spec = SSTV_MODES[vis_code]
                self.active_vis = vis_code
                self.mode_name = spec["name"]
                self.width = spec["width"]
                self.height = spec["height"]
                self.current_row = 0
                self.image = np.zeros((self.height, self.width, 3), dtype=np.uint8)
                # Advance buffer right past stop bit
                after_stop = edge + int(round(10 * fs * 0.030))
                self._freq_buf = self._freq_buf[after_stop:]
                self._cursor = 0.0
                return True
        return False

    def _sample_segment(self, start_f: float, dur_s: float, num_px: int) -> np.ndarray:
        fs = float(self.sample_rate)
        positions = start_f + (np.arange(num_px, dtype=np.float64) + 0.5) * (dur_s * fs / float(num_px))
        idx = np.clip(np.round(positions).astype(np.int64), 0, self._freq_buf.size - 1)
        return self._freq_to_luma(self._freq_buf[idx])

    def _decode_pd_lines(self, seg_s: float = 0.1216) -> int:
        """PD120 (seg=121.6ms) / PD180 (seg=183.04ms): 20ms sync + 2.08ms porch + 4*seg (Y0,Cr,Cb,Y1) -> 2 rows/line."""
        fs = float(self.sample_rate)
        line_s = 0.020 + 0.00208 + 4.0 * seg_s
        line_samples = line_s * fs
        added = 0

        while self.image is not None and self.current_row + 1 < self.height:
            if self._cursor + line_samples + 4 >= self._freq_buf.size:
                break
            t0 = self._cursor + (0.020 + 0.00208) * fs
            y0 = self._sample_segment(t0, seg_s, 640)
            cr = self._sample_segment(t0 + seg_s * fs, seg_s, 640)
            cb = self._sample_segment(t0 + 2.0 * seg_s * fs, seg_s, 640)
            y1 = self._sample_segment(t0 + 3.0 * seg_s * fs, seg_s, 640)

            self.image[self.current_row] = self._ycbcr_to_rgb(y0, cr, cb)
            self.image[self.current_row + 1] = self._ycbcr_to_rgb(y1, cr, cb)
            self.current_row += 2
            self._cursor += line_samples
            added += 2

        consumed = int(self._cursor)
        if consumed > 0:
            self._freq_buf = self._freq_buf[consumed:]
            self._cursor -= consumed

        if self.image is not None and self.current_row >= self.height:
            self.completed_images.append((self.mode_name, self.image.copy()))
            self.active_vis = None
            self.mode_name = "Scanning VIS..."
        return added

    def _decode_martin_m1_lines(self) -> int:
        """Martin M1 (320x256): 4.862ms sync + 0.572ms sep + G/B/R (146.432ms each + 0.572ms sep)."""
        fs = float(self.sample_rate)
        sync_s = 0.004862
        sep_s = 0.000572
        ch_s = 0.146432
        line_s = sync_s + sep_s + 3.0 * (ch_s + sep_s)
        line_samples = line_s * fs
        added = 0

        while self.image is not None and self.current_row < self.height:
            if self._cursor + line_samples + 4 >= self._freq_buf.size:
                break
            t_g = self._cursor + (sync_s + sep_s) * fs
            t_b = t_g + (ch_s + sep_s) * fs
            t_r = t_b + (ch_s + sep_s) * fs
            g = self._sample_segment(t_g, ch_s, 320).astype(np.uint8)
            b = self._sample_segment(t_b, ch_s, 320).astype(np.uint8)
            r = self._sample_segment(t_r, ch_s, 320).astype(np.uint8)
            self.image[self.current_row] = np.stack([r, g, b], axis=-1)
            self.current_row += 1
            self._cursor += line_samples
            added += 1

        consumed = int(self._cursor)
        if consumed > 0:
            self._freq_buf = self._freq_buf[consumed:]
            self._cursor -= consumed

        if self.image is not None and self.current_row >= self.height:
            self.completed_images.append((self.mode_name, self.image.copy()))
            self.active_vis = None
            self.mode_name = "Scanning VIS..."
        return added

    def _decode_scottie_s1_lines(self) -> int:
        """Scottie S1 (320x256): 1.5ms sep + G(138.24ms) + 1.5ms sep + B(138.24ms) + 9ms sync + 1.5ms porch + R(138.24ms)."""
        fs = float(self.sample_rate)
        sep_s = 0.0015
        sync_s = 0.009
        ch_s = 0.13824
        line_s = sep_s + ch_s + sep_s + ch_s + sync_s + sep_s + ch_s
        line_samples = line_s * fs
        added = 0

        while self.image is not None and self.current_row < self.height:
            if self._cursor + line_samples + 4 >= self._freq_buf.size:
                break
            t_g = self._cursor + sep_s * fs
            t_b = t_g + (ch_s + sep_s) * fs
            t_r = t_b + (ch_s + sync_s + sep_s) * fs
            g = self._sample_segment(t_g, ch_s, 320).astype(np.uint8)
            b = self._sample_segment(t_b, ch_s, 320).astype(np.uint8)
            r = self._sample_segment(t_r, ch_s, 320).astype(np.uint8)
            self.image[self.current_row] = np.stack([r, g, b], axis=-1)
            self.current_row += 1
            self._cursor += line_samples
            added += 1

        consumed = int(self._cursor)
        if consumed > 0:
            self._freq_buf = self._freq_buf[consumed:]
            self._cursor -= consumed

        if self.image is not None and self.current_row >= self.height:
            self.completed_images.append((self.mode_name, self.image.copy()))
            self.active_vis = None
            self.mode_name = "Scanning VIS..."
        return added

    def _decode_robot36_lines(self) -> int:
        """Robot36: 9 ms sync + 3 ms porch + 88 ms Y + 4.5 ms sep + 1.5 ms porch + 44 ms Cr/Cb."""
        fs = float(self.sample_rate)
        line_s = 0.009 + 0.003 + 0.088 + 0.0045 + 0.0015 + 0.044  # 0.150 s
        line_samples = line_s * fs
        added = 0

        while self.image is not None and self.current_row + 1 < self.height:
            if self._cursor + 2.0 * line_samples + 4 >= self._freq_buf.size:
                break
            # Even line (Y0 + R-Y) and odd line (Y1 + B-Y) share chroma
            t_even = self._cursor + 0.012 * fs
            y0 = self._sample_segment(t_even, 0.088, 320)
            cr = self._sample_segment(t_even + 0.094 * fs, 0.044, 320)

            t_odd = self._cursor + line_samples + 0.012 * fs
            y1 = self._sample_segment(t_odd, 0.088, 320)
            cb = self._sample_segment(t_odd + 0.094 * fs, 0.044, 320)

            self.image[self.current_row] = self._ycbcr_to_rgb(y0, cr, cb)
            self.image[self.current_row + 1] = self._ycbcr_to_rgb(y1, cr, cb)
            self.current_row += 2
            self._cursor += 2.0 * line_samples
            added += 2

        consumed = int(self._cursor)
        if consumed > 0:
            self._freq_buf = self._freq_buf[consumed:]
            self._cursor -= consumed

        if self.image is not None and self.current_row >= self.height:
            self.completed_images.append((self.mode_name, self.image.copy()))
            self.active_vis = None
            self.mode_name = "Scanning VIS..."
        return added


# ---------------------------------------------------------------------------
# Synthetic Test Pass Generators (for instant self-test & UI demo)
# ---------------------------------------------------------------------------


def generate_test_apt_wav(num_lines: int = 120, sample_rate: int = 20800) -> bytes:
    """Synthesize a physically accurate NOAA APT 2400 Hz AM-modulated WAV pass of Hong Kong & Pearl River Delta."""
    pixels = np.zeros((num_lines, APT_LINE_PIXELS), dtype=np.float32)

    # Exact Sync A (0..38) and Sync B (1040..1078)
    sync_a_01 = np.array(
        [0, 0, 0, 0] + [1, 1, 0, 0] * 7 + [0, 0, 0, 0, 0, 0, 0],
        dtype=np.float32,
    )
    sync_b_01 = np.array(
        [0, 0, 0, 0] + [1, 1, 1, 0, 0] * 7,
        dtype=np.float32,
    )[:39]

    yy, xx = np.mgrid[0:num_lines, 0:909].astype(np.float32)
    yn = yy / max(1.0, float(num_lines - 1))
    xn = xx / 908.0

    # Synthetic Guangdong coastline + Hong Kong islands + spiral typhoon cloud band
    coast = 0.42 + 0.14 * np.sin(xn * 5.2 + 0.4) - 0.10 * np.exp(-((xn - 0.52) ** 2) / 0.015)
    is_land = (yn < coast).astype(np.float32)
    # Pearl River Estuary cutout
    estuary = np.exp(-(((xn - 0.48) / 0.055) ** 2 + ((yn - 0.34) / 0.11) ** 2))
    land_mask = np.clip(is_land - 0.85 * estuary, 0.0, 1.0)

    # Swirl cloud system SE of Hong Kong
    dx = (xn - 0.62) * 1.4
    dy = (yn - 0.64) * 1.4
    r = np.hypot(dx, dy)
    theta = np.arctan2(dy, dx)
    spiral = 0.5 + 0.5 * np.sin(3.0 * theta + 11.0 * r)
    clouds = np.clip(np.exp(-((r - 0.18) ** 2) / 0.045) * (0.55 + 0.45 * spiral), 0.0, 1.0)
    # Secondary wispy cloud band
    clouds = np.clip(clouds + 0.45 * np.exp(-(((yn - 0.22 - 0.08 * np.sin(xn * 7.0)) / 0.06) ** 2)), 0.0, 1.0)

    # Channel A (Visible): dark ocean (~0.14), mid land (~0.42), bright clouds (~0.92)
    ch_a = np.clip(0.14 + 0.28 * land_mask + 0.78 * clouds, 0.05, 0.98)
    # Channel B (Thermal IR): warm ocean (~0.24), warm land (~0.30), very cold clouds (~0.95)
    ch_b = np.clip(0.24 + 0.08 * land_mask + 0.72 * (clouds ** 0.8), 0.05, 0.98)

    pixels[:, 0:39] = sync_a_01[None, :]
    pixels[:, 39:86] = 0.08
    pixels[:, 86:995] = ch_a
    pixels[:, 995:1040] = (np.arange(num_lines) % 16)[:, None] / 15.0
    pixels[:, 1040:1079] = sync_b_01[None, :]
    pixels[:, 1079:1126] = 0.92
    pixels[:, 1126:2035] = ch_b
    pixels[:, 2035:2080] = (np.arange(num_lines) % 16)[:, None] / 15.0

    # Upsample 4160 Hz -> sample_rate and AM-modulate 2400 Hz carrier
    flat = pixels.reshape(-1)
    n_out = int(round(flat.size * float(sample_rate) / float(APT_SAMPLE_RATE)))
    t_in = np.linspace(0.0, 1.0, flat.size, endpoint=False)
    t_out = np.linspace(0.0, 1.0, n_out, endpoint=False)
    env = np.interp(t_out, t_in, flat).astype(np.float32)

    t_sec = np.arange(n_out, dtype=np.float64) / float(sample_rate)
    carrier = np.cos(2.0 * math.pi * 2400.0 * t_sec).astype(np.float32)
    # Standard APT AM modulation depth ~87%
    audio = (0.12 + 0.85 * env) * carrier * 0.75
    pcm16 = np.clip(audio * 32767.0, -32767, 32767).astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def generate_test_sstv_robot36_wav(sample_rate: int = 12000) -> bytes:
    """Synthesize a valid Robot36 SSTV WAV signal (VIS=8, 320x240) with colorful space/Earth bars."""
    fs = float(sample_rate)
    freqs: List[np.ndarray] = []

    def add_tone(freq_hz: float, dur_s: float) -> None:
        n = max(1, int(round(dur_s * fs)))
        freqs.append(np.full(n, freq_hz, dtype=np.float32))

    # VIS header for Robot36 (VIS = 8 = 0b0001000, parity = 1)
    add_tone(1900.0, 0.300)
    add_tone(1200.0, 0.010)
    add_tone(1900.0, 0.300)
    add_tone(1200.0, 0.030)  # start bit
    vis_bits = [(8 >> i) & 1 for i in range(7)]
    vis_bits.append(sum(vis_bits) % 2)
    for b in vis_bits:
        add_tone(1100.0 if b == 1 else 1300.0, 0.030)
    add_tone(1200.0, 0.030)  # stop bit

    # Build a crisp 320x240 test image (deep space + curved blue/green Earth limb)
    yy, xx = np.mgrid[0:240, 0:320].astype(np.float32)
    r_img = np.zeros((240, 320), dtype=np.float32)
    g_img = np.zeros((240, 320), dtype=np.float32)
    b_img = np.zeros((240, 320), dtype=np.float32)
    dist = np.hypot((xx - 160.0) / 145.0, (yy - 265.0) / 170.0)
    earth = dist < 1.0
    atmo = (dist >= 0.96) & (dist < 1.04)
    r_img[earth] = 28.0 + 110.0 * (np.sin(xx[earth] * 0.04) * np.cos(yy[earth] * 0.05) > 0.2)
    g_img[earth] = 115.0 + 85.0 * (np.sin(xx[earth] * 0.04) * np.cos(yy[earth] * 0.05) > 0.2)
    b_img[earth] = 215.0
    r_img[atmo] = 120.0
    g_img[atmo] = 200.0
    b_img[atmo] = 255.0

    # Convert RGB -> Y, Cr, Cb -> SSTV frequencies (1500..2300 Hz)
    y_mat = 0.299 * r_img + 0.587 * g_img + 0.114 * b_img
    cr_mat = 128.0 + 0.5 * r_img - 0.418688 * g_img - 0.081312 * b_img
    cb_mat = 128.0 - 0.168736 * r_img - 0.331264 * g_img + 0.5 * b_img

    n_y = int(round(0.088 * fs))
    n_c = int(round(0.044 * fs))
    x_y = np.linspace(0, 319, n_y)
    x_c = np.linspace(0, 319, n_c)

    for row in range(240):
        add_tone(1200.0, 0.009)
        add_tone(1500.0, 0.003)
        y_line = np.interp(x_y, np.arange(320), y_mat[row])
        freqs.append((1500.0 + (y_line / 255.0) * 800.0).astype(np.float32))
        if row % 2 == 0:
            add_tone(1500.0, 0.0045)
            add_tone(1900.0, 0.0015)
            c_line = np.interp(x_c, np.arange(320), cr_mat[row])
        else:
            add_tone(2300.0, 0.0045)
            add_tone(1900.0, 0.0015)
            c_line = np.interp(x_c, np.arange(320), cb_mat[row])
        freqs.append((1500.0 + (c_line / 255.0) * 800.0).astype(np.float32))

    all_f = np.concatenate(freqs)
    phase = np.cumsum(2.0 * math.pi * all_f.astype(np.float64) / fs)
    audio = (np.sin(phase) * 0.8).astype(np.float32)
    pcm16 = np.clip(audio * 32767.0, -32767, 32767).astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def decode_wav_bytes(
    wav_bytes: bytes,
    protocol: str = "apt",
    enhancement: str = "msa",
) -> Tuple[bytes, Dict[str, Any]]:
    """Decode an uploaded WAV recording (NOAA APT or ISS SSTV) into PNG bytes + metadata."""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        n_ch = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sr = wf.getframerate()
        raw = wf.readframes(wf.getnframes())

    if sampwidth == 2:
        samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 1:
        samples = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"Unsupported WAV sample width: {sampwidth * 8}-bit (use 8-bit or 16-bit PCM).")

    if n_ch > 1:
        samples = samples.reshape(-1, n_ch).mean(axis=1)

    proto = protocol.lower()
    if proto == "sstv":
        dec = SstvDecoder(sample_rate=sr)
        chunk = max(4096, sr // 2)
        for i in range(0, samples.size, chunk):
            dec.push_audio(samples[i : i + chunk])
        if dec.completed_images:
            mode_name, img = dec.completed_images[-1]
            rows = img.shape[0]
        elif dec.image is not None and dec.current_row > 0:
            mode_name = dec.mode_name
            img = dec.image[: dec.current_row]
            rows = dec.current_row
        else:
            raise ValueError("No SSTV VIS header (PD120 or Robot36) detected in WAV audio.")
        png = encode_png_rgb(img)
        return png, {
            "protocol": "sstv",
            "sstv_mode": mode_name,
            "width": int(img.shape[1]),
            "height": int(img.shape[0]),
            "lines": int(rows),
            "sync_score": 1.0,
        }

    # Default: NOAA APT
    dec = AptLineDecoder(input_rate=sr)
    chunk = max(4096, sr)
    for i in range(0, samples.size, chunk):
        dec.push_audio(samples[i : i + chunk])
    lines = dec.get_lines_array()
    if lines.shape[0] == 0:
        raise ValueError("WAV file is too short to decode an APT scanline (need >= 1 second).")
    png = render_apt_image(lines, enhancement=enhancement)
    out_w = 1040 if enhancement == "raw" else 909
    return png, {
        "protocol": "apt",
        "enhancement": enhancement,
        "width": out_w,
        "height": int(lines.shape[0]),
        "lines": int(lines.shape[0]),
        "sync_score": round(dec.sync_score, 3),
    }


# ---------------------------------------------------------------------------
# Live Satellite Receiver Service (RTL-SDR Blog V4L + Gallery + Passes)
# ---------------------------------------------------------------------------


class SatelliteService:
    """Manages live satellite RF reception, APT/SSTV/LRPT decoding, passes, and saved photo gallery."""

    def __init__(self, on_error: Callable[[str], None]) -> None:
        self._on_error = on_error
        self._listeners: Set[SatListener] = set()
        self._wf_listeners: Set[WaterfallListener] = set()
        self.tle_manager = TleManager()

        self._proc: Optional[asyncio.subprocess.Process] = None
        self._task: Optional[asyncio.Task[None]] = None
        self._running: bool = False
        self._satdump_path: Optional[str] = shutil.which("satdump")

        # Active reception parameters
        self.satellite_id: str = "meteor-m2-4"
        self.satellite_name: str = "METEOR-M2 4"
        self.protocol: str = "lrpt"  # "apt" | "sstv" | "lrpt"
        self.frequency_hz: int = 137_900_000
        self.bandwidth_hz: int = 120_000
        self.enhancement: str = "msa"
        self.auto_doppler: bool = True
        self.doppler_hz: float = 0.0
        self.gain_db: float = 34.0
        self.obs_lat: float = 22.3193
        self.obs_lon: float = 114.1694

        # Live telemetry & preview
        self._signal_db: float = -80.0
        self._snr_db: float = 0.0
        self._sync_score: float = 0.0
        self._sync_locked: bool = False
        self._lines_decoded: int = 0
        self._status_note: str = "Select a satellite or run a Demo Pass / WAV decode."
        self._live_preview_b64: Optional[str] = None
        self._live_preview_w: int = 0
        self._live_preview_h: int = 0
        self._started_at: float = 0.0

        self._apt_decoder: Optional[AptLineDecoder] = None
        self._sstv_decoder: Optional[SstvDecoder] = None
        self._satdump_out_dir: Optional[Path] = None
        self._seen_satdump_files: Set[str] = set()

        SATELLITE_DIR.mkdir(parents=True, exist_ok=True)

    def subscribe(self, cb: SatListener) -> None:
        self._listeners.add(cb)

    def unsubscribe(self, cb: SatListener) -> None:
        self._listeners.discard(cb)

    def subscribe_waterfall(self, cb: WaterfallListener) -> None:
        self._wf_listeners.add(cb)

    def unsubscribe_waterfall(self, cb: WaterfallListener) -> None:
        self._wf_listeners.discard(cb)

    async def _broadcast_snapshot(self) -> None:
        snap = self.snapshot()
        dead = []
        for cb in list(self._listeners):
            try:
                await cb(snap)
            except Exception:
                dead.append(cb)
        for d in dead:
            self._listeners.discard(d)

    async def _broadcast_waterfall(self, frame: Dict[str, Any]) -> None:
        dead = []
        for cb in list(self._wf_listeners):
            try:
                await cb(frame)
            except Exception:
                dead.append(cb)
        for d in dead:
            self._wf_listeners.discard(d)

    def set_observer_location(self, lat: float, lon: float) -> None:
        self.obs_lat = float(lat)
        self.obs_lon = float(lon)

    def list_photos(self) -> List[Dict[str, Any]]:
        SATELLITE_DIR.mkdir(parents=True, exist_ok=True)
        photos: List[Dict[str, Any]] = []
        for meta_path in sorted(SATELLITE_DIR.glob("*.json"), reverse=True):
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                png_path = SATELLITE_DIR / f"{meta['id']}.png"
                if png_path.exists():
                    meta["image_url"] = f"/api/satellite/photos/{meta['id']}.png"
                    meta["size_bytes"] = png_path.stat().st_size
                    photos.append(meta)
            except Exception:
                continue
        photos.sort(key=lambda p: float(p.get("timestamp", 0.0)), reverse=True)
        return photos[:50]

    def get_photo_bytes(self, photo_id: str) -> Optional[bytes]:
        safe_id = "".join(c for c in photo_id if c.isalnum() or c in ("-", "_"))
        if not safe_id:
            return None
        path = SATELLITE_DIR / f"{safe_id}.png"
        if not path.exists():
            return None
        return path.read_bytes()

    def delete_photo(self, photo_id: str) -> bool:
        safe_id = "".join(c for c in photo_id if c.isalnum() or c in ("-", "_"))
        if not safe_id:
            return False
        deleted = False
        for ext in (".png", ".json"):
            p = SATELLITE_DIR / f"{safe_id}{ext}"
            if p.exists():
                p.unlink()
                deleted = True
        return deleted

    def save_photo(
        self,
        png_bytes: bytes,
        satellite_name: str,
        protocol: str,
        frequency_hz: int,
        width: int,
        height: int,
        lines: int,
        enhancement: str = "msa",
        sync_score: float = 0.0,
        source: str = "live",
    ) -> Dict[str, Any]:
        SATELLITE_DIR.mkdir(parents=True, exist_ok=True)
        ts = time.time()
        photo_id = f"sat_{int(ts)}_{uuid.uuid4().hex[:6]}"
        png_path = SATELLITE_DIR / f"{photo_id}.png"
        meta_path = SATELLITE_DIR / f"{photo_id}.json"
        png_path.write_bytes(png_bytes)
        meta = {
            "id": photo_id,
            "satellite": satellite_name,
            "protocol": protocol,
            "frequency_hz": int(frequency_hz),
            "enhancement": enhancement,
            "width": int(width),
            "height": int(height),
            "lines": int(lines),
            "sync_score": round(float(sync_score), 3),
            "timestamp": round(ts, 1),
            "source": source,
            "size_bytes": len(png_bytes),
            "image_url": f"/api/satellite/photos/{photo_id}.png",
        }
        meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        return meta

    def snapshot(self) -> Dict[str, Any]:
        self._satdump_path = shutil.which("satdump")
        return {
            "running": self._running,
            "satellite_id": self.satellite_id,
            "satellite_name": self.satellite_name,
            "protocol": self.protocol,
            "frequency_hz": self.frequency_hz,
            "bandwidth_hz": self.bandwidth_hz,
            "enhancement": self.enhancement,
            "auto_doppler": self.auto_doppler,
            "doppler_hz": round(self.doppler_hz, 1),
            "signal_db": round(self._signal_db, 1),
            "snr_db": round(self._snr_db, 1),
            "sync_score": round(self._sync_score, 3),
            "sync_locked": self._sync_locked,
            "lines_decoded": self._lines_decoded,
            "status_note": self._status_note,
            "satdump_available": bool(self._satdump_path),
            "started_at": round(self._started_at, 1),
            "live_preview_b64": self._live_preview_b64,
            "live_preview_w": self._live_preview_w,
            "live_preview_h": self._live_preview_h,
            "photos": self.list_photos(),
        }

    async def get_passes(self, force_refresh: bool = False) -> Dict[str, Any]:
        await self.tle_manager.refresh_if_stale(force=force_refresh)
        return self.tle_manager.build_passes_payload(self.obs_lat, self.obs_lon)

    async def set_enhancement(self, enhancement: str) -> Dict[str, Any]:
        enh = enhancement.lower().strip()
        if enh not in ("msa", "thermal", "raw", "visible"):
            raise ValueError("Invalid enhancement; choose msa, thermal, raw, or visible.")
        self.enhancement = enh
        if self._apt_decoder is not None:
            lines = self._apt_decoder.get_lines_array()
            if lines.shape[0] > 0:
                png = render_apt_image(lines, enhancement=self.enhancement, max_width=909)
                self._live_preview_b64 = base64.b64encode(png).decode("ascii")
                self._live_preview_w = 1040 if self.enhancement == "raw" else 909
                self._live_preview_h = int(lines.shape[0])
        await self._broadcast_snapshot()
        return self.snapshot()

    async def save_current_capture(self) -> Optional[Dict[str, Any]]:
        """Persist the currently decoded live APT or SSTV buffer to the photo gallery."""
        if self.protocol == "apt" and self._apt_decoder is not None:
            lines = self._apt_decoder.get_lines_array()
            if lines.shape[0] < 4:
                return None
            png = render_apt_image(lines, enhancement=self.enhancement)
            w = 1040 if self.enhancement == "raw" else 909
            meta = self.save_photo(
                png_bytes=png,
                satellite_name=self.satellite_name,
                protocol="apt",
                frequency_hz=self.frequency_hz,
                width=w,
                height=int(lines.shape[0]),
                lines=int(lines.shape[0]),
                enhancement=self.enhancement,
                sync_score=self._apt_decoder.sync_score,
                source="live",
            )
            await self._broadcast_snapshot()
            return meta
        if self.protocol == "sstv" and self._sstv_decoder is not None:
            img = self._sstv_decoder.image
            rows = self._sstv_decoder.current_row
            if img is None or rows < 8:
                return None
            crop = img[:rows]
            png = encode_png_rgb(crop)
            meta = self.save_photo(
                png_bytes=png,
                satellite_name=f"{self.satellite_name} ({self._sstv_decoder.mode_name})",
                protocol="sstv",
                frequency_hz=self.frequency_hz,
                width=int(crop.shape[1]),
                height=int(crop.shape[0]),
                lines=int(rows),
                enhancement="rgb",
                sync_score=1.0,
                source="live",
            )
            await self._broadcast_snapshot()
            return meta
        return None

    async def run_demo_decode(self, protocol: str = "apt", enhancement: Optional[str] = None) -> Dict[str, Any]:
        """Synthesize and decode a real APT or SSTV pass through the exact DSP pipeline."""
        enh = (enhancement or self.enhancement or "msa").lower()
        proto = protocol.lower()
        if proto == "sstv":
            wav_bytes = await asyncio.to_thread(generate_test_sstv_robot36_wav, 12000)
            png, info = await asyncio.to_thread(decode_wav_bytes, wav_bytes, "sstv", "rgb")
            sat_name = "ISS SSTV (Demo Pass)"
            freq = 145_800_000
        else:
            wav_bytes = await asyncio.to_thread(generate_test_apt_wav, 160, 20800)
            png, info = await asyncio.to_thread(decode_wav_bytes, wav_bytes, "apt", enh)
            sat_name = "NOAA APT (HK Demo Pass)"
            freq = 137_100_000
            proto = "apt"

        meta = self.save_photo(
            png_bytes=png,
            satellite_name=sat_name,
            protocol=proto,
            frequency_hz=freq,
            width=info["width"],
            height=info["height"],
            lines=info["lines"],
            enhancement=enh if proto == "apt" else "rgb",
            sync_score=info.get("sync_score", 1.0),
            source="demo",
        )
        self._live_preview_b64 = base64.b64encode(png).decode("ascii")
        self._live_preview_w = info["width"]
        self._live_preview_h = info["height"]
        self._lines_decoded = info["lines"]
        self._sync_score = info.get("sync_score", 1.0)
        self._sync_locked = True
        self._status_note = f"Decoded {sat_name}: {info['width']}x{info['height']} px ({info['lines']} lines)."
        await self._broadcast_snapshot()
        return {"photo": meta, "satellite": self.snapshot()}

    async def decode_uploaded_wav(
        self,
        wav_bytes: bytes,
        protocol: str = "apt",
        satellite_name: str = "Uploaded Pass",
        enhancement: Optional[str] = None,
    ) -> Dict[str, Any]:
        enh = (enhancement or self.enhancement or "msa").lower()
        png, info = await asyncio.to_thread(decode_wav_bytes, wav_bytes, protocol, enh)
        freq = 145_800_000 if protocol.lower() == "sstv" else 137_100_000
        meta = self.save_photo(
            png_bytes=png,
            satellite_name=satellite_name,
            protocol=info["protocol"],
            frequency_hz=freq,
            width=info["width"],
            height=info["height"],
            lines=info["lines"],
            enhancement=enh if info["protocol"] == "apt" else "rgb",
            sync_score=info.get("sync_score", 1.0),
            source="upload",
        )
        self._live_preview_b64 = base64.b64encode(png).decode("ascii")
        self._live_preview_w = info["width"]
        self._live_preview_h = info["height"]
        self._lines_decoded = info["lines"]
        self._sync_score = info.get("sync_score", 1.0)
        self._sync_locked = True
        self._status_note = f"Decoded uploaded WAV ({info['protocol'].upper()}): {info['width']}x{info['height']} px."
        await self._broadcast_snapshot()
        return {"photo": meta, "satellite": self.snapshot()}

    async def start(
        self,
        satellite_id: str = "meteor-m2-4",
        frequency_hz: Optional[int] = None,
        protocol: Optional[str] = None,
        gain_db: float = 34.0,
        bias_t: bool = False,
        enhancement: Optional[str] = None,
        auto_doppler: bool = True,
    ) -> int:
        await self.stop()

        preset = SATELLITE_BY_ID.get(satellite_id) or SATELLITE_PRESETS[0]
        self.satellite_id = preset.id
        self.satellite_name = preset.name
        self.protocol = (protocol or preset.protocol).lower()
        self.frequency_hz = int(frequency_hz or preset.frequency_hz)
        self.bandwidth_hz = int(preset.bandwidth_hz)
        self.gain_db = float(gain_db)
        self.auto_doppler = bool(auto_doppler)
        if enhancement:
            self.enhancement = enhancement.lower()

        self._signal_db = -80.0
        self._snr_db = 0.0
        self._sync_score = 0.0
        self._sync_locked = False
        self._lines_decoded = 0
        self._live_preview_b64 = None
        self._live_preview_w = 0
        self._live_preview_h = 0
        self._started_at = time.time()
        self._running = True

        # Compute initial Doppler shift if preset has TLE
        tle = self.tle_manager.get_tle(preset.norad_id)
        look = self.tle_manager.build_passes_payload(self.obs_lat, self.obs_lon)
        self.doppler_hz = 0.0
        for s in look["satellites"]:
            if s["id"] == preset.id:
                self.doppler_hz = float(s["look"]["doppler_hz"]) if s["above_horizon"] else 0.0
                break
        _ = tle

        tune_hz = int(round(self.frequency_hz + (self.doppler_hz if self.auto_doppler else 0.0)))

        # If LRPT or HRPT and SatDump is installed on the host, run SatDump live decoder!
        self._satdump_path = shutil.which("satdump")
        if self.protocol in ("lrpt", "hrpt") and self._satdump_path:
            if self.satellite_id == "fengyun-3d":
                pipeline = "fengyun3_d_ahrpt"
                iq_rate = 2_400_000
            elif self.satellite_id in ("metop-b", "metop-c"):
                pipeline = "metop_ahrpt"
                iq_rate = 2_400_000
            else:
                pipeline = "meteor_m2-x_lrpt"
                iq_rate = 1_024_000
            self._satdump_out_dir = SATELLITE_DIR / f"satdump_{int(time.time())}"
            self._satdump_out_dir.mkdir(parents=True, exist_ok=True)
            self._seen_satdump_files.clear()
            self._status_note = f"SatDump live ({pipeline}) active on {tune_hz / 1e6:.4f} MHz — waiting for pass..."
            cmd = [
                self._satdump_path,
                "live",
                pipeline,
                str(self._satdump_out_dir),
                "--source",
                "rtlsdr",
                "--frequency",
                str(tune_hz),
                "--samplerate",
                str(iq_rate),
                "--gain",
                str(int(round(self.gain_db))),
            ]
            if bias_t:
                cmd.append("--bias")
            self._proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
                env=get_subprocess_env(),
            )
            self._task = asyncio.create_task(self._watch_satdump_loop())
            await self._broadcast_snapshot()
            return iq_rate

        # Native rtl_sdr IQ pipeline (APT, ISS SSTV, or LRPT spectrum monitor)
        if self.protocol == "apt":
            iq_rate = 249_600  # Exact multiple: 249600 / 12 = 20800 Hz (5 * 4160 Hz)
            self._apt_decoder = AptLineDecoder(input_rate=20800)
            self._sstv_decoder = None
            self._status_note = f"Listening for NOAA APT on {tune_hz / 1e6:.4f} MHz — waiting for 2400 Hz subcarrier & Sync A..."
        elif self.protocol == "sstv":
            iq_rate = 240_000  # Exact multiple: 240000 / 20 = 12000 Hz
            self._sstv_decoder = SstvDecoder(sample_rate=12000)
            self._apt_decoder = None
            self._status_note = f"Listening for SSTV (PD120 / PD180 / Robot36 / Martin M1 / Scottie S1) on {tune_hz / 1e6:.4f} MHz — waiting for VIS header..."
        else:
            iq_rate = 256_000
            self._apt_decoder = None
            self._sstv_decoder = None
            self._status_note = (
                f"Monitoring METEOR LRPT QPSK on {tune_hz / 1e6:.4f} MHz. "
                "Install `satdump` on host for automatic LRPT JPEG image assembly (APT & ISS SSTV decode natively)."
            )

        cmd = [
            str(RTL_SDR_BIN),
            "-f",
            str(tune_hz),
            "-s",
            str(iq_rate),
            "-g",
            f"{self.gain_db:.1f}",
            "-",
        ]
        self._proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=get_subprocess_env(),
        )
        self._task = asyncio.create_task(self._iq_loop(iq_rate, tune_hz))
        await self._broadcast_snapshot()
        return iq_rate

    async def stop(self) -> None:
        self._running = False
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        if self._proc is not None:
            try:
                self._proc.terminate()
                await asyncio.wait_for(self._proc.wait(), timeout=2.0)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            self._proc = None
        await self._broadcast_snapshot()

    async def _watch_satdump_loop(self) -> None:
        """Watch SatDump output directory for decoded METEOR LRPT PNG images."""
        try:
            while self._running and self._proc is not None:
                if self._proc.returncode is not None:
                    err = ""
                    if self._proc.stderr:
                        err = (await self._proc.stderr.read()).decode("utf-8", errors="ignore")[-300:]
                    self._status_note = f"SatDump exited ({self._proc.returncode}): {err}"
                    self._running = False
                    await self._broadcast_snapshot()
                    return

                if self._satdump_out_dir and self._satdump_out_dir.exists():
                    for png_path in self._satdump_out_dir.rglob("*.png"):
                        key = str(png_path)
                        if key in self._seen_satdump_files:
                            continue
                        try:
                            data = png_path.read_bytes()
                            if len(data) < 2048:
                                continue
                            self._seen_satdump_files.add(key)
                            self.save_photo(
                                png_bytes=data,
                                satellite_name=f"{self.satellite_name} ({png_path.stem})",
                                protocol="lrpt",
                                frequency_hz=self.frequency_hz,
                                width=0,
                                height=0,
                                lines=0,
                                enhancement="rgb",
                                sync_score=1.0,
                                source="satdump",
                            )
                            self._live_preview_b64 = base64.b64encode(data).decode("ascii")
                            self._sync_locked = True
                            self._status_note = f"SatDump decoded {png_path.name}!"
                            await self._broadcast_snapshot()
                        except Exception:
                            pass
                await asyncio.sleep(2.0)
        except asyncio.CancelledError:
            raise

    async def _iq_loop(self, iq_rate: int, center_hz: int) -> None:
        """Read raw uint8 I/Q from rtl_sdr, emit waterfall frames, and feed APT/SSTV decoders."""
        assert self._proc is not None and self._proc.stdout is not None
        block_samples = iq_rate // 4  # 250 ms blocks
        block_bytes = block_samples * 2
        fft_size = 512
        fft_win = np.hanning(fft_size).astype(np.float32)

        # Channel filter + decimation for FM demod
        if self.protocol == "apt":
            decim = 12  # 249600 -> 20800 Hz
            ch_cutoff = 20_000.0
        elif self.protocol == "sstv":
            decim = 20  # 240000 -> 12000 Hz
            ch_cutoff = 9_000.0
        else:
            decim = 1
            ch_cutoff = 65_000.0

        ch_sos = signal.butter(4, min(ch_cutoff, iq_rate * 0.42), btype="low", fs=iq_rate, output="sos")
        ch_zi = signal.sosfilt_zi(ch_sos).astype(np.complex64) * 0.0
        prev_sample = np.complex64(1.0 + 0.0j)
        last_preview_push = 0.0

        try:
            while self._running:
                raw = await self._proc.stdout.readexactly(block_bytes)
                u8 = np.frombuffer(raw, dtype=np.uint8).astype(np.float32)
                iq = ((u8[0::2] - 127.5) + 1j * (u8[1::2] - 127.5)) / 127.5
                iq = iq - np.mean(iq)

                # Waterfall FFT (512 bins -> 256 bins)
                if iq.size >= fft_size:
                    spec = np.fft.fftshift(np.fft.fft(iq[:fft_size] * fft_win))
                    pwr_db = 20.0 * np.log10(np.abs(spec) / float(fft_size) + 1e-6)
                    bins_256 = pwr_db.reshape(256, 2).mean(axis=1)
                    noise_floor = float(np.median(bins_256))
                    # Measure signal power in center band
                    c0, c1 = 104, 152
                    peak_db = float(np.max(bins_256[c0:c1]))
                    self._signal_db = peak_db
                    self._snr_db = max(0.0, peak_db - noise_floor)
                    wf_frame = {
                        "type": "waterfall",
                        "center_hz": center_hz,
                        "span_hz": iq_rate,
                        "bandwidth_hz": self.bandwidth_hz,
                        "min_db": -95.0,
                        "max_db": -15.0,
                        "bins": [round(float(v), 1) for v in bins_256],
                    }
                    await self._broadcast_waterfall(wf_frame)

                # FM demodulation + protocol decoder
                if self.protocol in ("apt", "sstv") and decim > 1:
                    filt_iq, ch_zi = signal.sosfilt(ch_sos, iq, zi=ch_zi)
                    dec_iq = filt_iq[::decim]
                    shifted = np.empty_like(dec_iq)
                    shifted[0] = prev_sample
                    shifted[1:] = dec_iq[:-1]
                    prev_sample = dec_iq[-1]
                    fm_audio = np.angle(dec_iq * np.conj(shifted)).astype(np.float32)

                    if self.protocol == "apt" and self._apt_decoder is not None:
                        added = await asyncio.to_thread(self._apt_decoder.push_audio, fm_audio)
                        self._lines_decoded = len(self._apt_decoder.lines)
                        self._sync_score = self._apt_decoder.sync_score
                        self._sync_locked = self._apt_decoder.sync_locked
                        now = time.time()
                        if added > 0 and (now - last_preview_push) >= 2.0:
                            last_preview_push = now
                            lines = self._apt_decoder.get_lines_array()
                            png = await asyncio.to_thread(render_apt_image, lines, self.enhancement, 909)
                            self._live_preview_b64 = base64.b64encode(png).decode("ascii")
                            self._live_preview_w = 1040 if self.enhancement == "raw" else 909
                            self._live_preview_h = int(lines.shape[0])
                            if self._sync_locked:
                                self._status_note = f"APT Sync A locked ({self._lines_decoded} lines · SNR {self._snr_db:.1f} dB)"
                            await self._broadcast_snapshot()
                    elif self.protocol == "sstv" and self._sstv_decoder is not None:
                        added = await asyncio.to_thread(self._sstv_decoder.push_audio, fm_audio)
                        self._lines_decoded = self._sstv_decoder.current_row
                        self._sync_locked = self._sstv_decoder.active_vis is not None
                        self._sync_score = 1.0 if self._sync_locked else 0.0
                        # Auto-save completed SSTV frames
                        while self._sstv_decoder.completed_images:
                            m_name, full_img = self._sstv_decoder.completed_images.pop(0)
                            png = await asyncio.to_thread(encode_png_rgb, full_img)
                            self.save_photo(
                                png_bytes=png,
                                satellite_name=f"{self.satellite_name} ({m_name})",
                                protocol="sstv",
                                frequency_hz=self.frequency_hz,
                                width=int(full_img.shape[1]),
                                height=int(full_img.shape[0]),
                                lines=int(full_img.shape[0]),
                                enhancement="rgb",
                                sync_score=1.0,
                                source="live",
                            )
                            self._live_preview_b64 = base64.b64encode(png).decode("ascii")
                            self._live_preview_w = int(full_img.shape[1])
                            self._live_preview_h = int(full_img.shape[0])
                            self._status_note = f"Captured complete {m_name} photo from {self.satellite_name}!"
                            await self._broadcast_snapshot()
                        now = time.time()
                        if added > 0 and self._sstv_decoder.image is not None and (now - last_preview_push) >= 1.5:
                            last_preview_push = now
                            crop = self._sstv_decoder.image[: max(1, self._sstv_decoder.current_row)]
                            png = await asyncio.to_thread(encode_png_rgb, crop)
                            self._live_preview_b64 = base64.b64encode(png).decode("ascii")
                            self._live_preview_w = int(crop.shape[1])
                            self._live_preview_h = int(crop.shape[0])
                            self._status_note = f"Decoding {self._sstv_decoder.mode_name}: row {self._sstv_decoder.current_row}/{self._sstv_decoder.height}"
                            await self._broadcast_snapshot()
                else:
                    # LRPT waterfall + SNR telemetry update every 2s
                    now = time.time()
                    if now - last_preview_push >= 2.0:
                        last_preview_push = now
                        self._sync_locked = self._snr_db >= 6.0
                        self._sync_score = min(1.0, self._snr_db / 15.0)
                        await self._broadcast_snapshot()

        except asyncio.IncompleteReadError:
            if self._running:
                err_txt = ""
                if self._proc and self._proc.stderr:
                    err_txt = (await self._proc.stderr.read()).decode("utf-8", errors="ignore").strip()
                self._running = False
                self._on_error(err_txt or "rtl_sdr stream ended unexpectedly.")
                await self._broadcast_snapshot()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if self._running:
                self._running = False
                self._on_error(str(exc))
                await self._broadcast_snapshot()
