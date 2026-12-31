"""Pure-Python Live Space Weather & HF/VHF Propagation Service (zero numpy/scipy deps).

Fetches live NOAA SWPC solar & geomagnetic telemetry (cached 5 min) so operators
can see real-time Solar Flux (SFI), Kp geomagnetic storm index, R/S/G NOAA scales,
and HF/VHF/Satellite radio propagation conditions for Hong Kong without touching the SDR.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any, Dict, List, Optional

import httpx

_CACHE_TTL_S = 300.0


class SpaceWeatherService:
    """Fetches and caches live NOAA Space Weather Prediction Center (SWPC) telemetry."""

    def __init__(self) -> None:
        self._cached: Optional[Dict[str, Any]] = None
        self._fetched_at: float = 0.0

    @staticmethod
    def _compute_band_conditions(sfi: float, kp: float, r_scale: int) -> List[Dict[str, Any]]:
        """Estimate HF, VHF satellite, and GPS L1 radio conditions from SFI, Kp, and R-scale."""
        def _rate(score: float) -> str:
            if score >= 75:
                return "Good"
            if score >= 45:
                return "Fair"
            return "Poor"

        blackout_penalty = r_scale * 22.0
        storm_penalty = max(0.0, (kp - 3.0) * 14.0)

        hf_low = max(10.0, min(100.0, 82.0 - storm_penalty - blackout_penalty * 0.8))
        hf_mid = max(10.0, min(100.0, 55.0 + (sfi - 90.0) * 0.35 - storm_penalty - blackout_penalty))
        hf_high = max(10.0, min(100.0, 35.0 + (sfi - 85.0) * 0.55 - storm_penalty * 1.1 - blackout_penalty))
        vhf_sat = max(25.0, min(100.0, 94.0 - max(0.0, (kp - 5.0) * 12.0)))
        gps_l1 = max(20.0, min(100.0, 92.0 - max(0.0, (kp - 4.0) * 14.0) - r_scale * 8.0))

        return [
            {
                "band": "80m–40m (3.5–7.3 MHz)",
                "rating": _rate(hf_low),
                "score": round(hf_low),
                "note": "Regional Asia/Pacific NVIS & nighttime shortwave.",
            },
            {
                "band": "30m–20m (10–14 MHz)",
                "rating": _rate(hf_mid),
                "score": round(hf_mid),
                "note": "Primary worldwide DX & maritime HF utility band.",
            },
            {
                "band": "17m–10m (18–29 MHz)",
                "rating": _rate(hf_high),
                "score": round(hf_high),
                "note": "Improves strongly when Solar Flux (SFI) > 130.",
            },
            {
                "band": "VHF Satellites (137–146 MHz)",
                "rating": _rate(vhf_sat),
                "score": round(vhf_sat),
                "note": "METEOR-M2, ISS SSTV & amateur sats (unaffected unless G3+ storm).",
            },
            {
                "band": "GPS L1 & L-Band (1.5–1.7 GHz)",
                "rating": _rate(gps_l1),
                "score": round(gps_l1),
                "note": "Ionospheric scintillation risk increases when Kp >= 5.",
            },
        ]

    async def get_snapshot(self, force_refresh: bool = False) -> Dict[str, Any]:
        now = time.time()
        if not force_refresh and self._cached is not None and (now - self._fetched_at) < _CACHE_TTL_S:
            return self._cached

        kp_val = 2.0
        kp_time = ""
        sfi_val = 145.0
        r_scale = 0
        s_scale = 0
        g_scale = 0
        solar_wind_kms: Optional[float] = None
        source = "fallback"

        urls = {
            "kp": "https://services.swpc.noaa.gov/json/planetary_k_index_1m.json",
            "sfi": "https://services.swpc.noaa.gov/json/f107_cm_flux.json",
            "scales": "https://services.swpc.noaa.gov/products/noaa-scales.json",
            "wind": "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json",
        }

        try:
            async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
                keys = list(urls.keys())
                resps = await asyncio.gather(*(client.get(urls[k]) for k in keys), return_exceptions=True)
                data_map: Dict[str, Any] = {}
                for k, r in zip(keys, resps):
                    if isinstance(r, httpx.Response) and r.status_code == 200:
                        try:
                            data_map[k] = r.json()
                            source = "noaa_swpc"
                        except Exception:
                            pass

                # Parse Kp index
                kp_list = data_map.get("kp")
                if isinstance(kp_list, list) and kp_list:
                    latest = kp_list[-1]
                    if isinstance(latest, dict):
                        kp_val = float(latest.get("estimated_kp") or latest.get("kp_index") or kp_val)
                        kp_time = str(latest.get("time_tag") or "")

                # Parse 10.7 cm Solar Flux
                sfi_list = data_map.get("sfi")
                if isinstance(sfi_list, list) and sfi_list:
                    latest = sfi_list[-1]
                    if isinstance(latest, dict) and latest.get("flux") is not None:
                        sfi_val = float(latest["flux"])

                # Parse NOAA R/S/G scales
                scales = data_map.get("scales")
                if isinstance(scales, dict):
                    cur = scales.get("0") or {}
                    if isinstance(cur, dict):
                        r_scale = int((cur.get("R") or {}).get("Scale") or 0)
                        s_scale = int((cur.get("S") or {}).get("Scale") or 0)
                        g_scale = int((cur.get("G") or {}).get("Scale") or 0)

                # Parse Solar Wind Speed
                wind = data_map.get("wind")
                if isinstance(wind, dict) and wind.get("WindSpeed") is not None:
                    solar_wind_kms = float(wind["WindSpeed"])
        except Exception:
            pass

        if kp_val >= 5.0:
            geomag_label = f"Geomagnetic Storm (G{max(1, g_scale)})"
        elif kp_val >= 4.0:
            geomag_label = "Active"
        else:
            geomag_label = "Quiet"

        payload = {
            "timestamp": round(now, 1),
            "source": source,
            "kp_index": round(kp_val, 2),
            "kp_time": kp_time,
            "geomag_label": geomag_label,
            "solar_flux_sfi": round(sfi_val, 1),
            "solar_wind_kms": round(solar_wind_kms, 1) if solar_wind_kms is not None else None,
            "noaa_scales": {
                "R": r_scale,
                "S": s_scale,
                "G": g_scale,
            },
            "bands": self._compute_band_conditions(sfi_val, kp_val, r_scale),
        }
        self._cached = payload
        self._fetched_at = now
        return payload
