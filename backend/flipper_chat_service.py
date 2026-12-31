"""Mode 5: Long-range receive-only Flipper Zero Sub-GHz Chat (esubghz_chat & CLI subghz chat)."""

from __future__ import annotations

import asyncio
import hashlib
import math
import re
import time
from collections import deque
from typing import Any, Callable, Coroutine, Deque, Dict, List, Optional, Set, Tuple

import numpy as np
from scipy import signal

from backend.aes_gcm import aes256_gcm_decrypt, derive_esubghz_key
from backend.config import VENDOR_BIN, get_subprocess_env
from backend.radio_service import set_bias_t_hardware

RTL_SDR_BIN = VENDOR_BIN / "rtl_sdr"

ChatSnapshotListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]
WaterfallListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]

CHAT_IQ_RATE = 256_000
CHAT_OFFSET_HZ = -64_000
CHAT_BASEBAND_RATE = 128_000
CHAT_BLOCK_IQ_SAMPLES = 16_384  # 64 ms per block at 256 kS/s

CC1101_BAUD = 9992.98095703125
CC1101_DEV_HZ = 19042.96875
SPS = CHAT_BASEBAND_RATE / CC1101_BAUD  # ~12.80899 samples per symbol

PREAMBLE_AND_SYNC = bytes([0xAA, 0xAA, 0x46, 0x4C, 0x46, 0x4C])
MAX_CC1101_LEN = 62
MAX_HISTORY = 200
BURST_TIMEOUT_S = 0.14
WATERFALL_INTERVAL_S = 0.16
IDLE_TELEMETRY_INTERVAL_S = 2.5

_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]")


def _clean_chat_text(text: str) -> str:
    """Strip Flipper CLI/esubghz_chat ANSI color escapes and control chars."""
    no_ansi = _ANSI_ESCAPE_RE.sub("", text)
    return "".join(ch for ch in no_ansi if ch == "\t" or ord(ch) >= 32).strip()


def crc16_cc1101(data: bytes) -> int:
    """Compute CC1101 CRC-16 (poly 0x8005, init 0xFFFF, MSB-first, no final XOR)."""
    crc = 0xFFFF
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x8005) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc


def build_flipper_chat_iq_args(frequency_hz: int, gain_db: float) -> List[str]:
    """Build rtl_sdr args offset by -64 kHz to avoid the RTL2832U DC spike. NEVER passes -D."""
    tuned_hz = max(500_000, min(1_766_000_000, int(frequency_hz) + CHAT_OFFSET_HZ))
    return [
        str(RTL_SDR_BIN),
        "-f",
        str(tuned_hz),
        "-s",
        str(CHAT_IQ_RATE),
        "-g",
        f"{gain_db:.1f}",
        "-",
    ]


def _bytes_to_bits_msb(data: bytes) -> np.ndarray:
    bits = np.empty(len(data) * 8, dtype=np.int8)
    for idx, b in enumerate(data):
        base = idx * 8
        for bit_i in range(8):
            bits[base + bit_i] = (b >> (7 - bit_i)) & 1
    return bits


def _bits_to_bytes_msb(bits: List[int]) -> bytes:
    out = bytearray(len(bits) // 8)
    for i in range(len(out)):
        val = 0
        base = i * 8
        for j in range(8):
            val = (val << 1) | (bits[base + j] & 1)
        out[i] = val
    return bytes(out)


def _build_gfsk_kernel(sps_rate: float, bt: float = 0.5) -> np.ndarray:
    # Gaussian pulse shaping approximation for BT=0.5 GFSK
    sigma = math.sqrt(math.log(2.0)) / (2.0 * math.pi * bt)
    half_len = max(4, int(round(1.5 * sps_rate)))
    t = (np.arange(-half_len, half_len + 1, dtype=np.float64)) / sps_rate
    g = np.exp(-0.5 * (t / sigma) ** 2)
    g /= np.sum(g)
    return g


def synthesize_flipper_chat_iq(
    payload_chunks: List[bytes],
    freq_offset_hz: float = 0.0,
    snr_db: float = 18.0,
    iq_rate: int = CHAT_IQ_RATE,
    offset_hz: int = CHAT_OFFSET_HZ,
    flip_bit_index: Optional[int] = None,
) -> bytes:
    """Synthesize genuine CC1101 GFSK (9.993 kbaud, +-19.04 kHz) uint8 IQ for testing."""
    rng = np.random.default_rng(1337)
    sps_iq = iq_rate / CC1101_BAUD
    gauss_kernel = _build_gfsk_kernel(sps_iq, bt=0.5)

    frames: List[np.ndarray] = []
    lead_pad = np.zeros(int(iq_rate * 0.025), dtype=np.float64)
    frames.append(lead_pad)

    for chunk_idx, payload in enumerate(payload_chunks):
        if not (1 <= len(payload) <= MAX_CC1101_LEN):
            raise ValueError("Payload chunk length must be 1..62 bytes")
        body = bytes([len(payload)]) + payload
        crc = crc16_cc1101(body)
        packet = bytes([0xAA, 0xAA, 0xAA, 0xAA, 0x46, 0x4C, 0x46, 0x4C]) + body + crc.to_bytes(2, "big")
        bits = _bytes_to_bits_msb(packet)
        nrz = (bits.astype(np.float64) * 2.0) - 1.0
        n_samp = int(math.ceil(nrz.size * sps_iq))
        sample_idx = np.minimum(nrz.size - 1, (np.arange(n_samp) / sps_iq).astype(np.int64))
        rect = nrz[sample_idx]
        if flip_bit_index is not None and chunk_idx == 0:
            abs_bit = 64 + flip_bit_index
            if 0 <= abs_bit < bits.size:
                # Simulate a marginal RF fade flipping a single borderline soft bit
                b_start = int(round(abs_bit * sps_iq))
                b_end = min(rect.size, int(round((abs_bit + 1) * sps_iq)))
                rect[b_start:b_end] = -0.35 * rect[b_start:b_end]
        shaped = np.convolve(rect, gauss_kernel, mode="same")
        frames.append(shaped)
        frames.append(np.zeros(int(iq_rate * 0.012), dtype=np.float64))

    frames.append(np.zeros(int(iq_rate * 0.03), dtype=np.float64))
    freq_wave = np.concatenate(frames) * CC1101_DEV_HZ

    # Shift to (-offset_hz + freq_offset_hz) in complex baseband (where SDR tuned at freq + offset_hz)
    carrier_hz = -float(offset_hz) + float(freq_offset_hz)
    inst_freq = freq_wave + carrier_hz
    phase = np.cumsum(2.0 * np.pi * inst_freq / float(iq_rate))
    sig = 0.55 * np.exp(1j * phase)

    sig_pow = float(np.mean(np.abs(sig[int(iq_rate * 0.025) : int(iq_rate * 0.05)]) ** 2))
    snr_lin = 10.0 ** (snr_db / 10.0)
    noise_std = math.sqrt(max(1e-9, sig_pow / max(0.05, snr_lin)) * 0.5)
    noise = rng.normal(0.0, noise_std, sig.size) + 1j * rng.normal(0.0, noise_std, sig.size)
    noisy = sig + noise

    u8_i = np.clip(np.real(noisy) * 128.0 + 127.5, 0.0, 255.0).astype(np.uint8)
    u8_q = np.clip(np.imag(noisy) * 128.0 + 127.5, 0.0, 255.0).astype(np.uint8)
    interleaved = np.empty(noisy.size * 2, dtype=np.uint8)
    interleaved[0::2] = u8_i
    interleaved[1::2] = u8_q
    return interleaved.tobytes()


class FlipperGfskDemodulator:
    """High-sensitivity GFSK 9.993 kbaud CC1101 packet demodulator at 256 kS/s."""

    def __init__(self, center_hz: int = 433_920_000, long_range: bool = True) -> None:
        self.center_hz = int(center_hz)
        self.long_range = bool(long_range)
        self.fft_size = 256
        self._window = np.hanning(self.fft_size).astype(np.float32)
        self._window_norm = float(np.sum(self._window))
        self._nco_phase_idx = 0

        self._rebuild_filter()
        self._prev_iq = np.complex128(1.0 + 0.0j)
        self._ma_tail = np.zeros(10, dtype=np.float64)
        self._demod_buf = np.zeros(0, dtype=np.float32)
        self._env_buf = np.zeros(0, dtype=np.float32)

        # Precompute 48-bit zero-mean normalized template for 0xAA 0xAA 0x46 0x4C 0x46 0x4C
        sync_bits = _bytes_to_bits_msb(PREAMBLE_AND_SYNC).astype(np.float64) * 2.0 - 1.0
        self._sync_offsets = np.round(np.arange(48, dtype=np.float64) * SPS).astype(np.int64)
        self._sync_span = int(self._sync_offsets[-1]) + 1
        tpl = sync_bits - np.mean(sync_bits)
        self._sync_template = (tpl / np.sqrt(np.sum(tpl * tpl))).astype(np.float32)
        self._sync_bits_pm = sync_bits

        # Need enough lookahead for 48 sync bits + (1 len + 62 payload + 2 crc) * 8 bits
        self._max_packet_samples = int(math.ceil((48 + (1 + MAX_CC1101_LEN + 2) * 8) * SPS)) + 32

    def _rebuild_filter(self) -> None:
        cutoff_hz = 32_000.0 if self.long_range else 48_000.0
        self._sos_lp = signal.butter(6, cutoff_hz, btype="lowpass", fs=float(CHAT_IQ_RATE), output="sos")
        self._zi_lp = signal.sosfilt_zi(self._sos_lp).astype(np.complex128) * 0.0

    def set_long_range(self, long_range: bool) -> None:
        if bool(long_range) != self.long_range:
            self.long_range = bool(long_range)
            self._rebuild_filter()

    def set_center_hz(self, center_hz: int) -> None:
        self.center_hz = int(center_hz)

    def _sample_interp(self, arr: np.ndarray, pos: float) -> float:
        idx = int(pos)
        if idx < 0:
            return float(arr[0])
        if idx + 1 >= arr.size:
            return float(arr[-1])
        frac = pos - idx
        return float(arr[idx] * (1.0 - frac) + arr[idx + 1] * frac)

    def _try_decode_at(self, base_pos: float) -> Optional[Tuple[bytes, bool, float, float, float, float]]:
        """Attempt to slice and CRC-check a CC1101 frame starting right after 48-bit sync."""
        if base_pos + 8 * SPS >= self._demod_buf.size:
            return None

        # Estimate AFC DC bias & deviation from the 48 sync symbols right before base_pos
        sync_start = base_pos - 48.0 * SPS
        if sync_start < 0:
            return None

        sync_vals = np.empty(48, dtype=np.float64)
        for k in range(48):
            sync_vals[k] = self._sample_interp(self._demod_buf, sync_start + k * SPS)

        pos_mask = self._sync_bits_pm > 0
        neg_mask = ~pos_mask
        mean_pos = float(np.mean(sync_vals[pos_mask]))
        mean_neg = float(np.mean(sync_vals[neg_mask]))
        dc_bias = 0.5 * (mean_pos + mean_neg)
        dev_amp = 0.5 * (mean_pos - mean_neg)
        if dev_amp <= 0.08:
            return None

        # Compute SNR from sync symbols relative to +/- dev_amp
        expected = dc_bias + self._sync_bits_pm * dev_amp
        noise_var = float(np.mean((sync_vals - expected) ** 2))
        snr_db = 10.0 * math.log10(max(1e-6, (dev_amp * dev_amp) / max(1e-6, noise_var)))
        cfo_hz = dc_bias * (CHAT_BASEBAND_RATE / (2.0 * math.pi))

        # Fine timing adjustments to try if initial slice fails
        timing_offsets = (0.0, -0.35, 0.35) if self.long_range else (0.0,)
        for dt in timing_offsets:
            bit0_pos = base_pos + dt
            if bit0_pos + 8 * SPS >= self._demod_buf.size:
                continue

            len_bits = [
                1 if (self._sample_interp(self._demod_buf, bit0_pos + k * SPS) - dc_bias) > 0.0 else 0
                for k in range(8)
            ]
            pkt_len = _bits_to_bytes_msb(len_bits)[0]

            # If length byte is out of bounds, only allow single-bit flips on length byte when long_range=True
            candidate_lens = [(pkt_len, -1)]
            if not (1 <= pkt_len <= MAX_CC1101_LEN) and self.long_range:
                len_soft = [abs(self._sample_interp(self._demod_buf, bit0_pos + k * SPS) - dc_bias) for k in range(8)]
                weak_len_idx = sorted(range(8), key=lambda idx: len_soft[idx])[:3]
                for flip_i in weak_len_idx:
                    alt = pkt_len ^ (1 << (7 - flip_i))
                    if 1 <= alt <= MAX_CC1101_LEN:
                        candidate_lens.append((alt, flip_i))

            for cand_len, pre_flipped_len_bit in candidate_lens:
                if not (1 <= cand_len <= MAX_CC1101_LEN):
                    continue
                total_bits = (1 + cand_len + 2) * 8
                end_pos = bit0_pos + (total_bits - 1) * SPS
                if end_pos >= self._demod_buf.size:
                    continue

                soft_vals = np.empty(total_bits, dtype=np.float64)
                for k in range(total_bits):
                    soft_vals[k] = self._sample_interp(self._demod_buf, bit0_pos + k * SPS) - dc_bias

                bits = [1 if v > 0.0 else 0 for v in soft_vals]
                if pre_flipped_len_bit >= 0:
                    bits[pre_flipped_len_bit] ^= 1

                frame_bytes = _bits_to_bytes_msb(bits)
                body = frame_bytes[: 1 + cand_len]
                rx_crc = int.from_bytes(frame_bytes[1 + cand_len :], "big")

                fec_recovered = pre_flipped_len_bit >= 0
                if crc16_cc1101(body) != rx_crc:
                    if not self.long_range:
                        continue
                    # 1-bit soft Chase CRC recovery over weakest bits
                    order = np.argsort(np.abs(soft_vals))
                    recovered = False
                    limit1 = min(16, total_bits)
                    for idx_pos in range(limit1):
                        b_i = int(order[idx_pos])
                        bits[b_i] ^= 1
                        test_bytes = _bits_to_bytes_msb(bits)
                        if test_bytes[0] == cand_len and crc16_cc1101(test_bytes[: 1 + cand_len]) == int.from_bytes(
                            test_bytes[1 + cand_len :], "big"
                        ):
                            frame_bytes = test_bytes
                            recovered = True
                            fec_recovered = True
                            break
                        bits[b_i] ^= 1
                    if not recovered:
                        continue

                payload = frame_bytes[1 : 1 + cand_len]
                # Measure RSSI over packet window
                s_idx = max(0, int(sync_start))
                e_idx = min(self._env_buf.size, int(end_pos) + 1)
                mean_pwr = float(np.mean(self._env_buf[s_idx:e_idx])) if e_idx > s_idx else 1e-9
                rssi_dbfs = max(-95.0, min(0.0, 10.0 * math.log10(max(1e-12, mean_pwr))))
                return payload, fec_recovered, round(rssi_dbfs, 1), round(snr_db, 1), round(cfo_hz, 1), end_pos

        return None

    def process_uint8_iq(
        self,
        raw_bytes: bytes,
    ) -> Tuple[List[Dict[str, Any]], Optional[Dict[str, Any]], float, float]:
        """Process a block of uint8 IQ bytes and return (decoded_packets, wf_frame, noise_db, peak_db)."""
        u8 = np.frombuffer(raw_bytes, dtype=np.uint8).astype(np.float32)
        if u8.size < 8:
            return [], None, -75.0, -75.0

        iq = ((u8[0::2] - 127.5) + 1j * (u8[1::2] - 127.5)) / 128.0
        iq -= np.mean(iq)

        # Shift by -64 kHz (-fs/4) so target frequency moves to DC and RTL DC spike moves to -64 kHz
        n_samp = iq.size
        phases = (self._nco_phase_idx + np.arange(n_samp, dtype=np.int64)) & 3
        self._nco_phase_idx = int((self._nco_phase_idx + n_samp) & 3)
        nco_lut = np.array([1.0 + 0.0j, 0.0 - 1.0j, -1.0 + 0.0j, 0.0 + 1.0j], dtype=np.complex128)
        shifted = iq.astype(np.complex128) * nco_lut[phases]

        # Waterfall FFT centered on self.center_hz (DC spike is at -64 kHz, away from center)
        wf_frame: Optional[Dict[str, Any]] = None
        noise_db = -75.0
        peak_db = -75.0
        if shifted.size >= self.fft_size:
            n_segs = min(8, shifted.size // self.fft_size)
            segs = shifted[: n_segs * self.fft_size].reshape(n_segs, self.fft_size) * self._window
            spec = np.fft.fftshift(np.fft.fft(segs, axis=1), axes=1) / self._window_norm
            pwr_db = 10.0 * np.log10(np.mean(np.abs(spec) ** 2, axis=0) + 1e-12)
            noise_db = round(float(np.median(pwr_db)), 1)
            peak_db = round(float(np.max(pwr_db)), 1)
            norm = np.clip((pwr_db + 75.0) / 70.0 * 255.0, 0.0, 255.0).astype(np.uint8)
            wf_frame = {
                "type": "waterfall",
                "center_hz": self.center_hz,
                "span_hz": CHAT_IQ_RATE,
                "bandwidth_hz": 64_000 if self.long_range else 96_000,
                "min_db": -75,
                "max_db": -5,
                "bins": norm.tolist(),
            }

        # Filter & decimate 256k -> 128k
        filtered, self._zi_lp = signal.sosfilt(self._sos_lp, shifted, zi=self._zi_lp)
        bb = filtered[::2]
        env = np.abs(bb).astype(np.float32) ** 2

        # FM quadrature discriminator
        z = np.concatenate(([self._prev_iq], bb))
        self._prev_iq = bb[-1]
        dphi = np.angle(z[1:] * np.conj(z[:-1]))

        # 11-tap moving average matched filter with inter-block tail
        joined = np.concatenate((self._ma_tail, dphi))
        self._ma_tail = dphi[-10:].copy()
        cs = np.cumsum(np.insert(joined, 0, 0.0))
        ma = ((cs[11:] - cs[:-11]) / 11.0).astype(np.float32)

        self._demod_buf = np.concatenate((self._demod_buf, ma))
        self._env_buf = np.concatenate((self._env_buf, env))

        packets_out: List[Dict[str, Any]] = []
        min_tail = self._max_packet_samples
        decoded_until = 0
        if self._demod_buf.size > self._sync_span + 16:
            scan_limit = self._demod_buf.size - self._sync_span - 8
            # Vectorized 48-tap zero-mean normalized correlation (step=2) — ~200x faster on Raspberry Pi
            idx = np.arange(0, scan_limit, 2, dtype=np.int64)
            if idx.size > 0:
                dot = np.zeros(idx.size, dtype=np.float32)
                s1 = np.zeros(idx.size, dtype=np.float32)
                s2 = np.zeros(idx.size, dtype=np.float32)
                buf = self._demod_buf
                for k in range(48):
                    v = buf[idx + self._sync_offsets[k]]
                    dot += v * self._sync_template[k]
                    s1 += v
                    s2 += v * v
                var = np.maximum(1e-8, s2 - (s1 * s1) * (1.0 / 48.0))
                corrs = dot / np.sqrt(var)
                hit_indices = np.flatnonzero(corrs >= 0.55)

                for h_i in hit_indices:
                    pos = int(idx[int(h_i)])
                    if pos < decoded_until:
                        continue
                    # Refine peak within +/- 3 samples at 1-sample resolution
                    best_pos = pos
                    best_corr = float(corrs[int(h_i)])
                    for cand in range(max(0, pos - 3), min(scan_limit, pos + 4)):
                        cseg = buf[cand + self._sync_offsets]
                        cc = cseg - np.mean(cseg)
                        cd = float(np.sqrt(np.sum(cc * cc)))
                        if cd > 1e-4:
                            val = float(np.dot(cc, self._sync_template)) / cd
                            if val > best_corr:
                                best_corr = val
                                best_pos = cand
                    # Try fine sub-sample alignment around sync end
                    sync_end = float(best_pos) + 48.0 * SPS
                    decoded = None
                    for sub in (0.0, -0.5, 0.5):
                        decoded = self._try_decode_at(sync_end + sub)
                        if decoded is not None:
                            break
                    if decoded is not None:
                        payload, fec_rec, rssi_db, snr_db, cfo_hz, end_pos = decoded
                        packets_out.append(
                            {
                                "payload": payload,
                                "fec_recovered": fec_rec,
                                "rssi_db": rssi_db,
                                "snr_db": snr_db,
                                "cfo_hz": cfo_hz,
                                "frequency_hz": self.center_hz,
                            }
                        )
                        decoded_until = max(decoded_until, max(pos + 2, int(end_pos) + 1))

        # Keep overlapping tail for un-decoded boundaries, but always drop already-decoded frames
        drop = max(decoded_until, max(0, self._demod_buf.size - min_tail))
        if drop > 0:
            self._demod_buf = self._demod_buf[drop:]
            self._env_buf = self._env_buf[drop:]

        return packets_out, wf_frame, noise_db, peak_db


class FlipperChatDecoder:
    """Reassembles CC1101 packets into plaintext or AES-256-GCM decrypted Flipper chat messages."""

    def __init__(self) -> None:
        self.frequency_hz: int = 433_920_000
        self.long_range: bool = True
        self.running: bool = False
        self.encryption_mode: str = "none"
        self._aes_key: Optional[bytes] = None
        self.key_fingerprint: Optional[str] = None

        self.messages: Deque[Dict[str, Any]] = deque(maxlen=MAX_HISTORY)
        self.packets: Deque[Dict[str, Any]] = deque(maxlen=MAX_HISTORY)
        self._raw_locked_payloads: Dict[int, bytes] = {}
        self._replay_counters: Dict[str, int] = {}

        self._msg_seq: int = 0
        self._pkt_seq: int = 0

        # Burst reassembly buffer
        self._burst_buf = bytearray()
        self._burst_last_ts: float = 0.0
        self._burst_freq_hz: int = 433_920_000
        self._burst_rssi_sum: float = 0.0
        self._burst_snr_sum: float = 0.0
        self._burst_cfo_sum: float = 0.0
        self._burst_pkt_count: int = 0
        self._burst_fec: bool = False

        # Telemetry stats
        self.packets_rx: int = 0
        self.crc_ok: int = 0
        self.fec_recovered_count: int = 0
        self.decrypted_count: int = 0
        self.locked_count: int = 0
        self.plaintext_count: int = 0
        self.replay_count: int = 0
        self.last_rssi_db: Optional[float] = None
        self.last_snr_db: Optional[float] = None
        self.last_cfo_hz: Optional[float] = None
        self.noise_floor_db: float = -75.0
        self.peak_db: float = -75.0

    def update_crypto(self, encryption_mode: str, secret: str = "") -> None:
        norm = (encryption_mode or "none").strip().lower()
        key = derive_esubghz_key(norm, secret)
        self.encryption_mode = norm if key is not None else "none"
        self._aes_key = key
        self.key_fingerprint = hashlib.sha256(key).hexdigest()[:8] if key is not None else None
        if key is not None:
            self._retroactive_unlock()

    def clear(self) -> None:
        self.messages.clear()
        self.packets.clear()
        self._raw_locked_payloads.clear()
        self._replay_counters.clear()
        self._burst_buf.clear()
        self._burst_pkt_count = 0
        self.packets_rx = 0
        self.crc_ok = 0
        self.fec_recovered_count = 0
        self.decrypted_count = 0
        self.locked_count = 0
        self.plaintext_count = 0
        self.replay_count = 0
        self.last_rssi_db = None
        self.last_snr_db = None
        self.last_cfo_hz = None

    def _split_sender_and_text(self, line: str) -> Tuple[str, str]:
        cleaned = _clean_chat_text(line.strip("\r\n\x00 "))
        if ":" in cleaned:
            prefix, rest = cleaned.split(":", 1)
            if 1 <= len(prefix.strip()) <= 28 and all(32 <= ord(ch) < 127 for ch in prefix):
                return prefix.strip(), rest.lstrip()
        return "Flipper Peer", cleaned

    def _try_decrypt_esubghz(self, raw: bytes) -> Optional[Tuple[str, str, int, bool]]:
        """Attempt esubghz_chat AES-256-GCM decryption. Returns (text, run_id_hex, counter, replay_warn)."""
        if self._aes_key is None:
            return None

        # Layout A (canonical twisted-pear/esubghz_chat):
        # run_id (8) || counter (4 BE) || iv (12) || tag (16) || ciphertext (>=1)
        if len(raw) >= 41:
            run_id = raw[:8]
            counter_bytes = raw[8:12]
            iv = raw[12:24]
            tag = raw[24:40]
            ct = raw[40:]
            pt = aes256_gcm_decrypt(self._aes_key, iv, ct, tag, aad=run_id + counter_bytes)
            if pt is not None:
                run_hex = run_id.hex()
                counter = int.from_bytes(counter_bytes, "big")
                prev = self._replay_counters.get(run_hex)
                replay_warn = prev is not None and counter <= prev
                if prev is None or counter > prev:
                    self._replay_counters[run_hex] = counter
                text = pt.decode("utf-8", errors="replace").strip("\r\n\x00 ")
                return text, run_hex, counter, replay_warn

        # Layout B (compat fallback): iv (12) || tag (16) || ciphertext, run_id(8)||counter(4) in plaintext
        if len(raw) >= 29:
            iv = raw[:12]
            tag = raw[12:28]
            ct = raw[28:]
            pt = aes256_gcm_decrypt(self._aes_key, iv, ct, tag, aad=b"")
            if pt is not None:
                if len(pt) > 12:
                    run_id = pt[:8]
                    counter = int.from_bytes(pt[8:12], "big")
                    msg_bytes = pt[12:]
                    run_hex = run_id.hex()
                    prev = self._replay_counters.get(run_hex)
                    replay_warn = prev is not None and counter <= prev
                    if prev is None or counter > prev:
                        self._replay_counters[run_hex] = counter
                    text = msg_bytes.decode("utf-8", errors="replace").strip("\r\n\x00 ")
                    return text, run_hex, counter, replay_warn
                text = pt.decode("utf-8", errors="replace").strip("\r\n\x00 ")
                return text, "", 0, False

        return None

    def _looks_printable_text(self, raw: bytes) -> bool:
        if not raw:
            return False
        printable = sum(1 for b in raw if b in (9, 10, 13, 27) or 32 <= b <= 126)
        return (printable / len(raw)) >= 0.85

    def _emit_message(
        self,
        raw: bytes,
        freq_hz: int,
        rssi_db: float,
        snr_db: float,
        cfo_hz: float,
        pkt_count: int,
        fec_recovered: bool,
        ts: float,
    ) -> None:
        if not raw:
            return

        # 1. Try AES-256-GCM if key is configured
        if self._aes_key is not None:
            dec = self._try_decrypt_esubghz(raw)
            if dec is not None:
                text, run_hex, counter, replay_warn = dec
                sender, body = self._split_sender_and_text(text)
                self._msg_seq += 1
                self.decrypted_count += 1
                if replay_warn:
                    self.replay_count += 1
                self.messages.append(
                    {
                        "id": self._msg_seq,
                        "ts": ts,
                        "sender": sender,
                        "text": body,
                        "status": "decrypted",
                        "frequency_hz": freq_hz,
                        "rssi_db": rssi_db,
                        "snr_db": snr_db,
                        "cfo_hz": cfo_hz,
                        "packet_count": pkt_count,
                        "fec_recovered": fec_recovered,
                        "replay_warning": replay_warn,
                        "run_id": run_hex or None,
                        "counter": counter if run_hex else None,
                        "raw_hex": raw[:64].hex(),
                        "byte_len": len(raw),
                    }
                )
                return

        # 2. Check if printable plaintext (subghz chat CLI or unencrypted esubghz_chat)
        if self._looks_printable_text(raw):
            decoded_str = raw.decode("utf-8", errors="replace")
            lines = [ln for ln in decoded_str.splitlines() if ln.strip("\r\n\x00 ")]
            if not lines:
                return
            for ln in lines:
                sender, body = self._split_sender_and_text(ln)
                self._msg_seq += 1
                self.plaintext_count += 1
                self.messages.append(
                    {
                        "id": self._msg_seq,
                        "ts": ts,
                        "sender": sender,
                        "text": body,
                        "status": "plaintext",
                        "frequency_hz": freq_hz,
                        "rssi_db": rssi_db,
                        "snr_db": snr_db,
                        "cfo_hz": cfo_hz,
                        "packet_count": pkt_count,
                        "fec_recovered": fec_recovered,
                        "replay_warning": False,
                        "run_id": None,
                        "counter": None,
                        "raw_hex": raw[:64].hex(),
                        "byte_len": len(raw),
                    }
                )
            return

        # 3. Binary / encrypted payload that could not be decrypted yet -> store as locked
        self._msg_seq += 1
        msg_id = self._msg_seq
        self.locked_count += 1
        self._raw_locked_payloads[msg_id] = bytes(raw)
        run_preview = raw[:8].hex() if len(raw) >= 12 else None
        self.messages.append(
            {
                "id": msg_id,
                "ts": ts,
                "sender": "Encrypted Node",
                "text": (
                    "Encrypted payload — key did not match GCM tag."
                    if self._aes_key is not None
                    else "Encrypted esubghz_chat message — enter password or hex key to unlock."
                ),
                "status": "locked",
                "frequency_hz": freq_hz,
                "rssi_db": rssi_db,
                "snr_db": snr_db,
                "cfo_hz": cfo_hz,
                "packet_count": pkt_count,
                "fec_recovered": fec_recovered,
                "replay_warning": False,
                "run_id": run_preview,
                "counter": int.from_bytes(raw[8:12], "big") if len(raw) >= 12 else None,
                "raw_hex": raw[:96].hex(),
                "byte_len": len(raw),
            }
        )

    def _retroactive_unlock(self) -> None:
        if self._aes_key is None or not self._raw_locked_payloads:
            return
        updated_msgs: List[Dict[str, Any]] = []
        for msg in self.messages:
            if msg["status"] == "locked" and msg["id"] in self._raw_locked_payloads:
                raw = self._raw_locked_payloads[msg["id"]]
                dec = self._try_decrypt_esubghz(raw)
                if dec is not None:
                    text, run_hex, counter, replay_warn = dec
                    sender, body = self._split_sender_and_text(text)
                    self.locked_count = max(0, self.locked_count - 1)
                    self.decrypted_count += 1
                    if replay_warn:
                        self.replay_count += 1
                    msg = {
                        **msg,
                        "sender": sender,
                        "text": body,
                        "status": "decrypted",
                        "replay_warning": replay_warn,
                        "run_id": run_hex or msg.get("run_id"),
                        "counter": counter if run_hex else msg.get("counter"),
                    }
                    del self._raw_locked_payloads[msg["id"]]
            updated_msgs.append(msg)
        self.messages.clear()
        self.messages.extend(updated_msgs)

    def flush_burst(self, force: bool = False, now: Optional[float] = None) -> bool:
        if not self._burst_buf:
            return False
        ts_now = now if now is not None else time.time()
        if not force and (ts_now - self._burst_last_ts) < BURST_TIMEOUT_S:
            return False

        n = max(1, self._burst_pkt_count)
        raw = bytes(self._burst_buf)
        self._emit_message(
            raw=raw,
            freq_hz=self._burst_freq_hz,
            rssi_db=round(self._burst_rssi_sum / n, 1),
            snr_db=round(self._burst_snr_sum / n, 1),
            cfo_hz=round(self._burst_cfo_sum / n, 1),
            pkt_count=n,
            fec_recovered=self._burst_fec,
            ts=self._burst_last_ts,
        )
        self._burst_buf.clear()
        self._burst_pkt_count = 0
        self._burst_rssi_sum = 0.0
        self._burst_snr_sum = 0.0
        self._burst_cfo_sum = 0.0
        self._burst_fec = False
        return True

    def ingest_packet(self, pkt: Dict[str, Any], now: Optional[float] = None) -> None:
        ts_now = now if now is not None else time.time()
        payload: bytes = pkt["payload"]
        fec_rec = bool(pkt.get("fec_recovered", False))
        rssi_db = float(pkt.get("rssi_db", -75.0))
        snr_db = float(pkt.get("snr_db", 0.0))
        cfo_hz = float(pkt.get("cfo_hz", 0.0))
        freq_hz = int(pkt.get("frequency_hz", self.frequency_hz))

        self.packets_rx += 1
        self.crc_ok += 1
        if fec_rec:
            self.fec_recovered_count += 1
        self.last_rssi_db = rssi_db
        self.last_snr_db = snr_db
        self.last_cfo_hz = cfo_hz

        self._pkt_seq += 1
        ascii_preview = "".join(chr(b) if 32 <= b <= 126 else "." for b in payload[:48])
        self.packets.append(
            {
                "id": self._pkt_seq,
                "ts": ts_now,
                "frequency_hz": freq_hz,
                "length": len(payload),
                "crc_ok": True,
                "fec_recovered": fec_rec,
                "rssi_db": rssi_db,
                "snr_db": snr_db,
                "cfo_hz": cfo_hz,
                "hex": payload.hex(),
                "ascii": ascii_preview,
            }
        )

        # If gap since last packet exceeded BURST_TIMEOUT_S, flush previous burst first
        if self._burst_buf and (ts_now - self._burst_last_ts) >= BURST_TIMEOUT_S:
            self.flush_burst(force=True, now=ts_now)

        self._burst_buf.extend(payload)
        self._burst_last_ts = ts_now
        self._burst_freq_hz = freq_hz
        self._burst_rssi_sum += rssi_db
        self._burst_snr_sum += snr_db
        self._burst_cfo_sum += cfo_hz
        self._burst_pkt_count += 1
        self._burst_fec = self._burst_fec or fec_rec

        # Immediate flush if encrypted burst already authenticates, or plaintext ends with newline/CR
        if self._aes_key is not None and self._try_decrypt_esubghz(bytes(self._burst_buf)) is not None:
            self.flush_burst(force=True, now=ts_now)
        elif (
            self._aes_key is None
            and (b"\n" in self._burst_buf or b"\r" in self._burst_buf)
            and self._looks_printable_text(bytes(self._burst_buf))
        ):
            self.flush_burst(force=True, now=ts_now)

    def snapshot(self) -> Dict[str, Any]:
        return {
            "running": self.running,
            "receive_only": True,
            "frequency_hz": self.frequency_hz,
            "long_range": self.long_range,
            "encryption_mode": self.encryption_mode,
            "key_configured": self._aes_key is not None,
            "key_fingerprint": self.key_fingerprint,
            "stats": {
                "packets_rx": self.packets_rx,
                "crc_ok": self.crc_ok,
                "fec_recovered": self.fec_recovered_count,
                "decrypted_count": self.decrypted_count,
                "locked_count": self.locked_count,
                "plaintext_count": self.plaintext_count,
                "replay_count": self.replay_count,
                "last_rssi_db": self.last_rssi_db,
                "last_snr_db": self.last_snr_db,
                "last_cfo_hz": self.last_cfo_hz,
                "noise_floor_db": self.noise_floor_db,
                "peak_db": self.peak_db,
            },
            "messages": list(self.messages),
            "packets": list(reversed(self.packets)),
        }


class FlipperChatService:
    """Async RTL-SDR Blog V4L service for passive Flipper Zero Sub-GHz Chat reception."""

    def __init__(self, on_error: Callable[[str], None]) -> None:
        self._on_error = on_error
        self._proc: Optional[asyncio.subprocess.Process] = None
        self._iq_task: Optional[asyncio.Task[None]] = None
        self._flush_task: Optional[asyncio.Task[None]] = None
        self._stderr_task: Optional[asyncio.Task[None]] = None
        self._listeners: Set[ChatSnapshotListener] = set()
        self._wf_listeners: Set[WaterfallListener] = set()
        self._running: bool = False
        self._demod: Optional[FlipperGfskDemodulator] = None
        self._decoder = FlipperChatDecoder()
        self._last_emit_ts: float = 0.0
        self._last_wf_ts: float = 0.0

    def subscribe(self, listener: ChatSnapshotListener) -> None:
        self._listeners.add(listener)

    def unsubscribe(self, listener: ChatSnapshotListener) -> None:
        self._listeners.discard(listener)

    def subscribe_waterfall(self, listener: WaterfallListener) -> None:
        self._wf_listeners.add(listener)

    def unsubscribe_waterfall(self, listener: WaterfallListener) -> None:
        self._wf_listeners.discard(listener)

    def snapshot(self) -> Dict[str, Any]:
        return self._decoder.snapshot()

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

    async def update_config(
        self,
        long_range: Optional[bool] = None,
        encryption_mode: Optional[str] = None,
        secret: Optional[str] = None,
    ) -> Dict[str, Any]:
        if long_range is not None:
            self._decoder.long_range = bool(long_range)
            if self._demod is not None:
                self._demod.set_long_range(bool(long_range))
        if encryption_mode is not None:
            self._decoder.update_crypto(encryption_mode, secret or "")
        await self.notify()
        return self.snapshot()

    async def clear(self) -> Dict[str, Any]:
        self._decoder.clear()
        await self.notify()
        return self.snapshot()

    async def start(
        self,
        frequency_hz: int = 433_920_000,
        gain_db: float = 44.5,
        bias_t: bool = False,
        long_range: bool = True,
        encryption_mode: Optional[str] = None,
        secret: Optional[str] = None,
    ) -> int:
        await self.stop()
        if not RTL_SDR_BIN.exists():
            raise RuntimeError(f"rtl_sdr binary missing at {RTL_SDR_BIN}")
        if frequency_hz < 500_000 or frequency_hz > 1_766_000_000:
            raise ValueError("Frequency outside RTL-SDR Blog V4L range (0.500 – 1766.000 MHz)")

        if encryption_mode is not None:
            self._decoder.update_crypto(encryption_mode, secret or "")

        if bias_t:
            set_bias_t_hardware(True)

        self._decoder.frequency_hz = int(frequency_hz)
        self._decoder.long_range = bool(long_range)
        self._demod = FlipperGfskDemodulator(center_hz=int(frequency_hz), long_range=bool(long_range))

        cmd = build_flipper_chat_iq_args(frequency_hz=int(frequency_hz), gain_db=gain_db)
        self._proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=get_subprocess_env(),
        )
        self._running = True
        self._decoder.running = True
        self._iq_task = asyncio.create_task(self._stream_iq())
        self._flush_task = asyncio.create_task(self._burst_flush_loop())
        self._stderr_task = asyncio.create_task(self._watch_stderr())
        await self.notify()
        return CHAT_IQ_RATE

    async def _stream_iq(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None and self._demod is not None
        chunk_bytes = CHAT_BLOCK_IQ_SAMPLES * 2
        loop = asyncio.get_running_loop()

        while self._running:
            try:
                raw = await self._proc.stdout.readexactly(chunk_bytes)
            except asyncio.IncompleteReadError:
                break
            except Exception:
                break

            packets, wf_frame, noise_db, peak_db = self._demod.process_uint8_iq(raw)
            self._decoder.noise_floor_db = noise_db
            self._decoder.peak_db = peak_db

            now = loop.time()
            if wf_frame is not None and self._wf_listeners and (now - self._last_wf_ts >= WATERFALL_INTERVAL_S):
                self._last_wf_ts = now
                dead_wf = []
                for listener in list(self._wf_listeners):
                    try:
                        await listener(wf_frame)
                    except Exception:
                        dead_wf.append(listener)
                for d in dead_wf:
                    self._wf_listeners.discard(d)

            if packets:
                for pkt in packets:
                    self._decoder.ingest_packet(pkt)
                self._last_emit_ts = now
                await self.notify()
            elif now - self._last_emit_ts >= IDLE_TELEMETRY_INTERVAL_S:
                self._last_emit_ts = now
                await self.notify()

    async def _burst_flush_loop(self) -> None:
        while self._running:
            await asyncio.sleep(0.06)
            if self._decoder.flush_burst(force=False):
                await self.notify()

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
            self._decoder.running = False
            msg = "\n".join(stderr_lines[-5:]) or f"rtl_sdr exited with code {rc}"
            self._on_error(msg)
            await self.notify()

    async def stop(self) -> None:
        self._running = False
        self._decoder.running = False
        self._decoder.flush_burst(force=True)
        for task in (self._iq_task, self._flush_task, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        self._iq_task = None
        self._flush_task = None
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
        await self.notify()
