"""Central Relay Hub server for server0 (https://sdr.alberttalkstech.com).

Runs on server0 with ZERO RTL-SDR hardware attached.
- Accepts an outbound WebSocket from the Hoster device at /ws/host
- Relays live status, ADS-B, AIS, waterfall, GPS, and PCM audio to all Clients
- Forwards Client/Host+Client control POST commands down /ws/host to the Hoster
"""

from __future__ import annotations

import asyncio
import json
import shutil
import time
import uuid
from typing import Any, Dict, Optional, Set, Tuple

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from backend.config import FRONTEND_DIST, get_antenna_coach, get_fm_networks_sorted, load_presets
from backend.enrichment import enrich_aircraft, enrich_vessel


def _offline_status(connected_clients: int) -> Dict[str, Any]:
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
        "user_lat": 22.3193,
        "user_lon": 114.1694,
        "location_source": "default_hk",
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

        self.status_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.adsb_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.ais_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.waterfall_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.gps_queues: Set[asyncio.Queue[Dict[str, Any]]] = set()
        self.audio_queues: Set[asyncio.Queue[Tuple[str, Any]]] = set()

        self.pending_cmds: Dict[str, asyncio.Future[Dict[str, Any]]] = {}
        self.measured_fm_db: Dict[int, float] = {}
        self.latest_audio_sample_rate: int = 48000

    def status_snapshot(self) -> Dict[str, Any]:
        count = len(self.status_queues)
        if self.host_ws is None or self.latest_status is None:
            return _offline_status(count)
        snap = dict(self.latest_status)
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


@app.post("/api/location")
async def relay_location(request: Request) -> JSONResponse:
    raw = await request.body()
    body = None
    if raw:
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = None
    status_code, resp_body = await hub.send_command("POST", "/api/location", body=body)
    if status_code >= 400:
        detail = resp_body.get("detail") if isinstance(resp_body, dict) else str(resp_body)
        raise HTTPException(status_code=status_code, detail=detail or f"Hoster error {status_code}")
    if isinstance(resp_body, dict) and "fm_networks" not in resp_body:
        status_obj = resp_body.get("status") if isinstance(resp_body.get("status"), dict) else {}
        lat = status_obj.get("user_lat", body.get("lat", 22.3193) if isinstance(body, dict) else 22.3193)
        lon = status_obj.get("user_lon", body.get("lon", 114.1694) if isinstance(body, dict) else 114.1694)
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


@app.post("/api/hardware/settings")
async def relay_settings(request: Request) -> JSONResponse:
    return await _relay_post("/api/hardware/settings", request)


@app.post("/api/hardware/release")
async def relay_release(request: Request) -> JSONResponse:
    return await _relay_post("/api/hardware/release", request)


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
            elif msg_type == "ais" and isinstance(data, dict):
                hub.latest_ais = data
                hub._enqueue(hub.ais_queues, data)
            elif msg_type == "waterfall" and isinstance(data, dict):
                hub._enqueue(hub.waterfall_queues, data)
            elif msg_type == "gps" and isinstance(data, dict):
                hub.latest_gps = data
                hub._enqueue(hub.gps_queues, data)
            elif msg_type == "audio_meta" and isinstance(data, dict):
                if data.get("sample_rate"):
                    hub.latest_audio_sample_rate = int(data["sample_rate"])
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
            hub._enqueue(hub.adsb_queues, hub.latest_adsb)
            hub._enqueue(hub.ais_queues, hub.latest_ais)
            hub._enqueue(hub.gps_queues, hub.latest_gps)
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


@app.get("/api/audio/stream.mp3")
async def stream_audio_mp3() -> StreamingResponse:
    """Native Icecast-style live MP3 stream for iOS Safari / iOS PWA playback."""
    lame_bin = shutil.which("lame")
    if not lame_bin:
        raise HTTPException(status_code=503, detail="lame encoder not installed")

    sr_hz = 24000 if hub.latest_audio_sample_rate == 24000 else 48000
    sr_khz = "24" if sr_hz == 24000 else "48"

    async def mp3_generator():
        q: asyncio.Queue[Tuple[str, Any]] = asyncio.Queue(maxsize=48)
        hub.audio_queues.add(q)
        await hub.send_subscribers()

        proc = await asyncio.create_subprocess_exec(
            lame_bin,
            "--silent",
            "-r",
            "-s",
            sr_khz,
            "--bitwidth",
            "16",
            "--signed",
            "--little-endian",
            "-m",
            "m",
            "-b",
            "96",
            "--flush",
            "-",
            "-",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )

        async def feed_pcm() -> None:
            assert proc.stdin is not None
            try:
                # Prime encoder so iOS AVFoundation immediately receives initial MP3 frames
                proc.stdin.write(b"\x00" * 4096)
                await proc.stdin.drain()
                while True:
                    try:
                        kind, payload = await asyncio.wait_for(q.get(), timeout=0.4)
                    except asyncio.TimeoutError:
                        # Keep-alive silence prevents iOS stream stall when squelched or tuning
                        proc.stdin.write(b"\x00" * 4096)
                        await proc.stdin.drain()
                        continue
                    if kind == "bytes" and payload:
                        proc.stdin.write(payload)
                        await proc.stdin.drain()
            except (asyncio.CancelledError, BrokenPipeError, ConnectionResetError):
                pass
            except Exception:
                pass

        feed_task = asyncio.create_task(feed_pcm())
        assert proc.stdout is not None
        try:
            while True:
                chunk = await proc.stdout.read(1024)
                if not chunk:
                    break
                yield chunk
        finally:
            feed_task.cancel()
            try:
                await feed_task
            except asyncio.CancelledError:
                pass
            if proc.stdin is not None:
                try:
                    proc.stdin.close()
                except Exception:
                    pass
            if proc.returncode is None:
                try:
                    proc.terminate()
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except Exception:
                    try:
                        proc.kill()
                        await proc.wait()
                    except Exception:
                        pass
            hub.audio_queues.discard(q)
            await hub.send_subscribers()

    return StreamingResponse(
        mp3_generator(),
        media_type="audio/mpeg",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "Pragma": "no-cache",
            "X-Accel-Buffering": "no",
            "icy-name": "HK SDR Hub Live Radio",
        },
    )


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
