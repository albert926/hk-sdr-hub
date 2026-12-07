"""Automated backend and hardware-rule tests for HK SDR Hub."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from backend.adsb_service import AdsbService
from backend.ais_service import AisService
from backend.config import DEFAULT_SAMPLE_RATE, MAX_STABLE_SAMPLE_RATE, get_antenna_coach, load_presets
from backend.main import app
from backend.radio_service import AudioDspChain, build_rtl_fm_args

REPO_ROOT = Path(__file__).resolve().parent.parent


def test_presets_completeness_and_v4l_safety() -> None:
    presets = load_presets()
    channels = presets["channels"]
    assert len(channels) == 38

    names = {c["name"] for c in channels}
    required = {
        "VHHH Arrival ATIS",
        "VHHH Departure ATIS",
        "Hong Kong VHF VOLMET (24/7 Regional Weather)",
        "Hong Kong Approach (Primary)",
        "Hong Kong Tower North",
        "Aviation Guard / Emergency",
        "Marine Ch 16 (Distress, Safety & Calling)",
        "AIS Channel 87B (AIS 1)",
        "AIS Channel 88B (AIS 2)",
        "CR1 (Commercial Radio 1 - Mt Gough)",
        "RTHK Radio 2 (Mt Gough)",
        "RTHK Radio 3 (English AM/MW)",
        "RTHK Radio 5 (AM/MW)",
        "Hong Kong HF VOLMET 6 MHz (H+15 & H+45)",
        "HKO South China Coastal Waters Marine Weather (SSB)",
        "Mode-S / ADS-B Aircraft Transponders",
    }
    assert required.issubset(names)

    for ch in channels:
        assert ch["direct_sampling"] is False
        assert 500_000 <= ch["frequency_hz"] <= 1_766_000_000


def test_never_direct_sampling_in_cli_args() -> None:
    for freq, mode, bw in [
        (567_000, "AM", 9000),
        (6_679_000, "USB", 2800),
        (94_800_000, "WFM", 200000),
        (119_100_000, "AM", 10000),
        (156_800_000, "NFM", 12500),
    ]:
        args = build_rtl_fm_args(freq, mode, bw, gain_db=28.0, squelch_db=-70.0, bias_t=False)
        joined = " ".join(args)
        assert "direct" not in joined.lower()
        assert "-T" not in args
        s_val = int(args[args.index("-s") + 1])
        if "-r" in args:
            r_val = int(args[args.index("-r") + 1])
            assert r_val <= s_val

    args_biast = build_rtl_fm_args(119_100_000, "AM", 10000, gain_db=28.0, squelch_db=-70.0, bias_t=True)
    assert "-T" in args_biast


def test_sample_rate_and_antenna_coach() -> None:
    assert DEFAULT_SAMPLE_RATE == 2_400_000
    assert DEFAULT_SAMPLE_RATE <= MAX_STABLE_SAMPLE_RATE == 2_560_000

    assert get_antenna_coach("adsb")["id"] == "adsb"
    assert get_antenna_coach("adsb")["leg_cm_min"] == 6.5
    assert get_antenna_coach("ais")["id"] == "marine"
    assert get_antenna_coach("ais")["leg_cm_min"] == 44.0
    assert get_antenna_coach("radio", 119_100_000)["id"] == "airband"
    assert get_antenna_coach("radio", 94_800_000)["id"] == "fm"
    hf = get_antenna_coach("radio", 6_679_000)
    assert hf["id"] == "hf"
    assert hf["upconverter_active"] is True
    assert hf["direct_sampling"] is False


def test_audio_dsp_chain_50us_and_ssb() -> None:
    for mode, bw in [("WFM", 200000), ("NFM", 12500), ("AM", 10000), ("USB", 2800)]:
        chain = AudioDspChain(mode, bandwidth_hz=bw)
        n_in = 2048 // chain.upsample_factor
        t = np.arange(n_in, dtype=np.float64) / float(chain.in_rate)
        tone = (np.sin(2 * np.pi * 1000.0 * t) * 12000).astype(np.int16).tobytes()
        out, rms_db, bars = chain.process(tone)
        assert len(out) == 2048 * 2
        assert -40.0 < rms_db <= 0.0
        assert len(bars) == 24
        assert max(bars) > 0.2


def test_adsb_and_ais_parsers() -> None:
    adsb = AdsbService(on_error=lambda _: None)
    adsb._process_aircraft_json(
        {
            "now": 1700000000.0,
            "messages": 420,
            "aircraft": [
                {
                    "hex": "780a1b",
                    "flight": "CPA101  ",
                    "lat": 22.308,
                    "lon": 113.9185,
                    "alt_baro": 3500,
                    "gs": 165.4,
                    "track": 72.0,
                    "baro_rate": -700,
                    "squawk": "4512",
                    "rssi": -14.2,
                }
            ],
        }
    )
    snap = adsb.snapshot()
    assert snap["aircraft_count"] == 1
    ac = snap["aircraft"][0]
    assert ac["hex"] == "780A1B"
    assert ac["callsign"] == "CPA101"
    assert ac["dist_nm"] is not None and ac["dist_nm"] > 10.0

    ais = AisService(on_error=lambda _: None)
    ais.ingest_ais_json(
        {
            "mmsi": 477123400,
            "shipname": "STAR FERRY",
            "shiptype": 60,
            "shiptype_text": "Passenger",
            "lat": 22.291,
            "lon": 114.169,
            "speed": 11.4,
            "course": 182.0,
            "heading": 180,
            "destination": "CENTRAL",
            "channel": "A",
            "signalpower": -18.5,
        }
    )
    ais_snap = ais.snapshot()
    assert ais_snap["vessel_count"] == 1
    ship = ais_snap["vessels"][0]
    assert ship["shipname"] == "STAR FERRY"
    assert ship["vessel_class"] == "passenger"
    assert ship["channel"] == "A"


def test_api_status_and_biast_guard() -> None:
    client = TestClient(app)
    res = client.get("/api/status")
    assert res.status_code == 200
    data = res.json()
    assert data["bias_t"] is False
    assert data["direct_sampling"] is False
    assert data["sample_rate_hz"] <= MAX_STABLE_SAMPLE_RATE

    # Enabling Bias-T without explicit confirm_bias_t must be rejected
    bad = client.post("/api/hardware/settings", json={"bias_t": True, "confirm_bias_t": False})
    assert bad.status_code == 400
    assert client.get("/api/status").json()["bias_t"] is False

    rel = client.post("/api/hardware/release")
    assert rel.status_code == 200
    assert rel.json()["released_for_sdrpp"] is True
    assert rel.json()["mode"] == "idle"
