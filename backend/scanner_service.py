"""Wideband RF Band Scanner & Signal Hunter for RTL-SDR Blog V4L.

Sweeps across any Hong Kong preset band or custom frequency range using `rtl_sdr`
at <= 2.048 MS/s, stitches a live wideband spectrum, detects active RF peaks above
threshold, and logs discovered signals for 1-click jump to Radio demodulation.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any, Callable, Coroutine, Dict, List, Optional, Set

import numpy as np

from backend.config import RTL_SDR_BIN, get_subprocess_env

ScannerListener = Callable[[Dict[str, Any]], Coroutine[Any, Any, None]]

SCANNER_BANDS: List[Dict[str, Any]] = [
    {
        "id": "hk-airband",
        "name": "HK Airband / VHHH ATC",
        "start_hz": 118_000_000,
        "end_hz": 136_975_000,
        "demod_mode": "AM",
        "bandwidth_hz": 10_000,
        "description": "Chek Lap Kok Tower, Approach, ATIS, and en-route aircraft voice (AM).",
    },
    {
        "id": "sat-vhf",
        "name": "Satellites & ISS (137–146 MHz)",
        "start_hz": 137_000_000,
        "end_hz": 146_000_000,
        "demod_mode": "NFM",
        "bandwidth_hz": 40_000,
        "description": "METEOR-M2 LRPT, NOAA APT, ORBCOMM, ISS SSTV & Amateur VHF satellites.",
    },
    {
        "id": "marine-vhf",
        "name": "HK Marine VHF & AIS",
        "start_hz": 156_000_000,
        "end_hz": 162_500_000,
        "demod_mode": "NFM",
        "bandwidth_hz": 12_500,
        "description": "Victoria Harbour VTS, ship-to-ship Ch 16, ferries, and AIS channels.",
    },
    {
        "id": "ism-433",
        "name": "433 MHz ISM / Sensors / Flipper",
        "start_hz": 432_800_000,
        "end_hz": 435_000_000,
        "demod_mode": "NFM",
        "bandwidth_hz": 25_000,
        "description": "Weather stations, keyfobs, LoRa, Flipper Zero, and 70 cm amateur.",
    },
    {
        "id": "hk-uhf-walkie",
        "name": "HK 409 MHz Walkie-Talkie / UHF",
        "start_hz": 409_500_000,
        "end_hz": 410_500_000,
        "demod_mode": "NFM",
        "bandwidth_hz": 12_500,
        "description": "Hong Kong license-free 409.75–409.9875 MHz 20-channel walkie-talkie band.",
    },
    {
        "id": "fm-broadcast",
        "name": "HK & PRD FM Broadcast",
        "start_hz": 87_500_000,
        "end_hz": 108_000_000,
        "demod_mode": "WFM",
        "bandwidth_hz": 200_000,
        "description": "RTHK, Commercial Radio, Metro Radio, and Greater Bay Area FM stations.",
    },
    {
        "id": "hf-shortwave",
        "name": "HF Shortwave (3–28 MHz)",
        "start_hz": 3_000_000,
        "end_hz": 28_000_000,
        "demod_mode": "AM",
        "bandwidth_hz": 10_000,
        "description": "International shortwave, maritime weather, aviation Volmet (V4L internal upconverter).",
    },
]

BAND_BY_ID: Dict[str, Dict[str, Any]] = {b["id"]: b for b in SCANNER_BANDS}


class BandScannerService:
    """Wideband RF spectrum sweep & active signal peak hunter."""

    def __init__(self, on_error: Callable[[str], None]) -> None:
        self._on_error = on_error
        self._listeners: Set[ScannerListener] = set()
        self._task: Optional[asyncio.Task[None]] = None
        self._running: bool = False

        self.band_id: str = "hk-airband"
        self.band_name: str = "HK Airband / VHHH ATC"
        self.start_hz: int = 118_000_000
        self.end_hz: int = 136_975_000
        self.demod_mode: str = "AM"
        self.bandwidth_hz: int = 10_000
        self.threshold_db: float = 10.0  # dB above local noise floor
        self.gain_db: float = 30.0

        self._sweep_count: int = 0
        self._progress: float = 0.0
        self._noise_floor_db: float = -75.0
        self._spectrum_bins: List[float] = []
        self._hits: Dict[int, Dict[str, Any]] = {}  # keyed by rounded 25 kHz bucket

    def subscribe(self, cb: ScannerListener) -> None:
        self._listeners.add(cb)

    def unsubscribe(self, cb: ScannerListener) -> None:
        self._listeners.discard(cb)

    async def _broadcast(self) -> None:
        snap = self.snapshot()
        dead = []
        for cb in list(self._listeners):
            try:
                await cb(snap)
            except Exception:
                dead.append(cb)
        for d in dead:
            self._listeners.discard(d)

    def snapshot(self) -> Dict[str, Any]:
        hits_sorted = sorted(
            self._hits.values(),
            key=lambda h: (-float(h["snr_db"]), -int(h["hits"])),
        )[:60]
        return {
            "running": self._running,
            "band_id": self.band_id,
            "band_name": self.band_name,
            "start_hz": self.start_hz,
            "end_hz": self.end_hz,
            "demod_mode": self.demod_mode,
            "bandwidth_hz": self.bandwidth_hz,
            "threshold_db": round(self.threshold_db, 1),
            "sweep_count": self._sweep_count,
            "progress": round(self._progress, 2),
            "noise_floor_db": round(self._noise_floor_db, 1),
            "spectrum": self._spectrum_bins,
            "hits": hits_sorted,
            "bands": SCANNER_BANDS,
        }

    async def clear_hits(self) -> Dict[str, Any]:
        self._hits.clear()
        await self._broadcast()
        return self.snapshot()

    async def start(
        self,
        band_id: Optional[str] = None,
        start_hz: Optional[int] = None,
        end_hz: Optional[int] = None,
        threshold_db: Optional[float] = None,
        gain_db: float = 30.0,
        bias_t: bool = False,
    ) -> int:
        _ = bias_t
        await self.stop()

        if band_id and band_id in BAND_BY_ID:
            b = BAND_BY_ID[band_id]
            self.band_id = b["id"]
            self.band_name = b["name"]
            self.start_hz = int(start_hz or b["start_hz"])
            self.end_hz = int(end_hz or b["end_hz"])
            self.demod_mode = str(b["demod_mode"])
            self.bandwidth_hz = int(b["bandwidth_hz"])
        else:
            self.band_id = band_id or "custom"
            self.start_hz = max(500_000, int(start_hz or self.start_hz))
            self.end_hz = min(1_766_000_000, int(end_hz or self.end_hz))
            if self.end_hz <= self.start_hz:
                self.end_hz = self.start_hz + 2_000_000
            self.band_name = f"Custom ({self.start_hz / 1e6:.2f}–{self.end_hz / 1e6:.2f} MHz)"

        if threshold_db is not None:
            self.threshold_db = max(3.0, min(30.0, float(threshold_db)))
        self.gain_db = float(gain_db)
        self._sweep_count = 0
        self._progress = 0.0
        self._hits.clear()
        self._running = True
        self._task = asyncio.create_task(self._sweep_loop())
        await self._broadcast()
        return 2_048_000

    async def stop(self) -> None:
        self._running = False
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        await self._broadcast()

    async def _capture_slice_db(self, center_hz: int, iq_rate: int = 2_048_000) -> Optional[np.ndarray]:
        """Capture a short 64k-sample IQ burst via rtl_sdr and return 512-bin power spectrum (dBFS)."""
        num_samples = 65_536
        cmd = [
            str(RTL_SDR_BIN),
            "-f",
            str(center_hz),
            "-s",
            str(iq_rate),
            "-g",
            f"{self.gain_db:.1f}",
            "-n",
            str(num_samples),
            "-",
        ]
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=get_subprocess_env(),
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=5.0)
        except asyncio.TimeoutError:
            proc.kill()
            return None

        if proc.returncode != 0 or len(stdout) < 4096:
            err = stderr.decode("utf-8", errors="ignore").strip()
            if err:
                self._on_error(err)
            return None

        u8 = np.frombuffer(stdout, dtype=np.uint8).astype(np.float32)
        iq = ((u8[0::2] - 127.5) + 1j * (u8[1::2] - 127.5)) / 127.5
        iq = iq - np.mean(iq)

        # Welch-averaged 512-point FFT across chunks for clean low-variance spectrum
        fft_n = 512
        win = np.hanning(fft_n).astype(np.float32)
        n_frames = max(1, min(32, iq.size // fft_n))
        acc = np.zeros(fft_n, dtype=np.float64)
        for i in range(n_frames):
            seg = iq[i * fft_n : (i + 1) * fft_n]
            if seg.size < fft_n:
                break
            spec = np.fft.fftshift(np.fft.fft(seg * win))
            acc += (np.abs(spec) / float(fft_n)) ** 2
        pwr_db = 10.0 * np.log10(acc / float(n_frames) + 1e-12)
        # Suppress center DC bin slightly by interpolating neighbors
        mid = fft_n // 2
        pwr_db[mid] = 0.5 * (pwr_db[mid - 1] + pwr_db[mid + 1])
        return pwr_db.astype(np.float32)

    async def _sweep_loop(self) -> None:
        iq_rate = 2_048_000
        usable_bw = 1_600_000  # Keep middle 78% of each 2.048 MHz slice
        out_bins = 256

        try:
            while self._running:
                span = max(usable_bw, self.end_hz - self.start_hz)
                centers: List[int] = []
                c = self.start_hz + usable_bw // 2
                while c - usable_bw // 2 < self.end_hz:
                    centers.append(int(c))
                    c += usable_bw
                if not centers:
                    centers = [int((self.start_hz + self.end_hz) // 2)]

                all_freqs: List[np.ndarray] = []
                all_db: List[np.ndarray] = []

                for idx, center_hz in enumerate(centers):
                    if not self._running:
                        return
                    pwr = await self._capture_slice_db(center_hz, iq_rate=iq_rate)
                    if pwr is None:
                        if not self._running:
                            return
                        await asyncio.sleep(0.5)
                        continue

                    fft_n = pwr.size
                    freqs = np.linspace(center_hz - iq_rate / 2.0, center_hz + iq_rate / 2.0, fft_n, endpoint=False)
                    lo_f = max(float(self.start_hz), center_hz - usable_bw / 2.0)
                    hi_f = min(float(self.end_hz), center_hz + usable_bw / 2.0)
                    mask = (freqs >= lo_f) & (freqs <= hi_f)
                    if np.any(mask):
                        all_freqs.append(freqs[mask])
                        all_db.append(pwr[mask])

                    self._progress = (idx + 1) / float(len(centers))
                    if len(centers) > 2 and (idx % 2 == 1):
                        await self._broadcast()

                if all_freqs and self._running:
                    f_cat = np.concatenate(all_freqs)
                    db_cat = np.concatenate(all_db)
                    order = np.argsort(f_cat)
                    f_cat = f_cat[order]
                    db_cat = db_cat[order]

                    noise_floor = float(np.median(db_cat))
                    self._noise_floor_db = noise_floor

                    # Downsample to 256 display bins using max-hold per bin so narrow signals stay visible
                    edges = np.linspace(float(self.start_hz), float(self.end_hz), out_bins + 1)
                    binned: List[float] = []
                    for b_i in range(out_bins):
                        m = (f_cat >= edges[b_i]) & (f_cat < edges[b_i + 1])
                        if np.any(m):
                            binned.append(round(float(np.max(db_cat[m])), 1))
                        else:
                            binned.append(round(noise_floor, 1))
                    self._spectrum_bins = binned

                    # Peak detection: local maxima exceeding noise_floor + threshold_db
                    now = time.time()
                    thresh = noise_floor + self.threshold_db
                    for i in range(1, db_cat.size - 1):
                        val = float(db_cat[i])
                        if val >= thresh and val >= float(db_cat[i - 1]) and val >= float(db_cat[i + 1]):
                            freq_hz = int(round(float(f_cat[i]) / 12_500.0) * 12_500)
                            bucket = int(round(freq_hz / 25_000.0) * 25_000)
                            snr = round(val - noise_floor, 1)
                            prev = self._hits.get(bucket)
                            if prev is None:
                                self._hits[bucket] = {
                                    "frequency_hz": freq_hz,
                                    "peak_db": round(val, 1),
                                    "snr_db": snr,
                                    "hits": 1,
                                    "last_seen": round(now, 1),
                                    "demod_mode": self.demod_mode,
                                    "bandwidth_hz": self.bandwidth_hz,
                                }
                            else:
                                prev["hits"] = int(prev["hits"]) + 1
                                prev["last_seen"] = round(now, 1)
                                if val > float(prev["peak_db"]):
                                    prev["peak_db"] = round(val, 1)
                                    prev["snr_db"] = snr
                                    prev["frequency_hz"] = freq_hz

                    self._sweep_count += 1
                    self._progress = 1.0
                    await self._broadcast()

                await asyncio.sleep(0.25)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if self._running:
                self._running = False
                self._on_error(str(exc))
                await self._broadcast()
