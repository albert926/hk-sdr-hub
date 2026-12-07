"""HK SDR Hub FastAPI server: single-dongle controller, ADS-B, AIS, Waterfall Radio, and GPS L1."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.adsb_service import AdsbService
from backend.ais_service import AisService
from backend.auth import HostAuthManager, extract_bearer_token
from backend.config import (
    FRONTEND_DIST,
    get_antenna_coach,
    get_fm_networks_sorted,
    load_presets,
)
from backend.enrichment import enrich_aircraft, enrich_vessel
from backend.gps_service import GpsService
from backend.hardware_manager import HardwareManager
from backend.radio_service import RadioService, set_bias_t_hardware


class ModeStartRequest(BaseModel):
    gain_db: Optional[float] = Field(default=None, ge=0.0, le=49.6)
    bias_t: Optional[bool] = None


class RadioTuneRequest(BaseModel):
    frequency_hz: int = Field(ge=500_000, le=1_766_000_000)
    mode: str = Field(default="WFM")
    bandwidth_hz: int = Field(default=200000, ge=1000, le=250000)
    gain_db: Optional[float] = Field(default=None, ge=0.0, le=49.6)
    squelch_db: Optional[float] = Field(default=None, ge=-100.0, le=0.0)
    preset_id: Optional[str] = None
    preset_name: Optional[str] = None
    bias_t: Optional[bool] = None


class HardwareSettingsRequest(BaseModel):
    gain_db: Optional[float] = Field(default=None, ge=0.0, le=49.6)
    squelch_db: Optional[float] = Field(default=None, ge=-100.0, le=0.0)
    bias_t: Optional[bool] = None
    confirm_bias_t: bool = False
    eco_mode: Optional[bool] = None


class LocationRequest(BaseModel):
    lat: float = Field(ge=-90.0, le=90.0)
    lon: float = Field(ge=-180.0, le=180.0)
    source: str = Field(default="browser")


class HostLoginRequest(BaseModel):
    password: str = Field(default="")
    kick_others: bool = False


host_auth = HostAuthManager()
host_auth.get_master_password()


def require_host_auth(authorization: Optional[str] = Header(default=None)) -> str:
    token = extract_bearer_token(authorization)
    if not host_auth.verify_token(token):
        raise HTTPException(
            status_code=401,
            detail="Hoster Master Password required (session missing, expired, or kicked).",
        )
    assert token is not None
    return token


hw = HardwareManager()


def _handle_decoder_error(message: str) -> None:
    hw.report_decoder_error(message)
    hw.mode = "idle"
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(hw.notify())
    except RuntimeError:
        pass


adsb = AdsbService(on_error=_handle_decoder_error)
ais = AisService(on_error=_handle_decoder_error)
radio = RadioService(on_error=_handle_decoder_error)
gps = GpsService(on_error=_handle_decoder_error)

hw.register_stop_callback("adsb", adsb.stop)
hw.register_stop_callback("ais", ais.stop)
hw.register_stop_callback("radio", radio.stop)
hw.register_stop_callback("gps", gps.stop)


async def _status_monitor_loop() -> None:
    while True:
        await asyncio.sleep(2.5)
        prev = (hw.dongle_connected, hw.sdrpp_running, hw.usb_conflict)
        hw.refresh_probe()
        curr = (hw.dongle_connected, hw.sdrpp_running, hw.usb_conflict)
        if prev != curr:
            await hw.notify()


@asynccontextmanager
async def lifespan(_: FastAPI):
    hw.refresh_probe()
    monitor = asyncio.create_task(_status_monitor_loop())
    try:
        yield
    finally:
        monitor.cancel()
        try:
            await monitor
        except asyncio.CancelledError:
            pass
        await hw.stop_all_decoders()


app = FastAPI(title="HK SDR Hub", version="2.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/auth/status")
async def get_auth_status(authorization: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    token = extract_bearer_token(authorization)
    return {
        "password_required": True,
        "authenticated": host_auth.verify_token(token),
        "active_host_sessions": host_auth.active_count(),
    }


@app.post("/api/auth/host")
async def login_host(req: HostLoginRequest, request: Request) -> Dict[str, Any]:
    client_ip = request.client.host if request.client else "unknown"
    token, ttl, count = host_auth.login(
        password=req.password,
        client_ip=client_ip,
        kick_others=req.kick_others,
    )
    return {
        "token": token,
        "expires_in_sec": ttl,
        "active_host_sessions": count,
    }


@app.post("/api/auth/kick")
async def kick_other_hosts(token: str = Depends(require_host_auth)) -> Dict[str, Any]:
    kicked = host_auth.kick_others(token)
    return {
        "kicked": kicked,
        "active_host_sessions": host_auth.active_count(),
    }


@app.post("/api/auth/logout")
async def logout_host(authorization: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    host_auth.logout(extract_bearer_token(authorization))
    return {"ok": True}


@app.get("/api/status")
async def get_status() -> Dict[str, Any]:
    hw.refresh_probe()
    return hw.snapshot()


@app.get("/api/presets")
async def get_presets() -> Dict[str, Any]:
    data = load_presets()
    data["fm_networks"] = get_fm_networks_sorted(
        user_lat=hw.user_lat,
        user_lon=hw.user_lon,
        measured_db=radio.measured_fm_db,
    )
    return data


@app.post("/api/location", dependencies=[Depends(require_host_auth)])
async def set_location(req: LocationRequest) -> Dict[str, Any]:
    hw.user_lat = float(req.lat)
    hw.user_lon = float(req.lon)
    hw.location_source = req.source
    adsb.set_reference_location(hw.user_lat, hw.user_lon)
    ais.set_reference_location(hw.user_lat, hw.user_lon)
    await hw.notify()
    return {
        "status": hw.snapshot(),
        "fm_networks": get_fm_networks_sorted(hw.user_lat, hw.user_lon, radio.measured_fm_db),
    }


@app.post("/api/mode/adsb", dependencies=[Depends(require_host_auth)])
async def start_adsb(req: ModeStartRequest | None = None) -> Dict[str, Any]:
    req = req or ModeStartRequest()
    async with hw.lock():
        default_gain = float(get_antenna_coach("adsb")["gain_default_db"])
        gain = req.gain_db if req.gain_db is not None else (hw.gain_db if hw.mode == "adsb" else default_gain)
        try:
            await hw.prepare_mode_transition("adsb", gain_db=gain, bias_t=req.bias_t)
            hw.mode = "adsb"
            await adsb.start(gain_db=hw.gain_db, bias_t=hw.bias_t)
        except Exception as exc:
            hw.report_decoder_error(str(exc))
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=409, detail=hw.last_error or str(exc))
    await hw.notify()
    return hw.snapshot()


@app.post("/api/mode/ais", dependencies=[Depends(require_host_auth)])
async def start_ais(req: ModeStartRequest | None = None) -> Dict[str, Any]:
    req = req or ModeStartRequest()
    async with hw.lock():
        default_gain = float(get_antenna_coach("ais")["gain_default_db"])
        gain = req.gain_db if req.gain_db is not None else (hw.gain_db if hw.mode == "ais" else default_gain)
        try:
            await hw.prepare_mode_transition("ais", gain_db=gain, bias_t=req.bias_t)
            hw.mode = "ais"
            await ais.start(gain_db=hw.gain_db, bias_t=hw.bias_t)
        except Exception as exc:
            hw.report_decoder_error(str(exc))
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=409, detail=hw.last_error or str(exc))
    await hw.notify()
    return hw.snapshot()


@app.post("/api/mode/radio", dependencies=[Depends(require_host_auth)])
async def tune_radio(req: RadioTuneRequest) -> Dict[str, Any]:
    async with hw.lock():
        coach = get_antenna_coach("radio", req.frequency_hz)
        gain = req.gain_db if req.gain_db is not None else (
            hw.gain_db if hw.mode == "radio" else float(coach["gain_default_db"])
        )
        if req.squelch_db is not None:
            hw.squelch_db = req.squelch_db

        same_center_running = (
            hw.mode == "radio"
            and hw.active_freq_hz == req.frequency_hz
            and req.gain_db is None
            and req.bias_t is None
            and radio.update_live_demod(req.mode.upper(), req.bandwidth_hz, hw.squelch_db)
        )

        if same_center_running:
            hw.radio_mode = req.mode.upper()
            hw.bandwidth_hz = req.bandwidth_hz
            if req.preset_id is not None:
                hw.active_preset_id = req.preset_id
            if req.preset_name is not None:
                hw.active_preset_name = req.preset_name
        else:
            try:
                await hw.prepare_mode_transition("radio", gain_db=gain, bias_t=req.bias_t)
                hw.mode = "radio"
                hw.active_freq_hz = req.frequency_hz
                hw.radio_mode = req.mode.upper()
                hw.bandwidth_hz = req.bandwidth_hz
                hw.active_preset_id = req.preset_id
                hw.active_preset_name = req.preset_name
                iq_rate = await radio.start(
                    frequency_hz=req.frequency_hz,
                    demod_mode=hw.radio_mode,
                    bandwidth_hz=req.bandwidth_hz,
                    gain_db=hw.gain_db,
                    squelch_db=hw.squelch_db,
                    bias_t=hw.bias_t,
                    eco_mode=hw.eco_mode,
                )
                hw.sample_rate_hz = iq_rate
            except Exception as exc:
                hw.report_decoder_error(str(exc))
                hw.mode = "idle"
                await hw.notify()
                raise HTTPException(status_code=409, detail=hw.last_error or str(exc))
    await hw.notify()
    return hw.snapshot()


@app.post("/api/radio/scan-fm", dependencies=[Depends(require_host_auth)])
async def scan_fm_band() -> Dict[str, Any]:
    """Scan 87.5-108 MHz with V4L to rank HK & PRD FM transmitters by live signal strength."""
    async with hw.lock():
        prev_mode = hw.mode
        prev_freq = hw.active_freq_hz
        prev_rmode = hw.radio_mode
        prev_bw = hw.bandwidth_hz
        prev_gain = hw.gain_db

        presets = load_presets()
        all_freqs: List[int] = []
        for net in presets.get("fm_networks", []):
            for tx in net.get("transmitters", []):
                all_freqs.append(int(tx["frequency_hz"]))

        try:
            await hw.prepare_mode_transition("radio", gain_db=20.0 if prev_mode != "radio" else prev_gain)
            measured = await radio.scan_fm_band(all_freqs, gain_db=hw.gain_db, bias_t=hw.bias_t)
        except Exception as exc:
            hw.report_decoder_error(str(exc))
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=409, detail=hw.last_error or str(exc))

        # Resume radio if user was listening
        if prev_mode == "radio" and prev_freq is not None:
            try:
                hw.mode = "radio"
                iq_rate = await radio.start(
                    frequency_hz=prev_freq,
                    demod_mode=prev_rmode,
                    bandwidth_hz=prev_bw,
                    gain_db=hw.gain_db,
                    squelch_db=hw.squelch_db,
                    bias_t=hw.bias_t,
                    eco_mode=hw.eco_mode,
                )
                hw.sample_rate_hz = iq_rate
            except Exception:
                hw.mode = "idle"
        else:
            hw.mode = "idle"

    await hw.notify()
    return {
        "scanned_count": len(measured),
        "fm_networks": get_fm_networks_sorted(hw.user_lat, hw.user_lon, radio.measured_fm_db),
    }


@app.post("/api/mode/gps", dependencies=[Depends(require_host_auth)])
async def start_gps(req: ModeStartRequest | None = None) -> Dict[str, Any]:
    req = req or ModeStartRequest()
    async with hw.lock():
        default_gain = float(get_antenna_coach("gps")["gain_default_db"])
        gain = req.gain_db if req.gain_db is not None else (hw.gain_db if hw.mode == "gps" else default_gain)
        try:
            await hw.prepare_mode_transition("gps", gain_db=gain, bias_t=req.bias_t)
            hw.mode = "gps"
            hw.sample_rate_hz = 2_048_000
            await gps.start(gain_db=hw.gain_db, bias_t=hw.bias_t, eco_mode=hw.eco_mode)
        except Exception as exc:
            hw.report_decoder_error(str(exc))
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=409, detail=hw.last_error or str(exc))
    await hw.notify()
    return {"status": hw.snapshot(), "gps": gps.snapshot()}


@app.post("/api/gps/locate", dependencies=[Depends(require_host_auth)])
async def temporary_gps_locate() -> Dict[str, Any]:
    """Pause ADS-B or AIS temporarily, run a V4L 1575.42 MHz GPS L1 scan, then resume."""
    async with hw.lock():
        prev_mode = hw.mode
        prev_gain = hw.gain_db
        prev_freq = hw.active_freq_hz
        prev_rmode = hw.radio_mode
        prev_bw = hw.bandwidth_hz

        try:
            await hw.prepare_mode_transition("gps", gain_db=38.0)
            gps_result = await gps.run_once(gain_db=38.0, bias_t=hw.bias_t, eco_mode=hw.eco_mode)
        except Exception as exc:
            hw.report_decoder_error(str(exc))
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=409, detail=hw.last_error or str(exc))

        resumed_mode = "idle"
        if prev_mode in ("adsb", "ais", "radio"):
            try:
                await hw.prepare_mode_transition(prev_mode, gain_db=prev_gain)
                hw.mode = prev_mode
                if prev_mode == "adsb":
                    await adsb.start(gain_db=hw.gain_db, bias_t=hw.bias_t)
                elif prev_mode == "ais":
                    await ais.start(gain_db=hw.gain_db, bias_t=hw.bias_t)
                elif prev_mode == "radio" and prev_freq is not None:
                    iq_rate = await radio.start(
                        frequency_hz=prev_freq,
                        demod_mode=prev_rmode,
                        bandwidth_hz=prev_bw,
                        gain_db=hw.gain_db,
                        squelch_db=hw.squelch_db,
                        bias_t=hw.bias_t,
                        eco_mode=hw.eco_mode,
                    )
                    hw.sample_rate_hz = iq_rate
                resumed_mode = prev_mode
            except Exception as exc:
                hw.report_decoder_error(str(exc))
                hw.mode = "idle"
        else:
            hw.mode = "idle"

    await hw.notify()
    return {
        "gps": gps_result,
        "resumed_mode": resumed_mode,
        "status": hw.snapshot(),
    }


@app.post("/api/hardware/settings", dependencies=[Depends(require_host_auth)])
async def update_hardware_settings(req: HardwareSettingsRequest) -> Dict[str, Any]:
    async with hw.lock():
        if req.bias_t is True and not req.confirm_bias_t:
            raise HTTPException(
                status_code=400,
                detail="Enabling Bias-T requires explicit confirmation (powered LNA/active antenna only).",
            )

        need_restart = False
        if req.gain_db is not None and abs(req.gain_db - hw.gain_db) > 0.05:
            hw.gain_db = max(0.0, min(49.6, float(req.gain_db)))
            need_restart = True
        if req.bias_t is not None and req.bias_t != hw.bias_t:
            hw.bias_t = bool(req.bias_t)
            set_bias_t_hardware(hw.bias_t)
            need_restart = True
        if req.eco_mode is not None and req.eco_mode != hw.eco_mode:
            hw.eco_mode = bool(req.eco_mode)
            need_restart = True
        if req.squelch_db is not None:
            hw.squelch_db = max(-100.0, min(0.0, float(req.squelch_db)))
            if hw.mode == "radio" and not need_restart:
                radio.update_live_demod(hw.radio_mode, hw.bandwidth_hz, hw.squelch_db)

        current_mode = hw.mode
        if need_restart and current_mode in ("adsb", "ais", "radio", "gps"):
            try:
                await hw.stop_all_decoders()
                if current_mode == "adsb":
                    await adsb.start(gain_db=hw.gain_db, bias_t=hw.bias_t)
                elif current_mode == "ais":
                    await ais.start(gain_db=hw.gain_db, bias_t=hw.bias_t)
                elif current_mode == "radio" and hw.active_freq_hz is not None:
                    iq_rate = await radio.start(
                        frequency_hz=hw.active_freq_hz,
                        demod_mode=hw.radio_mode,
                        bandwidth_hz=hw.bandwidth_hz,
                        gain_db=hw.gain_db,
                        squelch_db=hw.squelch_db,
                        bias_t=hw.bias_t,
                        eco_mode=hw.eco_mode,
                    )
                    hw.sample_rate_hz = iq_rate
                elif current_mode == "gps":
                    await gps.start(gain_db=hw.gain_db, bias_t=hw.bias_t, eco_mode=hw.eco_mode)
            except Exception as exc:
                hw.report_decoder_error(str(exc))
                hw.mode = "idle"
                await hw.notify()
                raise HTTPException(status_code=409, detail=hw.last_error or str(exc))

    await hw.notify()
    return hw.snapshot()


@app.post("/api/hardware/release", dependencies=[Depends(require_host_auth)])
async def release_dongle() -> Dict[str, Any]:
    set_bias_t_hardware(False)
    hw.bias_t = False
    return await hw.release_for_sdrpp()


@app.get("/api/adsb/snapshot")
async def get_adsb_snapshot() -> Dict[str, Any]:
    return adsb.snapshot()


@app.get("/api/ais/snapshot")
async def get_ais_snapshot() -> Dict[str, Any]:
    return ais.snapshot()


@app.get("/api/gps/snapshot")
async def get_gps_snapshot() -> Dict[str, Any]:
    return gps.snapshot()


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


@app.websocket("/ws/status")
async def ws_status(websocket: WebSocket) -> None:
    await websocket.accept()
    queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=16)

    async def on_status(snap: Dict[str, Any]) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(snap)

    hw.subscribe(on_status)
    try:
        hw.refresh_probe()
        await websocket.send_text(json.dumps(hw.snapshot()))
        while True:
            snap = await queue.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        hw.unsubscribe(on_status)


@app.websocket("/ws/adsb")
async def ws_adsb(websocket: WebSocket) -> None:
    await websocket.accept()
    queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=8)

    async def on_adsb(snap: Dict[str, Any]) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(snap)

    adsb.subscribe(on_adsb)
    try:
        await websocket.send_text(json.dumps(adsb.snapshot()))
        while True:
            snap = await queue.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        adsb.unsubscribe(on_adsb)


@app.websocket("/ws/ais")
async def ws_ais(websocket: WebSocket) -> None:
    await websocket.accept()
    queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=8)

    async def on_ais(snap: Dict[str, Any]) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(snap)

    ais.subscribe(on_ais)
    try:
        await websocket.send_text(json.dumps(ais.snapshot()))
        while True:
            snap = await queue.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        ais.unsubscribe(on_ais)


@app.websocket("/ws/waterfall")
async def ws_waterfall(websocket: WebSocket) -> None:
    await websocket.accept()
    queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=12)

    async def on_wf(frame: Dict[str, Any]) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(frame)

    radio.subscribe_waterfall(on_wf)
    try:
        while True:
            frame = await queue.get()
            await websocket.send_text(json.dumps(frame))
    except WebSocketDisconnect:
        pass
    finally:
        radio.unsubscribe_waterfall(on_wf)


@app.websocket("/ws/gps")
async def ws_gps(websocket: WebSocket) -> None:
    await websocket.accept()
    queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=8)

    async def on_gps(snap: Dict[str, Any]) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(snap)

    gps.subscribe(on_gps)
    try:
        await websocket.send_text(json.dumps(gps.snapshot()))
        while True:
            snap = await queue.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        gps.unsubscribe(on_gps)


@app.websocket("/ws/audio")
async def ws_audio(websocket: WebSocket) -> None:
    await websocket.accept()
    queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue(maxsize=32)

    async def on_bin(data: bytes) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(("bin", data))

    async def on_meta(meta: Dict[str, Any]) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(("meta", meta))

    radio.subscribe(on_bin, on_meta)
    try:
        while True:
            kind, payload = await queue.get()
            if kind == "bin":
                await websocket.send_bytes(payload)
            else:
                await websocket.send_text(json.dumps(payload))
    except WebSocketDisconnect:
        pass
    finally:
        radio.unsubscribe(on_bin, on_meta)


if FRONTEND_DIST.exists():
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str) -> FileResponse:
        candidate = FRONTEND_DIST / full_path
        if full_path and candidate.exists() and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(FRONTEND_DIST / "index.html")
