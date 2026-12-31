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


def test_aes256_gcm_nist_vector_and_key_derivation() -> None:
    import pytest
    from backend.aes_gcm import aes256_gcm_decrypt, aes256_gcm_encrypt, derive_esubghz_key

    # NIST SP 800-38D Test Case 15 (256-bit key, 96-bit IV, 64-byte plaintext)
    key = bytes.fromhex("feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308")
    iv = bytes.fromhex("cafebabefacedbaddecaf888")
    pt = bytes.fromhex(
        "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a72"
        "1c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255"
    )
    exp_ct = bytes.fromhex(
        "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa"
        "8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662898015ad"
    )
    exp_tag = bytes.fromhex("b094dac5d93471bdec1a502270e3cc6c")

    ct, tag = aes256_gcm_encrypt(key, iv, pt, b"")
    assert ct == exp_ct
    assert tag == exp_tag
    assert aes256_gcm_decrypt(key, iv, ct, tag, b"") == pt
    assert aes256_gcm_decrypt(key, iv, ct, b"\x00" * 16, b"") is None

    assert derive_esubghz_key("none", "anything") is None
    assert len(derive_esubghz_key("password", "my-pass") or b"") == 32
    assert derive_esubghz_key("hex", "aa" * 32) == b"\xaa" * 32
    with pytest.raises(ValueError):
        derive_esubghz_key("hex", "too-short")


def test_flipper_chat_gfsk_demod_fec_aes_gcm_and_replay() -> None:
    import hashlib
    from backend.aes_gcm import aes256_gcm_encrypt
    from backend.flipper_chat_service import (
        FlipperChatDecoder,
        FlipperGfskDemodulator,
        build_flipper_chat_iq_args,
        synthesize_flipper_chat_iq,
    )

    args = build_flipper_chat_iq_args(433_920_000, 44.5)
    assert "-D" not in args
    assert "direct" not in " ".join(args).lower()
    assert str(433_920_000 - 64_000) in args

    # Antenna coach adapts dynamically to Sub-GHz frequency
    coach_433 = get_antenna_coach("chat", 433_920_000)
    coach_915 = get_antenna_coach("chat", 915_000_000)
    assert coach_433["id"] == "subghz"
    assert 15.5 <= coach_433["leg_cm_target"] <= 17.5
    assert 7.0 <= coach_915["leg_cm_target"] <= 8.5

    # 1. Plaintext with ANSI color escape (Flipper CLI/esubghz_chat) + +5.5 kHz CFO across 64 ms chunks
    iq_plain = synthesize_flipper_chat_iq(
        [b"\x1b[0;33mRiwoos\x1b[0m: Long range signal check\r\n"],
        freq_offset_hz=5500.0,
        snr_db=14.0,
    )
    demod = FlipperGfskDemodulator(433_920_000, long_range=True)
    dec = FlipperChatDecoder()
    for i in range(0, len(iq_plain), 32_768):
        pkts, wf, _, _ = demod.process_uint8_iq(iq_plain[i : i + 32_768])
        for p in pkts:
            dec.ingest_packet(p)
    dec.flush_burst(force=True)
    snap = dec.snapshot()
    assert len(snap["messages"]) == 1
    assert snap["messages"][0]["sender"] == "Riwoos"
    assert snap["messages"][0]["text"] == "Long range signal check"
    assert snap["messages"][0]["status"] == "plaintext"

    # 2. Multi-packet (>60B) esubghz_chat AES-256-GCM + 1-bit Chase FEC + retroactive unlock + replay detection
    key = hashlib.sha256(b"harbor-key").digest()
    run_id = bytes.fromhex("1122334455667788")
    ctr = (7).to_bytes(4, "big")
    iv = bytes.fromhex("00112233445566778899aabb")
    ct, tag = aes256_gcm_encrypt(key, iv, b"Scout: Encrypted multi-chunk packet!\r\n", aad=run_id + ctr)
    wire = run_id + ctr + iv + tag + ct
    chunks = [wire[:60], wire[60:]]
    iq_enc = synthesize_flipper_chat_iq(
        chunks,
        freq_offset_hz=-4200.0,
        snr_db=15.0,
        flip_bit_index=25,
    )
    demod2 = FlipperGfskDemodulator(433_920_000, long_range=True)
    dec2 = FlipperChatDecoder()
    for i in range(0, len(iq_enc), 32_768):
        pkts, _, _, _ = demod2.process_uint8_iq(iq_enc[i : i + 32_768])
        for p in pkts:
            dec2.ingest_packet(p)
    dec2.flush_burst(force=True)

    # Stored locked before key is configured, and secret is never exposed
    locked_snap = dec2.snapshot()
    assert locked_snap["messages"][0]["status"] == "locked"
    assert locked_snap["key_configured"] is False

    # Applying key retroactively unlocks locked message
    dec2.update_crypto("password", "harbor-key")
    unlocked = dec2.snapshot()
    assert unlocked["key_configured"] is True
    assert unlocked["key_fingerprint"] == hashlib.sha256(key).hexdigest()[:8]
    assert "harbor-key" not in str(unlocked)
    assert unlocked["messages"][0]["status"] == "decrypted"
    assert unlocked["messages"][0]["sender"] == "Scout"
    assert unlocked["messages"][0]["text"] == "Encrypted multi-chunk packet!"
    assert unlocked["messages"][0]["fec_recovered"] is True
    assert unlocked["messages"][0]["packet_count"] == 2
    assert unlocked["messages"][0]["replay_warning"] is False

    # Replaying the exact same RunID + Counter flags replay_warning
    dec2.ingest_packet({"payload": chunks[0], "rssi_db": -20.0, "snr_db": 12.0, "cfo_hz": 0.0, "frequency_hz": 433_920_000})
    dec2.ingest_packet({"payload": chunks[1], "rssi_db": -20.0, "snr_db": 12.0, "cfo_hz": 0.0, "frequency_hz": 433_920_000})
    dec2.flush_burst(force=True)
    replayed = dec2.snapshot()
    assert len(replayed["messages"]) == 2
    assert replayed["messages"][1]["replay_warning"] is True
    assert replayed["stats"]["replay_count"] == 1


def test_flipper_chat_api_and_relay_endpoints() -> None:
    from backend.relay_server import app as relay_app

    local_client = TestClient(app)
    snap = local_client.get("/api/chat/snapshot")
    assert snap.status_code == 200
    assert snap.json()["receive_only"] is True

    cfg = local_client.post(
        "/api/chat/config",
        json={"long_range": True, "encryption_mode": "password", "secret": "test123"},
    )
    assert cfg.status_code == 200
    assert cfg.json()["chat"]["key_configured"] is True
    assert "test123" not in cfg.text

    bad_hex = local_client.post(
        "/api/chat/config",
        json={"encryption_mode": "hex", "secret": "not-valid-hex"},
    )
    assert bad_hex.status_code == 400

    cleared = local_client.post("/api/chat/clear")
    assert cleared.status_code == 200
    assert cleared.json()["chat"]["messages"] == []

    # Reset back to plaintext
    local_client.post("/api/chat/config", json={"encryption_mode": "none", "secret": ""})

    relay_client = TestClient(relay_app)
    with relay_client.websocket_connect("/ws/host?name=TestV4L") as host_ws:
        sub_msg = host_ws.receive_json()
        assert sub_msg["type"] == "subscribers"
        assert "chat" in sub_msg["data"]
        host_ws.send_json(
            {
                "type": "chat",
                "data": {
                    "running": True,
                    "receive_only": True,
                    "frequency_hz": 433920000,
                    "long_range": True,
                    "encryption_mode": "none",
                    "key_configured": False,
                    "key_fingerprint": None,
                    "stats": {"packets_rx": 1},
                    "messages": [{"id": 1, "sender": "Flipper", "text": "Hi"}],
                    "packets": [],
                },
            }
        )
        with relay_client.websocket_connect("/ws/chat") as ws_chat:
            first = ws_chat.receive_json()
            if not first.get("running"):
                first = ws_chat.receive_json()
            assert first["running"] is True
            assert any(m["text"] == "Hi" for m in first["messages"])
        relay_snap = relay_client.get("/api/chat/snapshot").json()
        assert relay_snap["running"] is True
        assert any(m["text"] == "Hi" for m in relay_snap["messages"])

    # Storage status endpoints work on both local and relay apps
    local_st = local_client.get("/api/storage/status")
    assert local_st.status_code == 200
    assert "counts" in local_st.json()
    relay_st = relay_client.get("/api/storage/status")
    assert relay_st.status_code == 200
    assert "chat_messages" in relay_st.json()["counts"]

    # Clean up test chat message on relay
    assert relay_client.post("/api/chat/clear").status_code == 200


def test_chat_persistence_and_d1_background_sync(tmp_path) -> None:
    import json
    import httpx
    from backend.d1_store import D1BackgroundSyncer, D1Client, D1Config
    from backend.tracker_service import TrackerService

    captured: list[tuple[str, str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else {}
        captured.append((request.method, request.url.path, body))
        assert request.headers.get("authorization") == "Bearer test-secret-token"
        return httpx.Response(200, json={"success": True, "result": [{"results": []}]})

    cfg = D1Config(
        api_token="test-secret-token",
        account_id="acc123",
        database_id="db456",
        database_name="hk-sdr-hub",
    )
    client = D1Client(cfg, transport=httpx.MockTransport(handler))
    syncer = D1BackgroundSyncer(client, flush_interval_s=0.05)
    svc = TrackerService(db_path=tmp_path / "d1_test.db", d1_syncer=syncer)
    try:
        # 1. Ingest locked message + raw packet
        t0 = 1_700_000_000.25
        snap1 = {
            "messages": [
                {
                    "id": 1,
                    "ts": t0,
                    "sender": "Encrypted Node",
                    "text": "Locked payload",
                    "status": "locked",
                    "frequency_hz": 433920000,
                    "rssi_db": -18.5,
                    "snr_db": 9.2,
                    "cfo_hz": 420.0,
                    "packet_count": 1,
                    "fec_recovered": False,
                    "replay_warning": False,
                    "run_id": "1122334455667788",
                    "counter": 4,
                    "raw_hex": "deadbeef01020304",
                    "byte_len": 8,
                }
            ],
            "packets": [
                {
                    "id": 1,
                    "ts": t0,
                    "frequency_hz": 433920000,
                    "length": 8,
                    "crc_ok": True,
                    "fec_recovered": False,
                    "rssi_db": -18.5,
                    "snr_db": 9.2,
                    "cfo_hz": 420.0,
                    "hex": "deadbeef01020304",
                    "ascii": "........",
                }
            ],
        }
        assert svc.ingest_chat_snapshot(snap1, host_name="RPi4-V4L") == 2
        # Re-ingesting identical snapshot is a fast no-op
        assert svc.ingest_chat_snapshot(snap1, host_name="RPi4-V4L") == 0

        # 2. Retroactive unlock updates status/sender/text in place without duplicating row
        snap2 = {
            "messages": [
                {
                    **snap1["messages"][0],
                    "sender": "Riwoos",
                    "text": "hello from flipper",
                    "status": "decrypted",
                }
            ],
            "packets": snap1["packets"],
        }
        assert svc.ingest_chat_snapshot(snap2, host_name="RPi4-V4L") == 1
        msgs = svc.list_chat_messages()
        assert len(msgs) == 1
        assert msgs[0]["status"] == "decrypted"
        assert msgs[0]["sender"] == "Riwoos"
        assert msgs[0]["text"] == "hello from flipper"
        assert len(svc.list_chat_packets()) == 1

        # 3. Verify D1 background syncer flushed statements & storage_status never leaks token
        syncer.flush_now(timeout=5.0)
        st = svc.storage_status()
        assert st["d1_enabled"] is True
        assert st["database_name"] == "hk-sdr-hub"
        assert st["counts"]["chat_messages"] == 1
        assert st["counts"]["chat_packets"] == 1
        assert st["synced_statements"] >= 3
        assert st["last_error"] is None
        assert "test-secret-token" not in json.dumps(st)

        # 4. Clear chat removes rows and queues D1 delete
        svc.clear_chat()
        syncer.flush_now(timeout=5.0)
        assert svc.list_chat_messages() == []
        assert svc.list_chat_packets() == []
        assert any(
            path.endswith("/accounts/acc123/d1/database/db456/query")
            and "DELETE FROM chat_messages" in str(body.get("sql", ""))
            for _, path, body in captured
        )
    finally:
        svc.close()


def test_satellite_pass_predictor_and_decoders() -> None:
    """Verify pure-Python satellite pass prediction, NOAA APT decoding, and ISS SSTV Robot36 decoding."""
    from backend.satellite_passes import TleManager
    from backend.satellite_service import (
        decode_wav_bytes,
        generate_test_apt_wav,
        generate_test_sstv_robot36_wav,
    )

    # 1. Pass predictor returns valid look angles and upcoming passes for Hong Kong
    tm = TleManager()
    passes_payload = tm.build_passes_payload(22.3193, 114.1694)
    assert len(passes_payload["satellites"]) >= 6
    for sat in passes_payload["satellites"]:
        assert 0.0 <= sat["look"]["az_deg"] < 360.0
        assert -90.0 <= sat["look"]["el_deg"] <= 90.0
        assert len(sat["next_passes"]) >= 1

    # 2. NOAA APT WAV synthesis -> 2400 Hz AM demod -> Sync A lock -> PNG output
    apt_wav = generate_test_apt_wav(num_lines=40, sample_rate=20800)
    for enh in ("msa", "thermal", "raw", "visible"):
        png, info = decode_wav_bytes(apt_wav, protocol="apt", enhancement=enh)
        assert png[:8] == b"\x89PNG\r\n\x1a\n"
        assert info["protocol"] == "apt"
        assert info["lines"] >= 35
        assert info["sync_score"] >= 0.4

    # 3. ISS SSTV Robot36 WAV synthesis -> VIS=8 detection -> 320x240 RGB PNG
    sstv_wav = generate_test_sstv_robot36_wav(sample_rate=12000)
    png_sstv, info_sstv = decode_wav_bytes(sstv_wav, protocol="sstv")
    assert png_sstv[:8] == b"\x89PNG\r\n\x1a\n"
    assert info_sstv["protocol"] == "sstv"
    assert info_sstv["sstv_mode"] == "Robot36"
    assert info_sstv["width"] == 320
    assert info_sstv["height"] == 240


def test_relay_satellite_endpoints_isolated() -> None:
    """Verify relay_server exposes satellite endpoints without importing numpy/scipy."""
    import backend.relay_server as relay

    client = TestClient(relay.app)
    resp = client.get("/api/satellite/snapshot")
    assert resp.status_code == 200
    body = resp.json()
    assert body["satellite_id"] == "meteor-m2-4"
    assert "photos" in body

    resp_passes = client.get("/api/satellite/passes")
    assert resp_passes.status_code == 200
    passes = resp_passes.json()
    assert len(passes["satellites"]) >= 6
