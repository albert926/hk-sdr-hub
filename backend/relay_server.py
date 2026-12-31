"""Central Relay Hub server for server0 (https://sdr.alberttalkstech.com).

Runs on server0 with ZERO RTL-SDR hardware attached.
- Accepts an outbound WebSocket from the Hoster device at /ws/host
- Relays live status, ADS-B, AIS, waterfall, GPS, and PCM audio to all Clients
- Forwards Client/Host+Client control POST commands down /ws/host to the Hoster
"""

from __future__ import annotations

import asyncio
import base64
import json
import time
import uuid
from typing import Any, Dict, Optional, Set, Tuple

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from backend.config import DATA_DIR, FRONTEND_DIST, get_antenna_coach, get_fm_networks_sorted, load_presets
from backend.enrichment import enrich_aircraft, enrich_vessel, lookup_ip_location
from backend.satellite_passes import TleManager
from backend.space_weather import SpaceWeatherService
from backend.tracker_service import TrackerService


def _offline_status(
    connected_clients: int,
    user_lat: float = 22.3193,
    user_lon: float = 114.1694,
    location_source: str = "default_hk",
) -> Dict[str, Any]:
    return {
        "mode": "idle",
        "gain_db": 28.0,
        "sample_rate_hz": 2400000,
        "bias_t": False,
        "direct_sampling": False,
        "eco_mode": False,
        "active_freq_hz": 94800000,
        "radio_mode": "WFM",
        "bandwidth_hz": 200000,
        "squelch_db": -75.0,
        "active_preset_id": "rthk2-gough",
        "active_preset_name": "RTHK Radio 2 (Mt Gough)",
        "user_lat": round(user_lat, 5),
        "user_lon": round(user_lon, 5),
        "location_source": location_source,
        "dongle_connected": False,
        "dongle_name": "Waiting for Hoster",
        "sdrpp_running": False,
        "usb_holder": None,
        "usb_conflict": "host_offline",
        "last_error": "No Hoster connected. Click 'Connect USB V4L' in Chrome/Edge to host from this browser, or run ./start.sh --relay on a portable server.",
        "released_for_sdrpp": False,
        "driver_v4l_verified": False,
        "platform": "relay",
        "relay_mode": True,
        "host_online": False,
        "host_name": None,
        "connected_clients": connected_clients,
        "antenna_coach": get_antenna_coach("idle", 94800000),
    }


class RelayHub:
    def __init__(self) -> None:
        self.host_ws: Optional[WebSocket] = None
        self.host_name: Optional[str] = None
        self.host_connected_at: float = 0.0

        self.latest_status: Optional[Dict[str, Any]] = None
        self.latest_adsb: Dict[str, Any] = {
            "running": False,
            "now": 0,
            "messages": 0,
            "msg_rate": 0,
            "aircraft_count": 0,
            "with_pos_count": 0,
            "aircraft": [],
        }
        self.latest_ais: Dict[str, Any] = {
            "running": False,
            "now": 0,
            "messages": 0,
            "vessel_count": 0,
            "with_pos_count": 0,
            "channels": ["161.975 MHz (87B/A)", "162.025 MHz (88B/B)"],
            "vessels": [],
        }
        self.latest_gps: Dict[str, Any] = {
            "running": False,
            "scanning": False,
            "timestamp": 0,
            "center_hz": 1575420000,
            "detected_count": 0,
            "bias_t_enabled": False,
            "fix_status": "Standby",
            "note": "Connect a Hoster device with an RTL-SDR V4L to scan GPS L1.",
            "l1_spectrum": [],
            "satellites": [],
        }
        self.latest_chat: Dict[str, Any] = {
            "running": False,
            "receive_only": True,
            "frequency_hz": 433920000,
            "long_range": True,
            "encryption_mode": "none",
            "key_configured": False,
            "key_fingerprint": None,
            "stats": {
                "packets_rx": 0,
                "crc_ok": 0,
                "fec_recovered": 0,
                "decrypted_count": 0,
                "locked_count": 0,
                "plaintext_count": 0,
                "replay_count": 0,
                "last_rssi_db": None,
                "last_snr_db": None,
                "last_cfo_hz": None,
                "noise_floor_db": -75.0,
                "peak_db": -75.0,
            },
            "messages": [],
            "packets": [],
        }
        self.latest_satellite: Dict[str, Any] = {
            "running": False,
            "satellite_id": "meteor-m2-4",
            "satellite_name": "METEOR-M2 4",
            "protocol": "lrpt",
            "frequency_hz": 137900000,
            "bandwidth_hz": 120000,
            "enhancement": "msa",
            "auto_doppler": True,
            "doppler_hz": 0.0,
            "signal_db": -80.0,
            "snr_db": 0.0,
            "sync_score": 0.0,
            "sync_locked": False,
            "lines_decoded": 0,
            "status_note": "Connect a Hoster device with an RTL-SDR V4L to receive satellite imagery.",
            "satdump_available": False,
            "started_at": 0.0,
            "live_preview_b64": None,
            "live_preview_w": 0,
            "live_preview_h": 0,
            "photos": [],
        }
        self.latest_scanner: Dict[str, Any] = {
            "running": False,
            "band_id": "hk-airband",
            "band_name": "HK Airband / VHHH ATC",
            "start_hz": 118000000,
            "end_hz": 136975000,
            "demod_mode": "AM",
            "bandwidth_hz": 10000,
            "threshold_db": 10.0,
            "sweep_count": 0,
            "progress": 0.0,
            "noise_floor_db": -75.0,
            "spectrum": [],
            "hits": [],
            "bands": [
                {"id": "hk-airband", "name": "HK Airband / VHHH ATC", "start_hz": 118000000, "end_hz": 136975000, "demod_mode": "AM", "bandwidth_hz": 10000, "description": "Chek Lap Kok Tower, Approach, ATIS, and en-route aircraft voice (AM)."},
                {"id": "sat-vhf", "name": "Satellites & ISS (137–146 MHz)", "start_hz": 137000000, "end_hz": 146000000, "demod_mode": "NFM", "bandwidth_hz": 40000, "description": "METEOR-M2 LRPT, NOAA APT, ORBCOMM, ISS SSTV & Amateur VHF satellites."},
                {"id": "marine-vhf", "name": "HK Marine VHF & AIS", "start_hz": 156000000, "end_hz": 162500000, "demod_mode": "NFM", "bandwidth_hz": 12500, "description": "Victoria Harbour VTS, ship-to-ship Ch 16, ferries, and AIS channels."},
                {"id": "ism-433", "name": "433 MHz ISM / Sensors / Flipper", "start_hz": 432800000, "end_hz": 435000000, "demod_mode": "NFM", "bandwidth_hz": 25000, "description": "Weather stations, keyfobs, LoRa, Flipper Zero, and 70 cm amateur."},
                {"id": "hk-uhf-walkie", "name": "HK 409 MHz Walkie-Talkie / UHF", "start_hz": 409500000, "end_hz": 410500000, "demod_mode": "NFM", "bandwidth_hz": 12500, "description": "Hong Kong license-free 409.75–409.9875 MHz 20-channel walkie-talkie band."},
                {"id": "fm-broadcast", "name": "HK & PRD FM Broadcast", "start_hz": 87500000, "end_hz": 108000000, "demod_mode": "WFM", "bandwidth_hz": 200000, "description": "RTHK, Commercial Radio, Metro Radio, and Greater Bay Area FM stations."},
                {"id": "hf-shortwave", "name": "HF Shortwave (3–28 MHz)", "start_hz": 3000000, "end_hz": 28000000, "demod_mode": "AM", "bandwidth_hz": 10000, "description": "International shortwave, maritime weather, aviation Volmet (V4L upconverter)."},
            ],
        }

        self.status_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.adsb_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.ais_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.waterfall_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.gps_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.chat_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.satellite_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.scanner_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.audio_queues: Set[asyncio.Queue[Tuple[str, Any]]] = set()
        self.tracker_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()

        self.pending_cmds: Dict[str, asyncio.Future[Dict[str, Any]]] = {}
        self.measured_fm_db: Dict[int, float] = {}
        self.user_lat: float = 22.3193
        self.user_lon: float = 114.1694
        self.location_source: str = "default_hk"

    def status_snapshot(self) -> Dict[str, Any]:
        count = len(self.status_queues)
        if self.host_ws is None or self.latest_status is None:
            return _offline_status(count, self.user_lat, self.user_lon, self.location_source)
        snap = dict(self.latest_status)
        if snap.get("location_source", "default_hk") == "default_hk" and self.location_source != "default_hk":
            snap["user_lat"] = round(self.user_lat, 5)
            snap["user_lon"] = round(self.user_lon, 5)
            snap["location_source"] = self.location_source
        snap["relay_mode"] = True
        snap["host_online"] = True
        snap["host_name"] = self.host_name
        snap["connected_clients"] = count
        if "antenna_coach" not in snap or not snap["antenna_coach"]:
            mode = str(snap.get("mode", "idle"))
            coach_freq = snap.get("active_freq_hz")
            if mode == "adsb":
                coach_freq = 1090000000
            elif mode == "ais":
                coach_freq = 162000000
            elif mode == "gps":
                coach_freq = 1575420000
            elif mode == "chat":
                coach_freq = snap.get("chat_freq_hz") or 433920000
            elif mode == "satellite":
                coach_freq = snap.get("satellite_freq_hz") or 137900000
            snap["antenna_coach"] = get_antenna_coach(mode, coach_freq)
        return snap

    def _enqueue(self, queues: Set[asyncio.Queue[Any]], item: Any) -> None:
        for q in list(queues):
            if q.full():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                q.put_nowait(item)
            except asyncio.QueueFull:
                pass

    def broadcast_status(self) -> None:
        self._enqueue(self.status_queues, self.status_snapshot())

    async def send_subscribers(self) -> None:
        if self.host_ws is None:
            return
        try:
            await self.host_ws.send_text(
                json.dumps(
                    {
                        "type": "subscribers",
                        "data": {
                            "clients": len(self.status_queues),
                            "adsb": len(self.adsb_queues),
                            "ais": len(self.ais_queues),
                            "waterfall": len(self.waterfall_queues),
                            "gps": len(self.gps_queues),
                            "chat": len(self.chat_queues),
                            "satellite": len(self.satellite_queues),
                            "audio": len(self.audio_queues),
                        },
                    }
                )
            )
        except Exception:
            pass

    async def send_command(self, method: str, path: str, body: Any = None, timeout: float = 20.0) -> Tuple[int, Any]:
        if self.host_ws is None:
            raise HTTPException(
                status_code=503,
                detail="No Hoster connected to relay. Start ./start.sh --relay on the device with your V4L plugged in.",
            )
        cmd_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Dict[str, Any]] = loop.create_future()
        self.pending_cmds[cmd_id] = fut
        try:
            await self.host_ws.send_text(
                json.dumps(
                    {
                        "type": "cmd",
                        "id": cmd_id,
                        "method": method,
                        "path": path,
                        "body": body,
                    }
                )
            )
            res = await asyncio.wait_for(fut, timeout=timeout)
            return int(res.get("status", 200)), res.get("body", {})
        except asyncio.TimeoutError:
            raise HTTPException(status_code=504, detail="Hoster did not respond in time.")
        except Exception as exc:
            if isinstance(exc, HTTPException):
                raise
            raise HTTPException(status_code=502, detail=f"Relay command error: {exc}")
        finally:
            self.pending_cmds.pop(cmd_id, None)

    def resolve_command(self, msg: Dict[str, Any]) -> None:
        cmd_id = str(msg.get("id", ""))
        fut = self.pending_cmds.get(cmd_id)
        if fut is not None and not fut.done():
            fut.set_result(msg)

    def fail_all_pending(self, reason: str) -> None:
        for fut in list(self.pending_cmds.values()):
            if not fut.done():
                fut.set_exception(HTTPException(status_code=503, detail=reason))
        self.pending_cmds.clear()


hub = RelayHub()
tracker = TrackerService()
tle_manager = TleManager()
space_weather = SpaceWeatherService()
RELAY_SAT_CACHE_DIR = DATA_DIR / "satellites"
RELAY_SAT_CACHE_DIR.mkdir(parents=True, exist_ok=True)
# Hydrate Flipper chat history from SQLite / Cloudflare D1 on startup
hub.latest_chat["messages"] = tracker.list_chat_messages(limit=200)
hub.latest_chat["packets"] = tracker.list_chat_packets(limit=200)
app = FastAPI(title="HK SDR Hub — Relay Server", version="2.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def set_cache_headers(request: Request, call_next: Any) -> Any:
    response = await call_next(request)
    if request.url.path.startswith("/assets/"):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    else:
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["CDN-Cache-Control"] = "no-store"
        response.headers["Cloudflare-CDN-Cache-Control"] = "no-store"
        response.headers["Pragma"] = "no-cache"
    return response


@app.get("/api/status")
async def get_status() -> Dict[str, Any]:
    return hub.status_snapshot()


@app.get("/api/presets")
async def get_presets() -> Dict[str, Any]:
    snap = hub.status_snapshot()
    data = load_presets()
    data["fm_networks"] = get_fm_networks_sorted(
        user_lat=float(snap.get("user_lat", 22.3193)),
        user_lon=float(snap.get("user_lon", 114.1694)),
        measured_db=hub.measured_fm_db,
    )
    return data


@app.get("/api/adsb/snapshot")
async def get_adsb_snapshot() -> Dict[str, Any]:
    return hub.latest_adsb


@app.get("/api/ais/snapshot")
async def get_ais_snapshot() -> Dict[str, Any]:
    return hub.latest_ais


@app.get("/api/gps/snapshot")
async def get_gps_snapshot() -> Dict[str, Any]:
    return hub.latest_gps


@app.get("/api/chat/snapshot")
async def get_chat_snapshot() -> Dict[str, Any]:
    return hub.latest_chat


@app.get("/api/storage/status")
async def get_storage_status() -> Dict[str, Any]:
    return tracker.storage_status()


@app.get("/api/enrich/aircraft/{icao_hex}")
async def get_aircraft_enrichment(icao_hex: str, callsign: Optional[str] = None) -> Dict[str, Any]:
    return await enrich_aircraft(icao_hex=icao_hex, callsign=callsign)


@app.get("/api/enrich/vessel/{mmsi}")
async def get_vessel_enrichment(
    mmsi: str,
    shipname: Optional[str] = None,
    imo: Optional[int] = None,
) -> Dict[str, Any]:
    return await enrich_vessel(mmsi=mmsi, shipname=shipname, imo=imo)


@app.get("/api/tracker/rules")
async def get_tracker_rules(kind: Optional[str] = None) -> Dict[str, Any]:
    try:
        return {"rules": tracker.list_rules(kind=kind)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/tracker/rules")
async def upsert_tracker_rule(request: Request) -> Dict[str, Any]:
    try:
        payload = await request.json()
        rule = tracker.upsert_rule(payload if isinstance(payload, dict) else {})
        return {"rule": rule}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.delete("/api/tracker/rules/{rule_id}")
async def delete_tracker_rule(rule_id: str) -> Dict[str, Any]:
    return {"deleted": tracker.delete_rule(rule_id)}


@app.get("/api/tracker/alerts")
async def get_tracker_alerts(kind: Optional[str] = None, limit: int = 100) -> Dict[str, Any]:
    try:
        return {"alerts": tracker.list_alerts(kind=kind, limit=limit)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/tracker/alerts/ack")
async def ack_tracker_alerts(kind: Optional[str] = None) -> Dict[str, Any]:
    try:
        tracker.ack_alerts(kind=kind)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.delete("/api/tracker/alerts")
async def clear_tracker_alerts(kind: Optional[str] = None) -> Dict[str, Any]:
    try:
        tracker.clear_alerts(kind=kind)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/tracker/tracks")
async def get_tracker_tracks(
    kind: Optional[str] = None,
    watched_only: bool = False,
    since_hours: float = 24.0,
    limit: int = 100,
) -> Dict[str, Any]:
    try:
        return {
            "tracks": tracker.list_tracks(
                kind=kind,
                watched_only=watched_only,
                since_hours=since_hours,
                limit=limit,
            )
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/tracker/tracks/{kind}/{target_id}")
async def get_tracker_track_points(
    kind: str,
    target_id: str,
    since_hours: float = 24.0,
) -> Dict[str, Any]:
    try:
        return tracker.get_track_points(kind=kind, target_id=target_id, since_hours=since_hours)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/tracker/timeline/{kind}")
async def get_tracker_map_timeline(
    kind: str,
    since_hours: float = 6.0,
    watched_only: bool = False,
    max_targets: int = 80,
) -> Dict[str, Any]:
    try:
        return tracker.get_map_timeline(
            kind=kind,
            since_hours=since_hours,
            watched_only=watched_only,
            max_targets=max_targets,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.delete("/api/tracker/tracks/{kind}/{target_id}")
async def delete_tracker_track(kind: str, target_id: str) -> Dict[str, Any]:
    try:
        return {"deleted": tracker.delete_track(kind=kind, target_id=target_id)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


async def _relay_post(path: str, request: Request, timeout: float = 20.0) -> JSONResponse:
    raw = await request.body()
    body = None
    if raw:
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = None
    status_code, resp_body = await hub.send_command("POST", path, body=body, timeout=timeout)
    if status_code >= 400:
        detail = resp_body.get("detail") if isinstance(resp_body, dict) else str(resp_body)
        raise HTTPException(status_code=status_code, detail=detail or f"Hoster error {status_code}")
    return JSONResponse(content=resp_body, status_code=status_code)


@app.get("/api/location/ip")
async def relay_ip_location(request: Request) -> Dict[str, Any]:
    fwd = request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for") or ""
    client_ip = fwd.split(",")[0].strip() if fwd else (request.client.host if request.client else None)
    loc = await lookup_ip_location(client_ip)
    if loc is None:
        raise HTTPException(status_code=503, detail="IP geolocation lookup unavailable.")
    return loc


@app.post("/api/location")
async def relay_location(request: Request) -> JSONResponse:
    raw = await request.body()
    body = None
    if raw:
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = None
    if isinstance(body, dict) and "lat" in body and "lon" in body:
        try:
            lat_f = float(body["lat"])
            lon_f = float(body["lon"])
            if -90.0 <= lat_f <= 90.0 and -180.0 <= lon_f <= 180.0:
                hub.user_lat = lat_f
                hub.user_lon = lon_f
                hub.location_source = str(body.get("source") or "browser")
        except Exception:
            pass

    if hub.host_ws is None:
        hub.broadcast_status()
        snap = hub.status_snapshot()
        return JSONResponse(
            content={
                "status": snap,
                "fm_networks": get_fm_networks_sorted(
                    user_lat=hub.user_lat,
                    user_lon=hub.user_lon,
                    measured_db=hub.measured_fm_db,
                ),
            },
            status_code=200,
        )

    status_code, resp_body = await hub.send_command("POST", "/api/location", body=body)
    if status_code >= 400:
        detail = resp_body.get("detail") if isinstance(resp_body, dict) else str(resp_body)
        raise HTTPException(status_code=status_code, detail=detail or f"Hoster error {status_code}")
    if isinstance(resp_body, dict) and isinstance(resp_body.get("status"), dict):
        hub.latest_status = dict(resp_body["status"])
        hub.broadcast_status()
    if isinstance(resp_body, dict) and "fm_networks" not in resp_body:
        status_obj = resp_body.get("status") if isinstance(resp_body.get("status"), dict) else {}
        lat = status_obj.get("user_lat", hub.user_lat)
        lon = status_obj.get("user_lon", hub.user_lon)
        resp_body["fm_networks"] = get_fm_networks_sorted(
            user_lat=float(lat),
            user_lon=float(lon),
            measured_db=hub.measured_fm_db,
        )
    return JSONResponse(content=resp_body, status_code=status_code)


@app.post("/api/mode/adsb")
async def relay_adsb(request: Request) -> JSONResponse:
    return await _relay_post("/api/mode/adsb", request)


@app.post("/api/mode/ais")
async def relay_ais(request: Request) -> JSONResponse:
    return await _relay_post("/api/mode/ais", request)


@app.post("/api/mode/radio")
async def relay_radio(request: Request) -> JSONResponse:
    return await _relay_post("/api/mode/radio", request)


@app.post("/api/radio/scan-fm")
async def relay_scan_fm(request: Request) -> JSONResponse:
    raw = await request.body()
    body = None
    if raw:
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = None
    status_code, resp_body = await hub.send_command("POST", "/api/radio/scan-fm", body=body, timeout=45.0)
    if status_code >= 400:
        detail = resp_body.get("detail") if isinstance(resp_body, dict) else str(resp_body)
        raise HTTPException(status_code=status_code, detail=detail or f"Hoster error {status_code}")
    if isinstance(resp_body, dict):
        measured_raw = resp_body.get("measured_db")
        if isinstance(measured_raw, dict):
            parsed: Dict[int, float] = {}
            for k, v in measured_raw.items():
                try:
                    parsed[int(k)] = float(v)
                except Exception:
                    pass
            hub.measured_fm_db = parsed
        if "fm_networks" not in resp_body:
            snap = hub.status_snapshot()
            resp_body["fm_networks"] = get_fm_networks_sorted(
                user_lat=float(snap.get("user_lat", 22.3193)),
                user_lon=float(snap.get("user_lon", 114.1694)),
                measured_db=hub.measured_fm_db,
            )
            resp_body.setdefault("scanned_count", len(hub.measured_fm_db))
    return JSONResponse(content=resp_body, status_code=status_code)


@app.post("/api/mode/gps")
async def relay_gps(request: Request) -> JSONResponse:
    return await _relay_post("/api/mode/gps", request, timeout=30.0)


@app.post("/api/gps/locate")
async def relay_gps_locate(request: Request) -> JSONResponse:
    return await _relay_post("/api/gps/locate", request, timeout=35.0)


@app.post("/api/mode/chat")
async def relay_chat(request: Request) -> JSONResponse:
    return await _relay_post("/api/mode/chat", request)


@app.post("/api/chat/config")
async def relay_chat_config(request: Request) -> JSONResponse:
    return await _relay_post("/api/chat/config", request)


@app.post("/api/chat/clear")
async def relay_chat_clear(request: Request) -> JSONResponse:
    tracker.clear_chat()
    hub.latest_chat = {**hub.latest_chat, "messages": [], "packets": []}
    hub._enqueue(hub.chat_queues, hub.latest_chat)
    if hub.host_ws is None:
        return JSONResponse(content={"chat": hub.latest_chat}, status_code=200)
    return await _relay_post("/api/chat/clear", request)


@app.get("/api/satellite/snapshot")
async def relay_satellite_snapshot() -> Dict[str, Any]:
    return hub.latest_satellite


@app.get("/api/satellite/passes")
async def relay_satellite_passes(refresh: bool = False) -> Dict[str, Any]:
    await tle_manager.refresh_if_stale(force=refresh)
    snap = hub.status_snapshot()
    lat = float(snap.get("user_lat", hub.user_lat))
    lon = float(snap.get("user_lon", hub.user_lon))
    return tle_manager.build_passes_payload(lat, lon)


@app.post("/api/mode/satellite")
async def relay_mode_satellite(request: Request) -> JSONResponse:
    return await _relay_post("/api/mode/satellite", request, timeout=25.0)


@app.post("/api/satellite/enhancement")
async def relay_satellite_enhancement(request: Request) -> JSONResponse:
    return await _relay_post("/api/satellite/enhancement", request, timeout=20.0)


@app.post("/api/satellite/save")
async def relay_satellite_save(request: Request) -> JSONResponse:
    return await _relay_post("/api/satellite/save", request, timeout=20.0)


@app.post("/api/satellite/demo")
async def relay_satellite_demo(request: Request) -> JSONResponse:
    return await _relay_post("/api/satellite/demo", request, timeout=30.0)


@app.post("/api/satellite/decode-wav")
async def relay_satellite_decode_wav(request: Request) -> JSONResponse:
    return await _relay_post("/api/satellite/decode-wav", request, timeout=45.0)


@app.get("/api/satellite/photos/{photo_id}.png")
async def relay_satellite_photo_png(photo_id: str) -> Response:
    safe_id = "".join(c for c in photo_id if c.isalnum() or c in ("-", "_"))
    if not safe_id:
        raise HTTPException(status_code=400, detail="Invalid photo ID.")
    cache_path = RELAY_SAT_CACHE_DIR / f"{safe_id}.png"
    if cache_path.exists():
        return Response(
            content=cache_path.read_bytes(),
            media_type="image/png",
            headers={"Cache-Control": "public, max-age=86400"},
        )
    status_code, resp_body = await hub.send_command("GET", f"/api/satellite/photos/{safe_id}/b64", timeout=20.0)
    if status_code >= 400 or not isinstance(resp_body, dict) or not resp_body.get("b64"):
        raise HTTPException(status_code=404, detail="Satellite photo not found on Hoster.")
    png_bytes = base64.b64decode(resp_body["b64"])
    try:
        cache_path.write_bytes(png_bytes)
    except Exception:
        pass
    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.delete("/api/satellite/photos/{photo_id}")
async def relay_delete_satellite_photo(photo_id: str) -> JSONResponse:
    safe_id = "".join(c for c in photo_id if c.isalnum() or c in ("-", "_"))
    cache_path = RELAY_SAT_CACHE_DIR / f"{safe_id}.png"
    if cache_path.exists():
        try:
            cache_path.unlink()
        except Exception:
            pass
    status_code, resp_body = await hub.send_command("DELETE", f"/api/satellite/photos/{safe_id}", timeout=15.0)
    if status_code >= 400:
        detail = resp_body.get("detail") if isinstance(resp_body, dict) else str(resp_body)
        raise HTTPException(status_code=status_code, detail=detail or f"Hoster error {status_code}")
    return JSONResponse(content=resp_body, status_code=status_code)


@app.get("/api/scanner/snapshot")
async def relay_scanner_snapshot() -> Dict[str, Any]:
    return hub.latest_scanner


@app.post("/api/mode/scanner")
async def relay_mode_scanner(request: Request) -> JSONResponse:
    return await _relay_post("/api/mode/scanner", request, timeout=25.0)


@app.post("/api/scanner/clear")
async def relay_scanner_clear(request: Request) -> JSONResponse:
    hub.latest_scanner = {**hub.latest_scanner, "hits": []}
    hub._enqueue(hub.scanner_queues, hub.latest_scanner)
    if hub.host_ws is None:
        return JSONResponse(content={"scanner": hub.latest_scanner}, status_code=200)
    return await _relay_post("/api/scanner/clear", request, timeout=15.0)


@app.get("/api/space-weather")
async def relay_space_weather(refresh: bool = False) -> Dict[str, Any]:
    return await space_weather.get_snapshot(force_refresh=refresh)


@app.post("/api/hardware/settings")
async def relay_settings(request: Request) -> JSONResponse:
    return await _relay_post("/api/hardware/settings", request)


@app.post("/api/hardware/release")
async def relay_release(request: Request) -> JSONResponse:
    return await _relay_post("/api/hardware/release", request)


@app.post("/api/hardware/resume")
async def relay_resume(request: Request) -> JSONResponse:
    return await _relay_post("/api/hardware/resume", request)


@app.websocket("/ws/host")
async def ws_host(websocket: WebSocket) -> None:
    """Outbound tunnel from the Hoster device holding the RTL-SDR Blog V4L."""
    await websocket.accept()
    prev_ws = hub.host_ws
    if prev_ws is not None and prev_ws is not websocket:
        try:
            await prev_ws.close(code=1012, reason="Replaced by new Hoster connection")
        except Exception:
            pass

    hub.host_ws = websocket
    hub.host_name = websocket.query_params.get("name") or "V4L Hoster"
    hub.host_connected_at = time.time()
    hub.broadcast_status()
    await hub.send_subscribers()

    try:
        while True:
            message = await asyncio.wait_for(websocket.receive(), timeout=35.0)
            if message["type"] == "websocket.disconnect":
                break
            if "bytes" in message and message["bytes"] is not None:
                raw_bytes: bytes = message["bytes"]
                if raw_bytes and raw_bytes[0] == 1:
                    hub._enqueue(hub.audio_queues, ("bytes", raw_bytes[1:]))
                continue
            text = message.get("text")
            if not text:
                continue
            try:
                payload = json.loads(text)
            except Exception:
                continue
            msg_type = payload.get("type")
            data = payload.get("data")
            if msg_type == "ping":
                await websocket.send_text('{"type":"pong"}')
            elif msg_type == "hello":
                if isinstance(data, dict) and data.get("host_name"):
                    hub.host_name = str(data["host_name"])
                hub.broadcast_status()
            elif msg_type == "status" and isinstance(data, dict):
                hub.latest_status = data
                hub.broadcast_status()
            elif msg_type == "adsb" and isinstance(data, dict):
                hub.latest_adsb = data
                hub._enqueue(hub.adsb_queues, data)
                events = tracker.ingest_adsb(data)
                if events:
                    for ev in events:
                        hub._enqueue(hub.tracker_queues, {k: v for k, v in ev.items() if k != "webhook_url"})
                    asyncio.create_task(tracker.fire_webhooks(events))
            elif msg_type == "ais" and isinstance(data, dict):
                hub.latest_ais = data
                hub._enqueue(hub.ais_queues, data)
                events = tracker.ingest_ais(data)
                if events:
                    for ev in events:
                        hub._enqueue(hub.tracker_queues, {k: v for k, v in ev.items() if k != "webhook_url"})
                    asyncio.create_task(tracker.fire_webhooks(events))
            elif msg_type == "waterfall" and isinstance(data, dict):
                hub._enqueue(hub.waterfall_queues, data)
            elif msg_type == "gps" and isinstance(data, dict):
                hub.latest_gps = data
                hub._enqueue(hub.gps_queues, data)
            elif msg_type == "chat" and isinstance(data, dict):
                changed = tracker.ingest_chat_snapshot(data, host_name=hub.host_name or "")
                merged = dict(data)
                if changed or not merged.get("messages"):
                    merged["messages"] = tracker.list_chat_messages(limit=200)
                if changed or not merged.get("packets"):
                    merged["packets"] = tracker.list_chat_packets(limit=200)
                hub.latest_chat = merged
                hub._enqueue(hub.chat_queues, merged)
            elif msg_type == "satellite" and isinstance(data, dict):
                hub.latest_satellite = data
                hub._enqueue(hub.satellite_queues, data)
            elif msg_type == "scanner" and isinstance(data, dict):
                hub.latest_scanner = data
                hub._enqueue(hub.scanner_queues, data)
            elif msg_type == "audio_meta" and isinstance(data, dict):
                hub._enqueue(hub.audio_queues, ("text", json.dumps(data)))
            elif msg_type == "cmd_res":
                hub.resolve_command(payload)
    except (WebSocketDisconnect, asyncio.TimeoutError):
        pass
    finally:
        if hub.host_ws is websocket:
            hub.host_ws = None
            hub.host_name = None
            hub.latest_status = None
            hub.latest_adsb = {**hub.latest_adsb, "running": False}
            hub.latest_ais = {**hub.latest_ais, "running": False}
            hub.latest_gps = {**hub.latest_gps, "running": False}
            hub.latest_chat = {**hub.latest_chat, "running": False}
            hub.latest_satellite = {**hub.latest_satellite, "running": False}
            hub.latest_scanner = {**hub.latest_scanner, "running": False}
            hub._enqueue(hub.adsb_queues, hub.latest_adsb)
            hub._enqueue(hub.ais_queues, hub.latest_ais)
            hub._enqueue(hub.gps_queues, hub.latest_gps)
            hub._enqueue(hub.chat_queues, hub.latest_chat)
            hub._enqueue(hub.satellite_queues, hub.latest_satellite)
            hub._enqueue(hub.scanner_queues, hub.latest_scanner)
            hub.fail_all_pending("Hoster disconnected.")
            hub.broadcast_status()


@app.websocket("/ws/status")
async def ws_status(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=16)
    hub.status_queues.add(q)
    try:
        await websocket.send_text(json.dumps(hub.status_snapshot()))
        hub.broadcast_status()
        await hub.send_subscribers()
        while True:
            snap = await q.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        hub.status_queues.discard(q)
        hub.broadcast_status()
        await hub.send_subscribers()


@app.websocket("/ws/adsb")
async def ws_adsb(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=8)
    hub.adsb_queues.add(q)
    try:
        await websocket.send_text(json.dumps(hub.latest_adsb))
        await hub.send_subscribers()
        while True:
            snap = await q.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        hub.adsb_queues.discard(q)
        await hub.send_subscribers()


@app.websocket("/ws/ais")
async def ws_ais(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=8)
    hub.ais_queues.add(q)
    try:
        await websocket.send_text(json.dumps(hub.latest_ais))
        await hub.send_subscribers()
        while True:
            snap = await q.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        hub.ais_queues.discard(q)
        await hub.send_subscribers()


@app.websocket("/ws/waterfall")
async def ws_waterfall(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=6)
    hub.waterfall_queues.add(q)
    try:
        await hub.send_subscribers()
        while True:
            frame = await q.get()
            await websocket.send_text(json.dumps(frame))
    except WebSocketDisconnect:
        pass
    finally:
        hub.waterfall_queues.discard(q)
        await hub.send_subscribers()


@app.websocket("/ws/gps")
async def ws_gps(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=4)
    hub.gps_queues.add(q)
    try:
        await websocket.send_text(json.dumps(hub.latest_gps))
        await hub.send_subscribers()
        while True:
            snap = await q.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        hub.gps_queues.discard(q)
        await hub.send_subscribers()


@app.websocket("/ws/chat")
async def ws_chat(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=16)
    hub.chat_queues.add(q)
    try:
        await websocket.send_text(json.dumps(hub.latest_chat))
        await hub.send_subscribers()
        while True:
            snap = await q.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        hub.chat_queues.discard(q)
        await hub.send_subscribers()


@app.websocket("/ws/satellite")
async def ws_satellite(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=12)
    hub.satellite_queues.add(q)
    try:
        await websocket.send_text(json.dumps(hub.latest_satellite))
        await hub.send_subscribers()
        while True:
            snap = await q.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        hub.satellite_queues.discard(q)
        await hub.send_subscribers()


@app.websocket("/ws/scanner")
async def ws_scanner(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=12)
    hub.scanner_queues.add(q)
    try:
        await websocket.send_text(json.dumps(hub.latest_scanner))
        await hub.send_subscribers()
        while True:
            snap = await q.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        hub.scanner_queues.discard(q)
        await hub.send_subscribers()


@app.websocket("/ws/audio")
async def ws_audio(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Tuple[str, Any]] = asyncio.Queue(maxsize=32)
    hub.audio_queues.add(q)
    try:
        await hub.send_subscribers()
        while True:
            kind, payload = await q.get()
            if kind == "bytes":
                await websocket.send_bytes(payload)
            else:
                await websocket.send_text(payload)
    except WebSocketDisconnect:
        pass
    finally:
        hub.audio_queues.discard(q)
        await hub.send_subscribers()


@app.websocket("/ws/tracker")
async def ws_tracker(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=32)
    hub.tracker_queues.add(q)
    try:
        while True:
            ev = await q.get()
            await websocket.send_text(json.dumps(ev))
    except WebSocketDisconnect:
        pass
    finally:
        hub.tracker_queues.discard(q)


if FRONTEND_DIST.exists():
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/manifest.json")
    async def serve_manifest() -> FileResponse:
        return FileResponse(str(FRONTEND_DIST / "manifest.json"))

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str) -> FileResponse:
        candidate = FRONTEND_DIST / full_path
        if full_path and candidate.is_file():
            return FileResponse(str(candidate))
        return FileResponse(str(FRONTEND_DIST / "index.html"))
