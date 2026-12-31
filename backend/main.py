"""HK SDR Hub FastAPI server: single-dongle controller, ADS-B, AIS, Waterfall Radio, and GPS L1."""

from __future__ import annotations

import asyncio
import base64
import json
import os
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.adsb_service import AdsbService
from backend.ais_service import AisService
from backend.config import (
    FRONTEND_DIST,
    get_antenna_coach,
    get_fm_networks_sorted,
    load_presets,
)
from backend.enrichment import enrich_aircraft, enrich_vessel, lookup_ip_location
from backend.flipper_chat_service import FlipperChatService
from backend.gps_service import GpsService
from backend.hardware_manager import HardwareManager
from backend.host_relay_client import HostRelayClient
from backend.radio_service import RadioService, set_bias_t_hardware
from backend.satellite_service import SatelliteService
from backend.scanner_service import BandScannerService
from backend.space_weather import SpaceWeatherService
from backend.tracker_service import TrackerService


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


class ChatStartRequest(BaseModel):
    frequency_hz: int = Field(default=433_920_000, ge=500_000, le=1_766_000_000)
    gain_db: Optional[float] = Field(default=None, ge=0.0, le=49.6)
    bias_t: Optional[bool] = None
    long_range: bool = True
    encryption_mode: Optional[str] = None
    secret: Optional[str] = None


class ChatConfigRequest(BaseModel):
    long_range: Optional[bool] = None
    encryption_mode: Optional[str] = None
    secret: Optional[str] = None


class SatelliteStartRequest(BaseModel):
    satellite_id: str = Field(default="meteor-m2-4")
    frequency_hz: Optional[int] = Field(default=None, ge=100_000_000, le=1_766_000_000)
    protocol: Optional[str] = None
    gain_db: Optional[float] = Field(default=None, ge=0.0, le=49.6)
    bias_t: Optional[bool] = None
    enhancement: Optional[str] = None
    auto_doppler: bool = True


class SatelliteEnhancementRequest(BaseModel):
    enhancement: str = Field(default="msa")


class SatelliteDemoRequest(BaseModel):
    protocol: str = Field(default="apt")
    enhancement: Optional[str] = None


class SatelliteWavDecodeRequest(BaseModel):
    wav_b64: str
    protocol: str = Field(default="apt")
    satellite_name: str = Field(default="Uploaded Pass")
    enhancement: Optional[str] = None


class ScannerStartRequest(BaseModel):
    band_id: Optional[str] = Field(default="hk-airband")
    start_hz: Optional[int] = Field(default=None, ge=500_000, le=1_766_000_000)
    end_hz: Optional[int] = Field(default=None, ge=500_000, le=1_766_000_000)
    threshold_db: Optional[float] = Field(default=None, ge=3.0, le=30.0)
    gain_db: Optional[float] = Field(default=None, ge=0.0, le=49.6)
    bias_t: Optional[bool] = None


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
flipper_chat = FlipperChatService(on_error=_handle_decoder_error)
satellite = SatelliteService(on_error=_handle_decoder_error)
scanner = BandScannerService(on_error=_handle_decoder_error)
space_weather = SpaceWeatherService()
tracker = TrackerService()
_tracker_queues: set[asyncio.Queue[Dict[str, Any]]] = set()


def _publish_tracker_events(events: List[Dict[str, Any]]) -> None:
    if not events:
        return
    for ev in events:
        public_ev = {k: v for k, v in ev.items() if k != "webhook_url"}
        for q in list(_tracker_queues):
            if q.full():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                q.put_nowait(public_ev)
            except asyncio.QueueFull:
                pass
    try:
        asyncio.get_running_loop().create_task(tracker.fire_webhooks(events))
    except RuntimeError:
        pass

hw.register_stop_callback("adsb", adsb.stop)
hw.register_stop_callback("ais", ais.stop)
hw.register_stop_callback("radio", radio.stop)
hw.register_stop_callback("gps", gps.stop)
hw.register_stop_callback("chat", flipper_chat.stop)
hw.register_stop_callback("satellite", satellite.stop)
hw.register_stop_callback("scanner", scanner.stop)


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

    async def _track_adsb(snap: Dict[str, Any]) -> None:
        _publish_tracker_events(tracker.ingest_adsb(snap))

    async def _track_ais(snap: Dict[str, Any]) -> None:
        _publish_tracker_events(tracker.ingest_ais(snap))

    async def _track_chat(snap: Dict[str, Any]) -> None:
        tracker.ingest_chat_snapshot(snap, host_name=os.environ.get("HK_SDR_HOST_NAME", "").strip() or "local")

    # Hydrate local Flipper chat history from SQLite / D1 if empty
    if not flipper_chat._decoder.messages:
        for msg in tracker.list_chat_messages(limit=200):
            flipper_chat._decoder.messages.append(msg)
    if not flipper_chat._decoder.packets:
        for pkt in reversed(tracker.list_chat_packets(limit=200)):
            flipper_chat._decoder.packets.append(pkt)

    adsb.subscribe(_track_adsb)
    ais.subscribe(_track_ais)
    flipper_chat.subscribe(_track_chat)
    relay_url = os.environ.get("HK_SDR_RELAY_URL", "").strip()
    relay_client: Optional[HostRelayClient] = None
    if relay_url:
        relay_client = HostRelayClient(
            relay_url=relay_url,
            app=app,
            hw=hw,
            adsb=adsb,
            ais=ais,
            radio=radio,
            gps=gps,
            flipper_chat=flipper_chat,
            satellite=satellite,
            scanner=scanner,
            host_name=os.environ.get("HK_SDR_HOST_NAME", "").strip() or None,
        )
        relay_client.start()
    try:
        yield
    finally:
        adsb.unsubscribe(_track_adsb)
        ais.unsubscribe(_track_ais)
        flipper_chat.unsubscribe(_track_chat)
        if relay_client is not None:
            await relay_client.stop()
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


@app.get("/api/location/ip")
async def get_ip_location(request: Request) -> Dict[str, Any]:
    fwd = request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for") or ""
    client_ip = fwd.split(",")[0].strip() if fwd else (request.client.host if request.client else None)
    loc = await lookup_ip_location(client_ip)
    if loc is None:
        raise HTTPException(status_code=503, detail="IP geolocation lookup unavailable.")
    return loc


@app.post("/api/location")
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


@app.post("/api/radio/scan-fm")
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


@app.post("/api/mode/gps")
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


@app.post("/api/mode/chat")
async def start_chat(req: ChatStartRequest | None = None) -> Dict[str, Any]:
    req = req or ChatStartRequest()
    async with hw.lock():
        default_gain = float(get_antenna_coach("chat", req.frequency_hz)["gain_default_db"])
        gain = req.gain_db if req.gain_db is not None else (hw.gain_db if hw.mode == "chat" else default_gain)
        try:
            await hw.prepare_mode_transition("chat", gain_db=gain, bias_t=req.bias_t)
            hw.mode = "chat"
            hw.chat_freq_hz = int(req.frequency_hz)
            iq_rate = await flipper_chat.start(
                frequency_hz=req.frequency_hz,
                gain_db=hw.gain_db,
                bias_t=hw.bias_t,
                long_range=req.long_range,
                encryption_mode=req.encryption_mode,
                secret=req.secret,
            )
            hw.sample_rate_hz = iq_rate
        except ValueError as exc:
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=400, detail=str(exc))
        except Exception as exc:
            hw.report_decoder_error(str(exc))
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=409, detail=hw.last_error or str(exc))
    await hw.notify()
    return {"status": hw.snapshot(), "chat": flipper_chat.snapshot()}


@app.post("/api/chat/config")
async def update_chat_config(req: ChatConfigRequest) -> Dict[str, Any]:
    try:
        snap = await flipper_chat.update_config(
            long_range=req.long_range,
            encryption_mode=req.encryption_mode,
            secret=req.secret,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"chat": snap}


@app.post("/api/chat/clear")
async def clear_chat_history() -> Dict[str, Any]:
    tracker.clear_chat()
    return {"chat": await flipper_chat.clear()}


@app.get("/api/chat/snapshot")
async def get_chat_snapshot() -> Dict[str, Any]:
    return flipper_chat.snapshot()


@app.post("/api/mode/satellite")
async def start_satellite(req: SatelliteStartRequest | None = None) -> Dict[str, Any]:
    req = req or SatelliteStartRequest()
    async with hw.lock():
        default_gain = float(get_antenna_coach("satellite", req.frequency_hz or 137_900_000)["gain_default_db"])
        gain = req.gain_db if req.gain_db is not None else (hw.gain_db if hw.mode == "satellite" else default_gain)
        try:
            await hw.prepare_mode_transition("satellite", gain_db=gain, bias_t=req.bias_t)
            hw.mode = "satellite"
            satellite.set_observer_location(hw.user_lat, hw.user_lon)
            iq_rate = await satellite.start(
                satellite_id=req.satellite_id,
                frequency_hz=req.frequency_hz,
                protocol=req.protocol,
                gain_db=hw.gain_db,
                bias_t=hw.bias_t,
                enhancement=req.enhancement,
                auto_doppler=req.auto_doppler,
            )
            hw.satellite_freq_hz = satellite.frequency_hz
            hw.sample_rate_hz = iq_rate
        except Exception as exc:
            hw.report_decoder_error(str(exc))
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=409, detail=hw.last_error or str(exc))
    await hw.notify()
    return {"status": hw.snapshot(), "satellite": satellite.snapshot()}


@app.get("/api/satellite/snapshot")
async def get_satellite_snapshot() -> Dict[str, Any]:
    return satellite.snapshot()


@app.get("/api/satellite/passes")
async def get_satellite_passes(refresh: bool = False) -> Dict[str, Any]:
    satellite.set_observer_location(hw.user_lat, hw.user_lon)
    return await satellite.get_passes(force_refresh=refresh)


@app.post("/api/satellite/enhancement")
async def set_satellite_enhancement(req: SatelliteEnhancementRequest) -> Dict[str, Any]:
    try:
        snap = await satellite.set_enhancement(req.enhancement)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"satellite": snap}


@app.post("/api/satellite/save")
async def save_satellite_capture() -> Dict[str, Any]:
    meta = await satellite.save_current_capture()
    if meta is None:
        raise HTTPException(status_code=400, detail="No decoded satellite scanlines available to save yet.")
    return {"photo": meta, "satellite": satellite.snapshot()}


@app.post("/api/satellite/demo")
async def run_satellite_demo(req: SatelliteDemoRequest | None = None) -> Dict[str, Any]:
    req = req or SatelliteDemoRequest()
    return await satellite.run_demo_decode(protocol=req.protocol, enhancement=req.enhancement)


@app.post("/api/satellite/decode-wav")
async def decode_satellite_wav(req: SatelliteWavDecodeRequest) -> Dict[str, Any]:
    try:
        wav_bytes = base64.b64decode(req.wav_b64)
        return await satellite.decode_uploaded_wav(
            wav_bytes=wav_bytes,
            protocol=req.protocol,
            satellite_name=req.satellite_name,
            enhancement=req.enhancement,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"WAV decode failed: {exc}")


@app.get("/api/satellite/photos/{photo_id}.png")
async def get_satellite_photo_png(photo_id: str) -> Response:
    data = satellite.get_photo_bytes(photo_id)
    if data is None:
        raise HTTPException(status_code=404, detail="Satellite photo not found.")
    return Response(content=data, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})


@app.get("/api/satellite/photos/{photo_id}/b64")
async def get_satellite_photo_b64(photo_id: str) -> Dict[str, Any]:
    data = satellite.get_photo_bytes(photo_id)
    if data is None:
        raise HTTPException(status_code=404, detail="Satellite photo not found.")
    return {"photo_id": photo_id, "b64": base64.b64encode(data).decode("ascii")}


@app.delete("/api/satellite/photos/{photo_id}")
async def delete_satellite_photo(photo_id: str) -> Dict[str, Any]:
    deleted = satellite.delete_photo(photo_id)
    await satellite._broadcast_snapshot()
    return {"deleted": deleted, "satellite": satellite.snapshot()}


@app.post("/api/mode/scanner")
async def start_scanner(req: ScannerStartRequest | None = None) -> Dict[str, Any]:
    req = req or ScannerStartRequest()
    async with hw.lock():
        gain = req.gain_db if req.gain_db is not None else (hw.gain_db if hw.mode == "scanner" else 30.0)
        try:
            await hw.prepare_mode_transition("scanner", gain_db=gain, bias_t=req.bias_t)
            hw.mode = "scanner"
            iq_rate = await scanner.start(
                band_id=req.band_id,
                start_hz=req.start_hz,
                end_hz=req.end_hz,
                threshold_db=req.threshold_db,
                gain_db=hw.gain_db,
                bias_t=hw.bias_t,
            )
            hw.scanner_freq_hz = (scanner.start_hz + scanner.end_hz) // 2
            hw.sample_rate_hz = iq_rate
        except Exception as exc:
            hw.report_decoder_error(str(exc))
            hw.mode = "idle"
            await hw.notify()
            raise HTTPException(status_code=409, detail=hw.last_error or str(exc))
    await hw.notify()
    return {"status": hw.snapshot(), "scanner": scanner.snapshot()}


@app.get("/api/scanner/snapshot")
async def get_scanner_snapshot() -> Dict[str, Any]:
    return scanner.snapshot()


@app.post("/api/scanner/clear")
async def clear_scanner_hits() -> Dict[str, Any]:
    return {"scanner": await scanner.clear_hits()}


@app.get("/api/space-weather")
async def get_space_weather(refresh: bool = False) -> Dict[str, Any]:
    return await space_weather.get_snapshot(force_refresh=refresh)


@app.get("/api/storage/status")
async def get_storage_status() -> Dict[str, Any]:
    return tracker.storage_status()


@app.post("/api/gps/locate")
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
        if prev_mode in ("adsb", "ais", "radio", "chat"):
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
                elif prev_mode == "chat":
                    iq_rate = await flipper_chat.start(
                        frequency_hz=hw.chat_freq_hz,
                        gain_db=hw.gain_db,
                        bias_t=hw.bias_t,
                        long_range=flipper_chat.snapshot()["long_range"],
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


@app.post("/api/hardware/settings")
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
        if need_restart and current_mode in ("adsb", "ais", "radio", "gps", "chat", "satellite"):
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
                elif current_mode == "chat":
                    iq_rate = await flipper_chat.start(
                        frequency_hz=hw.chat_freq_hz,
                        gain_db=hw.gain_db,
                        bias_t=hw.bias_t,
                        long_range=flipper_chat.snapshot()["long_range"],
                    )
                    hw.sample_rate_hz = iq_rate
                elif current_mode == "satellite":
                    iq_rate = await satellite.start(
                        satellite_id=satellite.satellite_id,
                        frequency_hz=satellite.frequency_hz,
                        protocol=satellite.protocol,
                        gain_db=hw.gain_db,
                        bias_t=hw.bias_t,
                        enhancement=satellite.enhancement,
                        auto_doppler=satellite.auto_doppler,
                    )
                    hw.sample_rate_hz = iq_rate
            except Exception as exc:
                hw.report_decoder_error(str(exc))
                hw.mode = "idle"
                await hw.notify()
                raise HTTPException(status_code=409, detail=hw.last_error or str(exc))

    await hw.notify()
    return hw.snapshot()


@app.post("/api/hardware/release")
async def release_dongle() -> Dict[str, Any]:
    set_bias_t_hardware(False)
    hw.bias_t = False
    return await hw.release_for_sdrpp()


@app.post("/api/hardware/resume")
async def resume_dongle() -> Dict[str, Any]:
    return await hw.resume_from_pause()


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


@app.get("/api/tracker/rules")
async def get_tracker_rules(kind: Optional[str] = None) -> Dict[str, Any]:
    try:
        return {"rules": tracker.list_rules(kind=kind)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/tracker/rules")
async def upsert_tracker_rule(payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        return {"rule": tracker.upsert_rule(payload)}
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
        try:
            await hw.notify()
        except Exception:
            pass
        while True:
            snap = await queue.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        hw.unsubscribe(on_status)
        try:
            await hw.notify()
        except Exception:
            pass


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
    flipper_chat.subscribe_waterfall(on_wf)
    satellite.subscribe_waterfall(on_wf)
    try:
        while True:
            frame = await queue.get()
            await websocket.send_text(json.dumps(frame))
    except WebSocketDisconnect:
        pass
    finally:
        radio.unsubscribe_waterfall(on_wf)
        flipper_chat.unsubscribe_waterfall(on_wf)
        satellite.unsubscribe_waterfall(on_wf)


@app.websocket("/ws/satellite")
async def ws_satellite(websocket: WebSocket) -> None:
    await websocket.accept()
    queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=12)

    async def on_sat(snap: Dict[str, Any]) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(snap)

    satellite.subscribe(on_sat)
    try:
        await websocket.send_text(json.dumps(satellite.snapshot()))
        while True:
            snap = await queue.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        satellite.unsubscribe(on_sat)


@app.websocket("/ws/scanner")
async def ws_scanner(websocket: WebSocket) -> None:
    await websocket.accept()
    queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=12)

    async def on_scan(snap: Dict[str, Any]) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(snap)

    scanner.subscribe(on_scan)
    try:
        await websocket.send_text(json.dumps(scanner.snapshot()))
        while True:
            snap = await queue.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        scanner.unsubscribe(on_scan)


@app.websocket("/ws/chat")
async def ws_chat(websocket: WebSocket) -> None:
    await websocket.accept()
    queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=16)

    async def on_chat(snap: Dict[str, Any]) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await queue.put(snap)

    flipper_chat.subscribe(on_chat)
    try:
        await websocket.send_text(json.dumps(flipper_chat.snapshot()))
        while True:
            snap = await queue.get()
            await websocket.send_text(json.dumps(snap))
    except WebSocketDisconnect:
        pass
    finally:
        flipper_chat.unsubscribe(on_chat)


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


@app.websocket("/ws/tracker")
async def ws_tracker(websocket: WebSocket) -> None:
    await websocket.accept()
    q: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=32)
    _tracker_queues.add(q)
    try:
        while True:
            ev = await q.get()
            await websocket.send_text(json.dumps(ev))
    except WebSocketDisconnect:
        pass
    finally:
        _tracker_queues.discard(q)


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
