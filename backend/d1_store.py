"""Cloudflare D1 REST client & non-blocking background syncer for HK SDR Hub.

Zero extra dependencies beyond httpx (already installed in both .venv and Dockerfile.relay).
Credentials are read strictly from environment variables and never exposed in status snapshots.
"""

from __future__ import annotations

import os
import queue
import threading
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple

import httpx

CF_API_BASE = "https://api.cloudflare.com/client/v4"

D1_SCHEMA_STATEMENTS: List[str] = [
    """
    CREATE TABLE IF NOT EXISTS targets (
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        sublabel TEXT NOT NULL DEFAULT '',
        first_seen REAL NOT NULL,
        last_seen REAL NOT NULL,
        point_count INTEGER NOT NULL DEFAULT 0,
        last_lat REAL,
        last_lon REAL,
        last_speed_kt REAL,
        last_alt_ft REAL,
        last_heading REAL,
        last_status TEXT,
        PRIMARY KEY (kind, target_id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS track_points (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        ts REAL NOT NULL,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        alt_ft REAL,
        speed_kt REAL,
        heading_deg REAL,
        vrate_fpm REAL,
        status_text TEXT,
        squawk TEXT
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_track_points_lookup ON track_points(kind, target_id, ts)",
    """
    CREATE TABLE IF NOT EXISTS watch_rules (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        alert_on_move INTEGER NOT NULL DEFAULT 0,
        alert_on_stop INTEGER NOT NULL DEFAULT 0,
        alert_on_appear INTEGER NOT NULL DEFAULT 0,
        move_speed_kt REAL NOT NULL DEFAULT 0.5,
        min_alt_ft REAL,
        max_alt_ft REAL,
        min_speed_kt REAL,
        max_speed_kt REAL,
        max_dist_nm REAL,
        webhook_url TEXT NOT NULL DEFAULT '',
        created_at REAL NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS alert_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_name TEXT NOT NULL,
        event_type TEXT NOT NULL,
        message TEXT NOT NULL,
        ts REAL NOT NULL,
        lat REAL,
        lon REAL,
        acknowledged INTEGER NOT NULL DEFAULT 0
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_alert_events_ts ON alert_events(ts DESC)",
    """
    CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_key TEXT UNIQUE NOT NULL,
        ts REAL NOT NULL,
        sender TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        frequency_hz INTEGER NOT NULL,
        rssi_db REAL,
        snr_db REAL,
        cfo_hz REAL,
        packet_count INTEGER NOT NULL DEFAULT 1,
        fec_recovered INTEGER NOT NULL DEFAULT 0,
        replay_warning INTEGER NOT NULL DEFAULT 0,
        run_id TEXT,
        counter INTEGER,
        raw_hex TEXT NOT NULL DEFAULT '',
        byte_len INTEGER NOT NULL DEFAULT 0,
        host_name TEXT NOT NULL DEFAULT ''
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_chat_messages_ts ON chat_messages(ts DESC)",
    """
    CREATE TABLE IF NOT EXISTS chat_packets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pkt_key TEXT UNIQUE NOT NULL,
        ts REAL NOT NULL,
        frequency_hz INTEGER NOT NULL,
        length INTEGER NOT NULL,
        crc_ok INTEGER NOT NULL DEFAULT 1,
        fec_recovered INTEGER NOT NULL DEFAULT 0,
        rssi_db REAL,
        snr_db REAL,
        cfo_hz REAL,
        hex TEXT NOT NULL,
        ascii TEXT NOT NULL DEFAULT '',
        host_name TEXT NOT NULL DEFAULT ''
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_chat_packets_ts ON chat_packets(ts DESC)",
]


@dataclass(frozen=True)
class D1Config:
    api_token: str
    account_id: str
    database_id: str
    database_name: str = "hk-sdr-hub"

    @classmethod
    def from_env(cls) -> Optional["D1Config"]:
        token = (
            os.environ.get("CLOUDFLARE_API_TOKEN")
            or os.environ.get("CLOUDFLARE_MOST_USED")
            or ""
        ).strip()
        account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
        database_id = os.environ.get("CLOUDFLARE_D1_DATABASE_ID", "").strip()
        database_name = os.environ.get("CLOUDFLARE_D1_DATABASE_NAME", "hk-sdr-hub").strip() or "hk-sdr-hub"
        if not (token and account_id and database_id):
            return None
        return cls(
            api_token=token,
            account_id=account_id,
            database_id=database_id,
            database_name=database_name,
        )


def _normalize_param(val: Any) -> Any:
    if val is None or isinstance(val, (str, int, float)):
        return val
    if isinstance(val, bool):
        return 1 if val else 0
    return str(val)


class D1Client:
    """Synchronous Cloudflare D1 REST API v4 client using httpx."""

    def __init__(
        self,
        config: D1Config,
        timeout: float = 20.0,
        transport: Optional[httpx.BaseTransport] = None,
    ) -> None:
        self.config = config
        self._client = httpx.Client(
            base_url=CF_API_BASE,
            headers={
                "Authorization": f"Bearer {config.api_token}",
                "Content-Type": "application/json",
            },
            timeout=timeout,
            transport=transport,
        )

    def close(self) -> None:
        self._client.close()

    @property
    def _query_path(self) -> str:
        return f"/accounts/{self.config.account_id}/d1/database/{self.config.database_id}/query"

    def query(self, sql: str, params: Optional[Sequence[Any]] = None) -> List[Dict[str, Any]]:
        payload: Dict[str, Any] = {"sql": sql.strip()}
        if params:
            payload["params"] = [_normalize_param(p) for p in params]

        last_err: Optional[Exception] = None
        for attempt in range(3):
            try:
                resp = self._client.post(self._query_path, json=payload)
                if resp.status_code in (429, 500, 502, 503, 504) and attempt < 2:
                    time.sleep(0.4 * (attempt + 1))
                    continue
                data = resp.json()
                if resp.status_code >= 400 or not data.get("success", False):
                    errs = data.get("errors") or []
                    msg = "; ".join(str(e.get("message") or e) for e in errs) or f"HTTP {resp.status_code}"
                    raise RuntimeError(f"Cloudflare D1 error: {msg}")
                result = data.get("result") or []
                if result and isinstance(result, list) and isinstance(result[0], dict):
                    return list(result[0].get("results") or [])
                return []
            except Exception as exc:
                last_err = exc
                if attempt < 2 and isinstance(exc, (httpx.TimeoutException, httpx.TransportError)):
                    time.sleep(0.4 * (attempt + 1))
                    continue
                raise
        if last_err is not None:
            raise last_err
        return []

    def ensure_schema(self) -> None:
        for stmt in D1_SCHEMA_STATEMENTS:
            self.query(stmt)

    @staticmethod
    def resolve_account_id(api_token: str, transport: Optional[httpx.BaseTransport] = None) -> str:
        with httpx.Client(
            base_url=CF_API_BASE,
            headers={"Authorization": f"Bearer {api_token}"},
            timeout=15.0,
            transport=transport,
        ) as client:
            resp = client.get("/accounts")
            data = resp.json()
            if resp.status_code >= 400 or not data.get("success"):
                errs = data.get("errors") or []
                msg = "; ".join(str(e.get("message") or e) for e in errs) or f"HTTP {resp.status_code}"
                raise RuntimeError(f"Failed to list Cloudflare accounts: {msg}")
            accounts = data.get("result") or []
            if accounts and accounts[0].get("id"):
                return str(accounts[0]["id"])
            # Scoped tokens without Account Settings:Read may return [] on /accounts
            # but still expose account.id on /zones.
            z_resp = client.get("/zones")
            z_data = z_resp.json()
            if z_resp.status_code < 400 and z_data.get("success"):
                for z in z_data.get("result") or []:
                    acc = z.get("account") or {}
                    if acc.get("id"):
                        return str(acc["id"])
            raise RuntimeError("No Cloudflare accounts accessible with this API token.")

    @staticmethod
    def ensure_database(
        api_token: str,
        account_id: str,
        name: str = "hk-sdr-hub",
        transport: Optional[httpx.BaseTransport] = None,
    ) -> Tuple[str, bool]:
        """Return (database_id, created) for the named Cloudflare D1 database."""
        with httpx.Client(
            base_url=CF_API_BASE,
            headers={
                "Authorization": f"Bearer {api_token}",
                "Content-Type": "application/json",
            },
            timeout=20.0,
            transport=transport,
        ) as client:
            list_resp = client.get(f"/accounts/{account_id}/d1/database", params={"name": name})
            list_data = list_resp.json()
            if list_resp.status_code < 400 and list_data.get("success"):
                for db in list_data.get("result") or []:
                    if str(db.get("name") or "") == name and db.get("uuid"):
                        return str(db["uuid"]), False

            create_resp = client.post(
                f"/accounts/{account_id}/d1/database",
                json={"name": name},
            )
            create_data = create_resp.json()
            if create_resp.status_code >= 400 or not create_data.get("success"):
                errs = create_data.get("errors") or []
                msg = "; ".join(str(e.get("message") or e) for e in errs) or f"HTTP {create_resp.status_code}"
                raise RuntimeError(f"Failed to create Cloudflare D1 database '{name}': {msg}")
            uuid_val = str((create_data.get("result") or {}).get("uuid") or "")
            if not uuid_val:
                raise RuntimeError("Cloudflare D1 database created but response lacked uuid.")
            return uuid_val, True


class D1BackgroundSyncer:
    """Non-blocking background writer mirroring SQL statements to Cloudflare D1."""

    def __init__(
        self,
        client: D1Client,
        flush_interval_s: float = 1.5,
        max_queue_size: int = 5000,
    ) -> None:
        self.client = client
        self.flush_interval_s = float(flush_interval_s)
        self._queue: queue.Queue[Tuple[str, List[Any], bool]] = queue.Queue(maxsize=max_queue_size)
        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._lock = threading.Lock()
        self._synced_statements: int = 0
        self._dropped_statements: int = 0
        self._in_flight: int = 0
        self._last_sync_ts: Optional[float] = None
        self._last_error: Optional[str] = None
        self._thread = threading.Thread(target=self._run_loop, name="d1-sync", daemon=True)
        self._thread.start()

    def enqueue(self, sql: str, params: Optional[Sequence[Any]] = None, urgent: bool = False) -> None:
        item = (sql.strip(), [_normalize_param(p) for p in (params or [])], bool(urgent))
        try:
            self._queue.put_nowait(item)
        except queue.Full:
            try:
                self._queue.get_nowait()
                with self._lock:
                    self._dropped_statements += 1
            except queue.Empty:
                pass
            try:
                self._queue.put_nowait(item)
            except queue.Full:
                pass
        if urgent or self._queue.qsize() >= 20:
            self._wake_event.set()

    def flush_now(self, timeout: float = 10.0) -> None:
        self._wake_event.set()
        deadline = time.time() + timeout
        while time.time() < deadline:
            with self._lock:
                in_flight = self._in_flight
            if self._queue.empty() and in_flight == 0:
                return
            time.sleep(0.02)

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            self._wake_event.wait(timeout=self.flush_interval_s)
            self._wake_event.clear()
            self._drain_batch()

        # Final drain on shutdown
        self._drain_batch()

    def _drain_batch(self) -> None:
        batch: List[Tuple[str, List[Any]]] = []
        while len(batch) < 50:
            try:
                sql, params, _ = self._queue.get_nowait()
                batch.append((sql, params))
            except queue.Empty:
                break
        if not batch:
            return

        with self._lock:
            self._in_flight += len(batch)
        try:
            for sql, params in batch:
                try:
                    self.client.query(sql, params)
                    with self._lock:
                        self._synced_statements += 1
                        self._last_sync_ts = time.time()
                        self._last_error = None
                except Exception as exc:
                    with self._lock:
                        self._last_error = str(exc)
                finally:
                    with self._lock:
                        self._in_flight = max(0, self._in_flight - 1)
        except Exception:
            with self._lock:
                self._in_flight = 0

    def stop(self) -> None:
        self._stop_event.set()
        self._wake_event.set()
        if self._thread.is_alive():
            self._thread.join(timeout=3.0)
        self.client.close()

    def status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "d1_enabled": True,
                "database_name": self.client.config.database_name,
                "database_id": self.client.config.database_id,
                "pending_count": self._queue.qsize(),
                "synced_statements": self._synced_statements,
                "dropped_statements": self._dropped_statements,
                "last_sync_ts": self._last_sync_ts,
                "last_error": self._last_error,
            }
