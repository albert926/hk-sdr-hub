"""Automated backend and hardware-rule tests for HK SDR Hub."""

from __future__ import annotations

import numpy as np
from fastapi.testclient import TestClient

from backend.adsb_service import AdsbService
from backend.ais_service import AisService
from backend.config import (
    DEFAULT_SAMPLE_RATE,
    MAX_STABLE_SAMPLE_RATE,
    get_antenna_coach,
    get_fm_networks_sorted,
    load_presets,
)
from backend.enrichment import decode_icao_country, decode_mmsi_info
from backend.gps_service import GPS_SAMPLE_RATE, acquire_gps_prns, sample_ca_code_2048
from backend.main import app
from backend.radio_service import IqDspEngine, build_rtl_sdr_iq_args


def test_presets_and_fm_networks_completeness() -> None:
    presets = load_presets()
    channels = presets["channels"]
    assert len(channels) == 60

    fm_nets = get_fm_networks_sorted(22.275, 114.162)  # Near Mt Gough / Central
    assert len(fm_nets) >= 14
    net_ids = {n["id"] for n in fm_nets}
    assert {"cr1", "cr2", "rthk1", "rthk2", "rthk4", "metro-info", "metro-finance", "rthk-rgb", "sz-music", "macau-radio"}.issubset(net_ids)

    # CR1 has all 7 primary OFCA sites
    cr1 = next(n for n in fm_nets if n["id"] == "cr1")
    assert len(cr1["transmitters"]) == 7
    assert cr1["best_tx"]["site"] == "Mount Gough"

    # Near Tuen Mun, Castle Peak should rank stronger than Mount Gough for CR1
    fm_tm = get_fm_networks_sorted(22.391, 113.972)
    cr1_tm = next(n for n in fm_tm if n["id"] == "cr1")
    assert cr1_tm["best_tx"]["site"] == "Castle Peak"

    for ch in channels:
        assert ch["direct_sampling"] is False
        assert 500_000 <= ch["frequency_hz"] <= 1_766_000_000


def test_never_direct_sampling_in_iq_args() -> None:
    for freq in (567_000, 6_679_000, 94_800_000, 119_100_000, 156_800_000, 1_575_420_000):
        args = build_rtl_sdr_iq_args(freq, iq_rate=1_024_000, gain_db=28.0)
        assert "-D" not in args
        assert "direct" not in " ".join(args).lower()


def test_sample_rate_and_antenna_coach() -> None:
    assert DEFAULT_SAMPLE_RATE == 2_400_000
    assert DEFAULT_SAMPLE_RATE <= MAX_STABLE_SAMPLE_RATE == 2_560_000

    assert get_antenna_coach("adsb")["id"] == "adsb"
    assert get_antenna_coach("ais")["id"] == "marine"
    assert get_antenna_coach("gps")["id"] == "gps"
    assert get_antenna_coach("radio", 119_100_000)["id"] == "airband"
    assert get_antenna_coach("radio", 94_800_000)["id"] == "fm"
    hf = get_antenna_coach("radio", 6_679_000)
    assert hf["id"] == "hf"
    assert hf["upconverter_active"] is True
    assert hf["direct_sampling"] is False


def test_iq_waterfall_and_audio_demod_standard_and_eco() -> None:
    for eco in (False, True):
        for mode, bw in [("WFM", 200000), ("NFM", 12500), ("AM", 10000), ("USB", 2800)]:
            engine = IqDspEngine(center_hz=94_800_000, demod_mode=mode, bandwidth_hz=bw, squelch_db=-100.0, eco_mode=eco)
            n = engine.block_iq_samples
            t = np.arange(n, dtype=np.float64) / float(engine.iq_rate)
            # Synthesize FM/AM modulated RF carrier near zero IF
            mod = 0.6 * np.sin(2.0 * np.pi * 1000.0 * t)
            if mode == "AM":
                rf = (0.5 + 0.3 * np.sin(2.0 * np.pi * 1000.0 * t)) * np.exp(1j * 0.0)
            elif mode == "USB":
                rf = 0.4 * np.exp(1j * 2.0 * np.pi * 1200.0 * t)
            else:
                phase = np.cumsum(mod) * (2.0 * np.pi * (40_000.0 if mode == "WFM" else 3_000.0) / engine.iq_rate)
                rf = 0.6 * np.exp(1j * phase)

            u8_i = np.clip(np.real(rf) * 90.0 + 127.5, 0, 255).astype(np.uint8)
            u8_q = np.clip(np.imag(rf) * 90.0 + 127.5, 0, 255).astype(np.uint8)
            interleaved = np.empty(n * 2, dtype=np.uint8)
            interleaved[0::2] = u8_i
            interleaved[1::2] = u8_q

            # Run 2 blocks so eco_mode (every 2nd block) also emits waterfall
            pcm, rms_db, bars, wf = engine.process_uint8_iq(interleaved.tobytes())
            pcm2, rms_db2, bars2, wf2 = engine.process_uint8_iq(interleaved.tobytes())
            wf_out = wf2 or wf

            assert len(pcm2) > 1000
            assert -90.0 <= rms_db2 <= 0.0
            assert len(bars2) == 24
            assert wf_out is not None
            assert len(wf_out["bins"]) == (128 if eco else 256)


def test_gps_l1_prn_acquisition_math() -> None:
    # Synthesize 8 ms of noisy GPS L1 signal containing PRN 7 with +1500 Hz Doppler and code offset 320
    rng = np.random.default_rng(42)
    code = np.roll(sample_ca_code_2048(7), 320)
    epochs = np.tile(code, 8)
    t = np.arange(epochs.size, dtype=np.float64) / float(GPS_SAMPLE_RATE)
    signal_iq = 0.25 * epochs * np.exp(1j * 2.0 * np.pi * 1500.0 * t)
    noise = (rng.normal(0, 1.0, epochs.size) + 1j * rng.normal(0, 1.0, epochs.size)) * 0.6

    res = acquire_gps_prns((signal_iq + noise).astype(np.complex64), GPS_SAMPLE_RATE, eco_mode=False)
    prn7 = next(s for s in res["satellites"] if s["prn"] == 7)
    assert prn7["detected"] is True
    assert prn7["snr_ratio"] > 5.0
    assert abs(prn7["doppler_hz"] - 1500) <= 500
    assert prn7["code_phase"] == 320

    # Pure thermal noise must produce zero false-positive satellite detections
    pure_noise = (rng.normal(0, 0.01, 41000) + 1j * rng.normal(0, 0.01, 41000)).astype(np.complex64)
    noise_res = acquire_gps_prns(pure_noise, GPS_SAMPLE_RATE, eco_mode=False)
    assert noise_res["detected_count"] == 0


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
    assert snap["aircraft"][0]["callsign"] == "CPA101"

    ais = AisService(on_error=lambda _: None)
    ais.ingest_ais_json(
        {
            "mmsi": 477123400,
            "imo": 9474060,
            "shipname": "STAR FERRY",
            "shiptype": 60,
            "shiptype_text": "Passenger",
            "to_bow": 15,
            "to_stern": 15,
            "to_port": 4,
            "to_starboard": 4,
            "draught": 2.8,
            "eta": "12-07T18:30Z",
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
    assert ship["imo"] == 9474060
    assert ship["length_m"] == 30
    assert ship["beam_m"] == 8
    assert ship["draught_m"] == 2.8


def test_offline_icao_and_mmsi_decoders() -> None:
    assert "China / Hong Kong" in decode_icao_country("780A1B")
    assert decode_icao_country("A12345") == "United States"
    assert decode_mmsi_info("477995700") == ("Hong Kong SAR", "Vessel")
    assert decode_mmsi_info("412123456") == ("China", "Vessel")
    assert decode_mmsi_info("004771000") == ("Hong Kong SAR", "Coast / VTS Base Station")


def test_api_location_eco_and_biast_guard() -> None:
    client = TestClient(app)
    res = client.get("/api/status")
    assert res.status_code == 200
    data = res.json()
    assert data["bias_t"] is False
    assert data["direct_sampling"] is False
    assert data["sample_rate_hz"] <= MAX_STABLE_SAMPLE_RATE

    bad = client.post("/api/hardware/settings", json={"bias_t": True, "confirm_bias_t": False})
    assert bad.status_code == 400

    eco_on = client.post("/api/hardware/settings", json={"eco_mode": True})
    assert eco_on.status_code == 200
    assert eco_on.json()["eco_mode"] is True

    eco_off = client.post("/api/hardware/settings", json={"eco_mode": False})
    assert eco_off.status_code == 200
    assert eco_off.json()["eco_mode"] is False

    loc = client.post("/api/location", json={"lat": 22.39, "lon": 113.97, "source": "browser"})
    assert loc.status_code == 200
    assert loc.json()["fm_networks"][0]["transmitters"][0]["distance_km"] < 20.0

    rel = client.post("/api/hardware/release")
    assert rel.status_code == 200
    assert rel.json()["released_for_sdrpp"] is True

    # While paused, mode transitions must be rejected until explicit resume
    blocked = client.post("/api/mode/adsb", json={})
    assert blocked.status_code == 409

    res = client.post("/api/hardware/resume")
    assert res.status_code == 200
    assert res.json()["released_for_sdrpp"] is False


def test_relay_hub_host_and_client_flow() -> None:
    from backend.relay_server import app as relay_app

    client = TestClient(relay_app)
    offline = client.get("/api/status").json()
    assert offline["relay_mode"] is True
    assert offline["host_online"] is False
    assert offline["usb_conflict"] == "host_offline"

    no_host = client.post("/api/mode/adsb", json={})
    assert no_host.status_code == 503

    with client.websocket_connect("/ws/host?name=MacBook-V4L") as host_ws:
        init_sub = host_ws.receive_json()
        assert init_sub["type"] == "subscribers"
        assert init_sub["data"]["audio"] == 0

        host_ws.send_json({"type": "ping"})
        pong = host_ws.receive_json()
        assert pong == {"type": "pong"}

        host_ws.send_json(
            {
                "type": "status",
                "data": {
                    "mode": "adsb",
                    "gain_db": 36.0,
                    "sample_rate_hz": 2400000,
                    "bias_t": False,
                    "direct_sampling": False,
                    "eco_mode": False,
                    "dongle_connected": True,
                    "dongle_name": "RTL-SDR Blog V4L (R828S)",
                    "user_lat": 22.3193,
                    "user_lon": 114.1694,
                    "location_source": "default_hk",
                },
            }
        )
        host_ws.send_json(
            {
                "type": "adsb",
                "data": {"running": True, "aircraft_count": 1, "with_pos_count": 1, "aircraft": [{"hex": "780a1b"}]},
            }
        )
        online = client.get("/api/status").json()
        assert online["relay_mode"] is True
        assert online["host_online"] is True
        assert online["host_name"] == "MacBook-V4L"
        assert online["mode"] == "adsb"
        assert online["antenna_coach"]["id"] == "adsb"

        snap = client.get("/api/adsb/snapshot").json()
        assert snap["aircraft_count"] == 1

    after_close = client.get("/api/status").json()
    assert after_close["host_online"] is False
    assert after_close["usb_conflict"] == "host_offline"
    assert client.get("/api/adsb/snapshot").json()["running"] is False

    # Verify server-side FM scan enrichment from browser/lightweight hoster
    import asyncio
    import json
    import httpx
    from backend.relay_server import hub

    class _FakeHostWs:
        def __init__(self) -> None:
            self.sent: list[dict] = []

        async def send_text(self, text: str) -> None:
            msg = json.loads(text)
            self.sent.append(msg)
            if msg.get("type") == "cmd" and msg.get("path") == "/api/radio/scan-fm":
                hub.resolve_command(
                    {
                        "type": "cmd_res",
                        "id": msg["id"],
                        "status": 200,
                        "body": {"scanned_count": 1, "measured_db": {"94800000": -18.5}},
                    }
                )

    async def _run_scan_check() -> None:
        fake_ws = _FakeHostWs()
        hub.host_ws = fake_ws  # type: ignore[assignment]
        hub.latest_status = {"mode": "idle", "user_lat": 22.3193, "user_lon": 114.1694}
        q_audio: asyncio.Queue = asyncio.Queue()
        hub.audio_queues.add(q_audio)
        try:
            await hub.send_subscribers()
            assert fake_ws.sent[-1]["type"] == "subscribers"
            assert fake_ws.sent[-1]["data"]["audio"] == 1

            transport = httpx.ASGITransport(app=relay_app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
                scan_res = await ac.post("/api/radio/scan-fm")
                assert scan_res.status_code == 200
                scan_json = scan_res.json()
                assert scan_json["scanned_count"] == 1
                assert len(scan_json["fm_networks"]) >= 14
        finally:
            hub.audio_queues.discard(q_audio)
            hub.host_ws = None
            hub.latest_status = None

    asyncio.run(_run_scan_check())


def test_gps_capture_uses_sync_mode_and_relay_offline_location() -> None:
    from backend.gps_service import build_gps_capture_args
    from backend.relay_server import app as relay_app, hub

    args = build_gps_capture_args(gain_db=38.0)
    assert "-S" in args
    assert "-D" not in args
    assert "1575420000" in args

    hub.host_ws = None
    hub.latest_status = None
    client = TestClient(relay_app)
    res = client.post(
        "/api/location",
        json={"lat": 22.2819, "lon": 114.1581, "source": "manual_map"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["status"]["user_lat"] == 22.2819
    assert body["status"]["user_lon"] == 114.1581
    assert body["status"]["location_source"] == "manual_map"
    assert len(body["fm_networks"]) >= 14

    # Reset hub back to default for any subsequent tests
    hub.user_lat = 22.3193
    hub.user_lon = 114.1694
    hub.location_source = "default_hk"


def test_tracker_service_routes_alerts_and_api(tmp_path) -> None:
    import time
    from backend.tracker_service import TrackerService
    from backend.relay_server import app as relay_app

    db_file = tmp_path / "tracks.db"
    svc = TrackerService(db_path=db_file)
    try:
        # Rule 1: Watch vessel 477123400 for moving/stopping + appear
        rule = svc.upsert_rule(
            {
                "kind": "ais",
                "target_id": "477123400",
                "label": "Star Ferry Watch",
                "alert_on_move": True,
                "alert_on_stop": True,
                "alert_on_appear": True,
                "move_speed_kt": 0.5,
            }
        )
        assert rule["target_id"] == "477123400"

        t0 = time.time() - 30.0
        # Anchored/moored first
        evs1 = svc.ingest_ais(
            {
                "now": t0,
                "vessels": [
                    {
                        "mmsi": "477123400",
                        "shipname": "STAR FERRY",
                        "lat": 22.293,
                        "lon": 114.168,
                        "sog_kt": 0.1,
                        "cog_deg": 90.0,
                        "status_text": "Moored",
                    }
                ],
            }
        )
        assert any(e["event_type"] == "appeared" for e in evs1)

        # Starts moving 6s later
        evs2 = svc.ingest_ais(
            {
                "now": t0 + 6.0,
                "vessels": [
                    {
                        "mmsi": "477123400",
                        "shipname": "STAR FERRY",
                        "lat": 22.294,
                        "lon": 114.169,
                        "sog_kt": 8.4,
                        "cog_deg": 180.0,
                        "status_text": "Under way using engine",
                    }
                ],
            }
        )
        assert any(e["event_type"] == "started_moving" for e in evs2)

        # Stops moving 6s later
        evs3 = svc.ingest_ais(
            {
                "now": t0 + 12.0,
                "vessels": [
                    {
                        "mmsi": "477123400",
                        "shipname": "STAR FERRY",
                        "lat": 22.288,
                        "lon": 114.161,
                        "sog_kt": 0.0,
                        "cog_deg": 180.0,
                        "status_text": "Moored",
                    }
                ],
            }
        )
        assert any(e["event_type"] == "stopped_moving" for e in evs3)

        tracks = svc.list_tracks(kind="ais", watched_only=True, since_hours=24)
        assert len(tracks) == 1
        assert tracks[0]["point_count"] == 3
        detail = svc.get_track_points("ais", "477123400", since_hours=24)
        assert len(detail["points"]) == 3
        assert detail["points"][0]["ts"] <= detail["points"][1]["ts"] <= detail["points"][2]["ts"]

        timeline = svc.get_map_timeline(kind="ais", since_hours=24)
        assert timeline["target_count"] == 1
        assert timeline["total_points"] == 3
        assert timeline["start_ts"] <= timeline["end_ts"]
        assert timeline["targets"][0]["target_id"] == "477123400"

        # Rule 2: ADS-B altitude <= 3500 ft and <= 10 nm
        svc.upsert_rule(
            {
                "kind": "adsb",
                "target_id": "*",
                "label": "Low approach",
                "min_alt_ft": 3500,
                "max_dist_nm": 10,
            }
        )
        adsb_evs = svc.ingest_adsb(
            {
                "now": t0 + 20.0,
                "aircraft": [
                    {
                        "hex": "780abc",
                        "callsign": "CPA101",
                        "lat": 22.31,
                        "lon": 113.95,
                        "alt_ft": 2400,
                        "gs_kt": 165,
                        "track_deg": 72,
                        "dist_nm": 4.2,
                        "seen_s": 0.5,
                    }
                ],
            }
        )
        ev_types = {e["event_type"] for e in adsb_evs}
        assert {"alt_below", "near_receiver"}.issubset(ev_types)
    finally:
        svc.close()

    # Verify REST API endpoints on relay_app
    client = TestClient(relay_app)
    r_post = client.post(
        "/api/tracker/rules",
        json={"kind": "ais", "target_id": "477999999", "label": "Test Boat", "alert_on_move": True},
    )
    assert r_post.status_code == 200
    created_id = r_post.json()["rule"]["id"]
    assert any(r["id"] == created_id for r in client.get("/api/tracker/rules?kind=ais").json()["rules"])
    assert client.get("/api/tracker/tracks?kind=ais").status_code == 200
    assert client.get("/api/tracker/timeline/ais?since_hours=6").status_code == 200
    assert client.get("/api/tracker/timeline/adsb?since_hours=6").status_code == 200
    assert client.get("/api/tracker/alerts?kind=ais").status_code == 200
    assert client.delete(f"/api/tracker/rules/{created_id}").json()["deleted"] is True
