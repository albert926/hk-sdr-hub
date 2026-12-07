"""HK SDR Hub FastAPI server: single-dongle controller, ADS-B/AIS/Radio feeds, and UI."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from typing import Any, Dict, Optional

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.adsb_service import AdsbService
from backend.ais_service import AisService
from backend.config import FRONTEND_DIST, get_antenna_coach, load_presets
from backend.hardware_manager import HardwareManager
from backend.radio_service import RadioService


class ModeStartRequest(BaseModel):
    gain_db: Optional[float] = Field(default=None, ge=0.0, le=49.6)
    bias_t: Optional[bool] = None


class RadioTuneRequest(BaseModel):
    frequency_hz: int = Field(ge=500_000, le=1_766_000_000)
    mode: str = Field(default="AM")
    bandwidth_hz: int = Field(default=10000, ge=1000, le=250000)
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

hw.register_stop_callback("adsb", adsb.stop)
hw.register_stop_callback("ais", ais.stop)
hw.register_stop_callback("radio", radio.stop)


async def _status_monitor_loop() -> None:
    while True:
        await asyncio.sleep(2.0)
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


app = FastAPI(title="HK SDR Hub", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/status")
async def get_status() -> Dict[str, Any]:
    hw.refresh_probe()
    return hw.snapshot()


@app.get("/api/presets")
async def get_presets() -> Dict[str, Any]:
    return load_presets()


@app.post("/api/mode/adsb")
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


@app.post("/api/mode/ais")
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


@app.post("/api/mode/radio")
async def tune_radio(req: RadioTuneRequest) -> Dict[str, Any]:
    async with hw.lock():
        coach = get_antenna_coach("radio", req.frequency_hz)
        gain = req.gain_db if req.gain_db is not None else (
            hw.gain_db if hw.mode == "radio" else float(coach["gain_default_db"])
        )
        if req.squelch_db is not None:
            hw.squelch_db = req.squelch_db

        try:
            await hw.prepare_mode_transition("radio", gain_db=gain, bias_t=req.bias_t)
            hw.mode = "radio"
            hw.active_freq_hz = req.frequency_hz
            hw.radio_mode = req.mode.upper()
            hw.bandwidth_hz = req.bandwidth_hz
            hw.sample_rate_hz = req.bandwidth_hz if hw.radio_mode == "WFM" else 2400000
            hw.active_preset_id = req.preset_id
            hw.active_preset_name = req.preset_name
            await radio.start(
                frequency_hz=req.frequency_hz,
                demod_mode=hw.radio_mode,
                bandwidth_hz=req.bandwidth_hz,
                gain_db=hw.gain_db,
                squelch_db=hw.squelch_db,
                bias_t=hw.bias_t,
            )
        except Exception as exc:
            hw.report_decoder_error(str(exc))
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=409, detail=hw.last_error or str(exc))
    await hw.notify()
    return hw.snapshot()


@app.post("/api/hardware/settings")
async def update_hardware_settings(req: HardwareSettingsRequest) -> Dict[str, Any]:
    async with hw.lock():
        if req.bias_t is True and not req.confirm_bias_t:
            raise HTTPException(
                status_code=400,
                detail="Enabling Bias-T requires explicit confirmation (powered LNA/active antenna only).",
            )
        if req.gain_db is not None:
            hw.gain_db = max(0.0, min(49.6, float(req.gain_db)))
        if req.squelch_db is not None:
            hw.squelch_db = max(-100.0, min(0.0, float(req.squelch_db)))
        if req.bias_t is not None:
            hw.bias_t = bool(req.bias_t)

        # Restart active decoder cleanly so new gain / Bias-T applies immediately
        current_mode = hw.mode
        if current_mode in ("adsb", "ais", "radio"):
            try:
                await hw.stop_all_decoders()
                if current_mode == "adsb":
                    await adsb.start(gain_db=hw.gain_db, bias_t=hw.bias_t)
                elif current_mode == "ais":
                    await ais.start(gain_db=hw.gain_db, bias_t=hw.bias_t)
                elif current_mode == "radio" and hw.active_freq_hz is not None:
                    await radio.start(
                        frequency_hz=hw.active_freq_hz,
                        demod_mode=hw.radio_mode,
                        bandwidth_hz=hw.bandwidth_hz,
                        gain_db=hw.gain_db,
                        squelch_db=hw.squelch_db,
                        bias_t=hw.bias_t,
                    )
            except Exception as exc:
                hw.report_decoder_error(str(exc))
                hw.mode = "idle"
                await hw.notify()
                raise HTTPException(status_code=409, detail=hw.last_error or str(exc))

    await hw.notify()
    return hw.snapshot()


@app.post("/api/hardware/release")
async def release_dongle() -> Dict[str, Any]:
    return await hw.release_for_sdrpp()


@app.get("/api/adsb/snapshot")
async def get_adsb_snapshot() -> Dict[str, Any]:
    return adsb.snapshot()


@app.get("/api/ais/snapshot")
async def get_ais_snapshot() -> Dict[str, Any]:
    return ais.snapshot()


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
