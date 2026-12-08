"""Outbound Hoster Relay Client: connects a local V4L Hoster to a remote Relay Hub (e.g. server0)."""

from __future__ import annotations

import asyncio
import json
import socket
from typing import Any, Callable, Dict, Optional
from urllib.parse import urlencode, urlparse

import httpx
import websockets


def normalize_relay_ws_url(raw_url: str, host_name: str) -> str:
    url = raw_url.strip().rstrip("/")
    if url.startswith("https://"):
        url = "wss://" + url[len("https://") :]
    elif url.startswith("http://"):
        url = "ws://" + url[len("http://") :]
    elif not url.startswith(("ws://", "wss://")):
        url = "wss://" + url

    parsed = urlparse(url)
    path = parsed.path or ""
    if not path.endswith("/ws/host"):
        path = f"{path.rstrip('/')}/ws/host"

    qs = urlencode({"name": host_name})
    return f"{parsed.scheme}://{parsed.netloc}{path}?{qs}"


class HostRelayClient:
    """Streams local V4L telemetry/ADS-B/AIS/Waterfall/GPS/Audio up to a central Relay Hub."""

    def __init__(
        self,
        relay_url: str,
        app: Any,
        hw: Any,
        adsb: Any,
        ais: Any,
        radio: Any,
        gps: Any,
        host_name: Optional[str] = None,
    ) -> None:
        self.host_name = host_name or socket.gethostname()
        self.ws_url = normalize_relay_ws_url(relay_url, self.host_name)
        self.app = app
        self.hw = hw
        self.adsb = adsb
        self.ais = ais
        self.radio = radio
        self.gps = gps
        self._task: Optional[asyncio.Task[None]] = None
        self._stop_event = asyncio.Event()

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._stop_event.clear()
            self._task = asyncio.create_task(self._run_loop())

    async def stop(self) -> None:
        self._stop_event.set()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                print(f"[HostRelay] Connecting outbound to {self.ws_url} ...")
                async with websockets.connect(
                    self.ws_url,
                    ping_interval=15,
                    ping_timeout=15,
                    max_size=4 * 1024 * 1024,
                ) as ws:
                    print(f"[HostRelay] Connected to relay hub as '{self.host_name}'")
                    await self._bridge_session(ws)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                print(f"[HostRelay] Disconnected ({exc}); reconnecting in 2.5s...")
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=2.5)
            except asyncio.TimeoutError:
                pass

    async def _bridge_session(self, ws: Any) -> None:
        send_queue: asyncio.Queue[Any] = asyncio.Queue(maxsize=96)

        def enqueue(item: Any) -> None:
            if send_queue.full():
                try:
                    send_queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                send_queue.put_nowait(item)
            except asyncio.QueueFull:
                pass

        async def on_status(snap: Dict[str, Any]) -> None:
            enqueue(json.dumps({"type": "status", "data": snap}))

        async def on_adsb(snap: Dict[str, Any]) -> None:
            enqueue(json.dumps({"type": "adsb", "data": snap}))

        async def on_ais(snap: Dict[str, Any]) -> None:
            enqueue(json.dumps({"type": "ais", "data": snap}))

        async def on_wf(frame: Dict[str, Any]) -> None:
            enqueue(json.dumps({"type": "waterfall", "data": frame}))

        async def on_gps(snap: Dict[str, Any]) -> None:
            enqueue(json.dumps({"type": "gps", "data": snap}))

        async def on_bin(pcm_bytes: bytes) -> None:
            enqueue(b"\x01" + pcm_bytes)

        async def on_meta(meta: Dict[str, Any]) -> None:
            enqueue(json.dumps({"type": "audio_meta", "data": meta}))

        self.hw.subscribe(on_status)
        self.adsb.subscribe(on_adsb)
        self.ais.subscribe(on_ais)
        self.radio.subscribe_waterfall(on_wf)
        self.gps.subscribe(on_gps)
        self.radio.subscribe(on_bin, on_meta)

        # Send initial hello + snapshots
        enqueue(json.dumps({"type": "hello", "data": {"host_name": self.host_name}}))
        enqueue(json.dumps({"type": "status", "data": self.hw.snapshot()}))
        enqueue(json.dumps({"type": "adsb", "data": self.adsb.snapshot()}))
        enqueue(json.dumps({"type": "ais", "data": self.ais.snapshot()}))
        enqueue(json.dumps({"type": "gps", "data": self.gps.snapshot()}))

        async def sender() -> None:
            while True:
                item = await send_queue.get()
                await ws.send(item)

        async def handle_cmd(msg: Dict[str, Any]) -> None:
            cmd_id = str(msg.get("id", ""))
            method = str(msg.get("method", "POST")).upper()
            path = str(msg.get("path", "/api/status"))
            body = msg.get("body")
            try:
                transport = httpx.ASGITransport(app=self.app)
                async with httpx.AsyncClient(transport=transport, base_url="http://local-host") as client:
                    resp = await client.request(method, path, json=body)
                try:
                    resp_body = resp.json()
                except Exception:
                    resp_body = {"detail": resp.text}
                enqueue(
                    json.dumps(
                        {
                            "type": "cmd_res",
                            "id": cmd_id,
                            "status": resp.status_code,
                            "body": resp_body,
                        }
                    )
                )
            except Exception as exc:
                enqueue(
                    json.dumps(
                        {
                            "type": "cmd_res",
                            "id": cmd_id,
                            "status": 500,
                            "body": {"detail": str(exc)},
                        }
                    )
                )

        async def receiver() -> None:
            async for raw in ws:
                if not isinstance(raw, str):
                    continue
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if msg.get("type") == "cmd":
                    asyncio.create_task(handle_cmd(msg))

        async def heartbeat() -> None:
            while True:
                await asyncio.sleep(15.0)
                enqueue('{"type":"ping"}')

        sender_task = asyncio.create_task(sender())
        receiver_task = asyncio.create_task(receiver())
        heartbeat_task = asyncio.create_task(heartbeat())
        try:
            done, pending = await asyncio.wait(
                [sender_task, receiver_task, heartbeat_task],
                return_when=asyncio.FIRST_COMPLETED,
            )
            for t in pending:
                t.cancel()
            for t in done:
                exc = t.exception()
                if exc is not None:
                    raise exc
        finally:
            for t in (sender_task, receiver_task, heartbeat_task):
                if not t.done():
                    t.cancel()
            self.hw.unsubscribe(on_status)
            self.adsb.unsubscribe(on_adsb)
            self.ais.unsubscribe(on_ais)
            self.radio.unsubscribe_waterfall(on_wf)
            self.gps.unsubscribe(on_gps)
            self.radio.unsubscribe(on_bin, on_meta)
