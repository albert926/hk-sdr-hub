"""Persistent SQLite + Cloudflare D1 store for route history, watchlists, alerts, and Flipper chat."""

from __future__ import annotations

import asyncio
import html
import math
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import quote

import httpx

from backend.config import TRACKS_DB_PATH
from backend.d1_store import D1BackgroundSyncer, D1Client, D1Config, D1_SCHEMA_STATEMENTS
from backend.enrichment import enrich_aircraft, enrich_vessel

HKT_TZ = timezone(timedelta(hours=8))
LIVE_HUB_URL = "https://sdr.alberttalkstech.com"

DEFAULT_MOVE_SPEED_KT: Dict[str, float] = {
    "ais": 0.5,
    "adsb": 20.0,
}

DEFAULT_WEBHOOK_URL: Dict[str, str] = {
    "ais": "https://chat.youreallyneedalife.fyi/hookshot/webhook/e0688be8-4ff0-4b2d-b03b-939ae8da80b8",
    "adsb": "https://chat.youreallyneedalife.fyi/hookshot/webhook/18c82b89-6670-4261-ae52-8b7841bf3634",
}

_STOPPED_STATUS_WORDS = ("moored", "anchored", "at anchor", "aground", "not under command")
_MOVING_STATUS_WORDS = ("under way", "underway", "sailing", "fishing", "engaged in")


def _to_float(val: Any) -> Optional[float]:
    if val is None or val == "":
        return None
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def _to_int(val: Any) -> Optional[int]:
    f = _to_float(val)
    return int(round(f)) if f is not None else None


def _normalize_kind(kind: str) -> str:
    k = str(kind or "").strip().lower()
    if k not in ("adsb", "ais"):
        raise ValueError(f"Unsupported tracker kind: {kind}")
    return k


def _classify_ais_motion(speed_kt: Optional[float], status_text: Optional[str], threshold_kt: float) -> Optional[bool]:
    """Return True if moving, False if stopped/moored, or None if unknown."""
    if speed_kt is not None:
        return speed_kt >= threshold_kt
    if status_text:
        st = status_text.lower()
        if any(w in st for w in _STOPPED_STATUS_WORDS):
            return False
        if any(w in st for w in _MOVING_STATUS_WORDS):
            return True
    return None


class TrackerService:
    """Thread-safe SQLite + Cloudflare D1 store for tracks, watch rules, alerts, and Flipper chat."""

    def __init__(
        self,
        db_path: Optional[Path] = None,
        d1_syncer: Optional[D1BackgroundSyncer] = None,
        enable_d1: Optional[bool] = None,
    ) -> None:
        self.db_path = Path(db_path or TRACKS_DB_PATH)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA synchronous=NORMAL;")
        self._init_schema()

        # Optional Cloudflare D1 mirror (auto-enabled on default production DB when env vars are set)
        self._d1: Optional[D1BackgroundSyncer] = d1_syncer
        self._d1_hydrate_error: Optional[str] = None
        if self._d1 is None:
            should_try_d1 = (enable_d1 is True) or (enable_d1 is None and db_path is None)
            if should_try_d1:
                cfg = D1Config.from_env()
                if cfg is not None:
                    self._d1 = D1BackgroundSyncer(D1Client(cfg))

        # In-memory state for fast throttling, dedup & edge-triggered rule evaluation
        self._last_point: Dict[Tuple[str, str], Dict[str, Any]] = {}
        self._prev_state: Dict[Tuple[str, str], Dict[str, Any]] = {}
        self._rule_cooldown: Dict[Tuple[str, str, str], float] = {}
        self._last_prune_ts: float = 0.0
        self._seen_chat_msgs: Dict[str, str] = {}
        self._seen_chat_pkts: Set[str] = set()

        if self._d1 is not None:
            self._hydrate_from_d1()
        self._seed_chat_dedup_cache()

    def _init_schema(self) -> None:
        with self._lock:
            for stmt in D1_SCHEMA_STATEMENTS:
                self._conn.execute(stmt)
            self._conn.commit()

    def _d1_enqueue(self, sql: str, params: Tuple[Any, ...] = (), urgent: bool = False) -> None:
        if self._d1 is not None:
            self._d1.enqueue(sql, params, urgent=urgent)

    def _seed_chat_dedup_cache(self) -> None:
        with self._lock:
            for r in self._conn.execute("SELECT msg_key, status FROM chat_messages").fetchall():
                self._seen_chat_msgs[str(r["msg_key"])] = str(r["status"])
            for r in self._conn.execute("SELECT pkt_key FROM chat_packets").fetchall():
                self._seen_chat_pkts.add(str(r["pkt_key"]))

    def _hydrate_from_d1(self) -> None:
        if self._d1 is None:
            return
        try:
            client = self._d1.client
            client.ensure_schema()

            rules = client.query("SELECT * FROM watch_rules")
            targets = client.query("SELECT * FROM targets")
            alerts = client.query("SELECT * FROM alert_events ORDER BY ts DESC, id DESC LIMIT 500")
            cutoff_pts = time.time() - 48 * 3600.0
            track_pts = client.query(
                "SELECT * FROM track_points WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT 10000",
                [cutoff_pts],
            )
            chat_msgs = client.query("SELECT * FROM chat_messages ORDER BY ts DESC, id DESC LIMIT 200")
            chat_pkts = client.query("SELECT * FROM chat_packets ORDER BY ts DESC, id DESC LIMIT 200")

            with self._lock:
                for r in rules:
                    self._conn.execute(
                        """
                        INSERT OR REPLACE INTO watch_rules
                            (id, kind, target_id, label, enabled, alert_on_move, alert_on_stop,
                             alert_on_appear, move_speed_kt, min_alt_ft, max_alt_ft,
                             min_speed_kt, max_speed_kt, max_dist_nm, webhook_url, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            r.get("id"), r.get("kind"), r.get("target_id"), r.get("label", ""),
                            r.get("enabled", 1), r.get("alert_on_move", 0), r.get("alert_on_stop", 0),
                            r.get("alert_on_appear", 0), r.get("move_speed_kt", 0.5),
                            r.get("min_alt_ft"), r.get("max_alt_ft"),
                            r.get("min_speed_kt"), r.get("max_speed_kt"),
                            r.get("max_dist_nm"), r.get("webhook_url", ""), r.get("created_at", 0.0),
                        ),
                    )
                for t in targets:
                    self._conn.execute(
                        """
                        INSERT OR REPLACE INTO targets
                            (kind, target_id, name, sublabel, first_seen, last_seen, point_count,
                             last_lat, last_lon, last_speed_kt, last_alt_ft, last_heading, last_status)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            t.get("kind"), t.get("target_id"), t.get("name", ""), t.get("sublabel", ""),
                            t.get("first_seen", 0.0), t.get("last_seen", 0.0), t.get("point_count", 0),
                            t.get("last_lat"), t.get("last_lon"), t.get("last_speed_kt"),
                            t.get("last_alt_ft"), t.get("last_heading"), t.get("last_status"),
                        ),
                    )
                for a in alerts:
                    self._conn.execute(
                        """
                        INSERT OR REPLACE INTO alert_events
                            (id, rule_id, kind, target_id, target_name, event_type, message, ts, lat, lon, acknowledged)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            a.get("id"), a.get("rule_id"), a.get("kind"), a.get("target_id"),
                            a.get("target_name"), a.get("event_type"), a.get("message"),
                            a.get("ts"), a.get("lat"), a.get("lon"), a.get("acknowledged", 0),
                        ),
                    )
                for p in track_pts:
                    self._conn.execute(
                        """
                        INSERT OR REPLACE INTO track_points
                            (id, kind, target_id, ts, lat, lon, alt_ft, speed_kt, heading_deg, vrate_fpm, status_text, squawk)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            p.get("id"), p.get("kind"), p.get("target_id"), p.get("ts"),
                            p.get("lat"), p.get("lon"), p.get("alt_ft"), p.get("speed_kt"),
                            p.get("heading_deg"), p.get("vrate_fpm"), p.get("status_text"), p.get("squawk"),
                        ),
                    )
                for m in chat_msgs:
                    self._conn.execute(
                        """
                        INSERT OR REPLACE INTO chat_messages
                            (msg_key, ts, sender, text, status, frequency_hz, rssi_db, snr_db, cfo_hz,
                             packet_count, fec_recovered, replay_warning, run_id, counter, raw_hex, byte_len, host_name)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            m.get("msg_key"), m.get("ts"), m.get("sender", ""), m.get("text", ""),
                            m.get("status", "plaintext"), m.get("frequency_hz", 433920000),
                            m.get("rssi_db"), m.get("snr_db"), m.get("cfo_hz"),
                            m.get("packet_count", 1), m.get("fec_recovered", 0),
                            m.get("replay_warning", 0), m.get("run_id"), m.get("counter"),
                            m.get("raw_hex", ""), m.get("byte_len", 0), m.get("host_name", ""),
                        ),
                    )
                for pk in chat_pkts:
                    self._conn.execute(
                        """
                        INSERT OR REPLACE INTO chat_packets
                            (pkt_key, ts, frequency_hz, length, crc_ok, fec_recovered,
                             rssi_db, snr_db, cfo_hz, hex, ascii, host_name)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            pk.get("pkt_key"), pk.get("ts"), pk.get("frequency_hz", 433920000),
                            pk.get("length", 0), pk.get("crc_ok", 1), pk.get("fec_recovered", 0),
                            pk.get("rssi_db"), pk.get("snr_db"), pk.get("cfo_hz"),
                            pk.get("hex", ""), pk.get("ascii", ""), pk.get("host_name", ""),
                        ),
                    )
                self._conn.commit()
            self._d1_hydrate_error = None
        except Exception as exc:
            self._d1_hydrate_error = str(exc)

    def close(self) -> None:
        if self._d1 is not None:
            self._d1.stop()
        with self._lock:
            self._conn.close()

    def _watched_target_ids(self, kind: str) -> Set[str]:
        rows = self._conn.execute(
            "SELECT target_id FROM watch_rules WHERE kind = ? AND enabled = 1",
            (kind,),
        ).fetchall()
        return {str(r["target_id"]).strip().upper() for r in rows if r["target_id"]}

    def _rule_matches_target(self, rule_target: str, target_id: str, name: str) -> bool:
        rt = rule_target.strip().upper()
        if not rt or rt == "*":
            return True
        if rt == target_id.strip().upper():
            return True
        if name and rt == name.strip().upper():
            return True
        return False

    def _should_record_point(
        self,
        key: Tuple[str, str],
        now: float,
        lat: float,
        lon: float,
        alt_ft: Optional[float],
        speed_kt: Optional[float],
        status_text: Optional[str],
        is_watched: bool,
    ) -> bool:
        prev = self._last_point.get(key)
        if prev is None:
            return True
        dt = now - float(prev["ts"])
        min_dt = 2.0 if is_watched else 5.0
        if dt < min_dt:
            return False
        if dt >= 30.0:
            return True
        moved = abs(lat - prev["lat"]) > 0.00001 or abs(lon - prev["lon"]) > 0.00001
        if moved:
            return True
        if speed_kt is not None and (prev["speed_kt"] is None or abs(speed_kt - prev["speed_kt"]) >= 0.3):
            return True
        if alt_ft is not None and (prev["alt_ft"] is None or abs(alt_ft - prev["alt_ft"]) >= 50.0):
            return True
        if status_text and status_text != prev.get("status_text"):
            return True
        return False

    def _can_fire(self, rule_id: str, target_id: str, event_type: str, now: float, cooldown_s: float = 60.0) -> bool:
        ck = (rule_id, target_id, event_type)
        last = self._rule_cooldown.get(ck, 0.0)
        if now - last < cooldown_s:
            return False
        self._rule_cooldown[ck] = now
        return True

    def _maybe_prune_locked(self, now: float) -> None:
        if now - self._last_prune_ts < 3600.0:
            return
        self._last_prune_ts = now
        # Keep watched targets 30 days, general traffic 7 days
        watched_pairs = self._conn.execute(
            "SELECT DISTINCT kind, UPPER(target_id) AS tid FROM watch_rules WHERE enabled = 1 AND target_id != '*'"
        ).fetchall()
        watched_set = {(r["kind"], r["tid"]) for r in watched_pairs}

        cutoff_general = now - 7 * 86400.0
        cutoff_watched = now - 30 * 86400.0
        if watched_set:
            # Prune old general points excluding watched targets, and prune >30d for all
            self._conn.execute("DELETE FROM track_points WHERE ts < ?", (cutoff_watched,))
            self._d1_enqueue("DELETE FROM track_points WHERE ts < ?", (cutoff_watched,), urgent=False)
            targets = self._conn.execute("SELECT DISTINCT kind, target_id FROM track_points WHERE ts < ?", (cutoff_general,)).fetchall()
            for t in targets:
                if (t["kind"], str(t["target_id"]).upper()) not in watched_set:
                    self._conn.execute(
                        "DELETE FROM track_points WHERE kind = ? AND target_id = ? AND ts < ?",
                        (t["kind"], t["target_id"], cutoff_general),
                    )
                    self._d1_enqueue(
                        "DELETE FROM track_points WHERE kind = ? AND target_id = ? AND ts < ?",
                        (t["kind"], t["target_id"], cutoff_general),
                        urgent=False,
                    )
        else:
            self._conn.execute("DELETE FROM track_points WHERE ts < ?", (cutoff_general,))
            self._d1_enqueue("DELETE FROM track_points WHERE ts < ?", (cutoff_general,), urgent=False)

        self._conn.execute("DELETE FROM alert_events WHERE ts < ?", (cutoff_watched,))
        self._d1_enqueue("DELETE FROM alert_events WHERE ts < ?", (cutoff_watched,), urgent=False)

    def ingest_adsb(self, snapshot: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Persist ADS-B aircraft positions and evaluate ADS-B watch rules."""
        aircraft = snapshot.get("aircraft") or []
        if not aircraft:
            return []
        now = float(snapshot.get("now") or time.time())
        if now < 1_000_000_000:
            now = time.time()

        items: List[Dict[str, Any]] = []
        for ac in aircraft:
            hex_id = str(ac.get("hex") or "").strip().upper()
            if not hex_id:
                continue
            lat = _to_float(ac.get("lat"))
            lon = _to_float(ac.get("lon"))
            callsign = str(ac.get("callsign") or "").strip()
            alt_ft = _to_float(ac.get("alt_ft"))
            speed_kt = _to_float(ac.get("gs_kt"))
            heading = _to_float(ac.get("track_deg"))
            vrate = _to_float(ac.get("vrate_fpm"))
            squawk = str(ac.get("squawk") or "").strip() or None
            dist_nm = _to_float(ac.get("dist_nm"))
            seen_s = _to_float(ac.get("seen_s")) or 0.0
            ts = max(0.0, now - seen_s) if seen_s < 120.0 else now
            items.append(
                {
                    "target_id": hex_id,
                    "name": callsign or hex_id,
                    "callsign": callsign or None,
                    "sublabel": squawk or (ac.get("category") or ""),
                    "ts": ts,
                    "lat": lat,
                    "lon": lon,
                    "alt_ft": alt_ft,
                    "speed_kt": speed_kt,
                    "heading_deg": heading,
                    "vrate_fpm": vrate,
                    "status_text": None,
                    "squawk": squawk,
                    "dist_nm": dist_nm,
                }
            )
        return self._ingest_items("adsb", items, now)

    def ingest_ais(self, snapshot: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Persist AIS vessel positions and evaluate Marine AIS watch rules."""
        vessels = snapshot.get("vessels") or []
        if not vessels:
            return []
        now = float(snapshot.get("now") or time.time())
        if now < 1_000_000_000:
            now = time.time()

        items: List[Dict[str, Any]] = []
        for v in vessels:
            mmsi = str(v.get("mmsi") or "").strip()
            if not mmsi:
                continue
            lat = _to_float(v.get("lat"))
            lon = _to_float(v.get("lon"))
            name = str(v.get("shipname") or "").strip() or f"MMSI {mmsi}"
            shiptype = str(v.get("shiptype_text") or "").strip()
            dest = str(v.get("destination") or "").strip()
            sublabel = f"{shiptype}{f' · {dest}' if dest else ''}".strip(" ·")
            speed_kt = _to_float(v.get("sog_kt"))
            heading = _to_float(v.get("heading_deg"))
            if heading is None:
                heading = _to_float(v.get("cog_deg"))
            status_text = str(v.get("status_text") or "").strip() or None
            dist_nm = _to_float(v.get("dist_nm"))
            age_s = _to_float(v.get("age_s")) or 0.0
            ts = max(0.0, now - age_s) if age_s < 300.0 else now
            items.append(
                {
                    "target_id": mmsi,
                    "name": name,
                    "sublabel": sublabel,
                    "shiptype_text": shiptype or None,
                    "destination": dest or None,
                    "imo": _to_int(v.get("imo")),
                    "length_m": _to_float(v.get("length_m")),
                    "beam_m": _to_float(v.get("beam_m")),
                    "ts": ts,
                    "lat": lat,
                    "lon": lon,
                    "alt_ft": None,
                    "speed_kt": speed_kt,
                    "heading_deg": heading,
                    "vrate_fpm": None,
                    "status_text": status_text,
                    "squawk": None,
                    "dist_nm": dist_nm,
                }
            )
        return self._ingest_items("ais", items, now)

    def _ingest_items(self, kind: str, items: List[Dict[str, Any]], now: float) -> List[Dict[str, Any]]:
        events_out: List[Dict[str, Any]] = []
        with self._lock:
            rules = [
                dict(r)
                for r in self._conn.execute(
                    "SELECT * FROM watch_rules WHERE kind = ? AND enabled = 1",
                    (kind,),
                ).fetchall()
            ]
            watched_ids = {str(r["target_id"]).strip().upper() for r in rules if r["target_id"]}
            has_wildcard = "*" in watched_ids

            for item in items:
                tid = item["target_id"]
                name = item["name"]
                lat = item["lat"]
                lon = item["lon"]
                ts = float(item["ts"])
                key = (kind, tid)
                is_watched = has_wildcard or (tid.upper() in watched_ids) or (name.upper() in watched_ids)

                # Record position point when valid coordinates are present
                if lat is not None and lon is not None and (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
                    if self._should_record_point(
                        key,
                        ts,
                        lat,
                        lon,
                        item["alt_ft"],
                        item["speed_kt"],
                        item["status_text"],
                        is_watched,
                    ):
                        pt_sql = """
                            INSERT INTO track_points
                                (kind, target_id, ts, lat, lon, alt_ft, speed_kt, heading_deg, vrate_fpm, status_text, squawk)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """
                        pt_params = (
                            kind,
                            tid,
                            ts,
                            lat,
                            lon,
                            item["alt_ft"],
                            item["speed_kt"],
                            item["heading_deg"],
                            item["vrate_fpm"],
                            item["status_text"],
                            item["squawk"],
                        )
                        self._conn.execute(pt_sql, pt_params)
                        self._d1_enqueue(pt_sql, pt_params, urgent=False)

                        tgt_sql = """
                            INSERT INTO targets
                                (kind, target_id, name, sublabel, first_seen, last_seen, point_count,
                                 last_lat, last_lon, last_speed_kt, last_alt_ft, last_heading, last_status)
                            VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
                            ON CONFLICT(kind, target_id) DO UPDATE SET
                                name = CASE WHEN excluded.name != '' THEN excluded.name ELSE targets.name END,
                                sublabel = CASE WHEN excluded.sublabel != '' THEN excluded.sublabel ELSE targets.sublabel END,
                                last_seen = MAX(targets.last_seen, excluded.last_seen),
                                point_count = targets.point_count + 1,
                                last_lat = excluded.last_lat,
                                last_lon = excluded.last_lon,
                                last_speed_kt = COALESCE(excluded.last_speed_kt, targets.last_speed_kt),
                                last_alt_ft = COALESCE(excluded.last_alt_ft, targets.last_alt_ft),
                                last_heading = COALESCE(excluded.last_heading, targets.last_heading),
                                last_status = COALESCE(excluded.last_status, targets.last_status)
                            """
                        tgt_params = (
                            kind,
                            tid,
                            name,
                            item["sublabel"],
                            ts,
                            ts,
                            lat,
                            lon,
                            item["speed_kt"],
                            item["alt_ft"],
                            item["heading_deg"],
                            item["status_text"],
                        )
                        self._conn.execute(tgt_sql, tgt_params)
                        self._d1_enqueue(tgt_sql, tgt_params, urgent=False)
                        self._last_point[key] = {
                            "ts": ts,
                            "lat": lat,
                            "lon": lon,
                            "alt_ft": item["alt_ft"],
                            "speed_kt": item["speed_kt"],
                            "status_text": item["status_text"],
                        }

                # Evaluate matching rules
                prev = self._prev_state.get(key)
                matching_rules = [r for r in rules if self._rule_matches_target(r["target_id"], tid, name)]
                for rule in matching_rules:
                    rule_id = rule["id"]
                    move_thresh = _to_float(rule.get("move_speed_kt")) or DEFAULT_MOVE_SPEED_KT[kind]

                    # 1. Appear / reappear after >10 min gap
                    if rule["alert_on_appear"]:
                        if prev is None or (now - float(prev.get("seen_ts", 0.0))) > 600.0:
                            if self._can_fire(rule_id, tid, "appeared", now):
                                kind_label = "ADS-B" if kind == "adsb" else "AIS"
                                display_ref = (
                                    f"{name} ({tid})"
                                    if name.upper() != tid.upper() and tid.upper() not in name.upper()
                                    else name
                                )
                                events_out.append(
                                    self._insert_alert_locked(
                                        rule,
                                        tid,
                                        name,
                                        "appeared",
                                        f"{display_ref} detected on {kind_label}",
                                        now,
                                        lat,
                                        lon,
                                        item=item,
                                    )
                                )

                    # 2. Movement transitions (starts moving / stops moving)
                    cur_moving: Optional[bool]
                    prev_moving: Optional[bool]
                    if kind == "ais":
                        cur_moving = _classify_ais_motion(item["speed_kt"], item["status_text"], move_thresh)
                        prev_moving = (
                            _classify_ais_motion(prev.get("speed_kt"), prev.get("status_text"), move_thresh)
                            if prev
                            else None
                        )
                    else:
                        cur_moving = (item["speed_kt"] >= move_thresh) if item["speed_kt"] is not None else None
                        prev_moving = (
                            (prev.get("speed_kt") >= move_thresh)
                            if (prev and prev.get("speed_kt") is not None)
                            else None
                        )

                    if rule["alert_on_move"] and prev_moving is False and cur_moving is True:
                        if self._can_fire(rule_id, tid, "started_moving", now):
                            spd_txt = f" at {item['speed_kt']:.1f} kt" if item["speed_kt"] is not None else ""
                            events_out.append(
                                self._insert_alert_locked(
                                    rule,
                                    tid,
                                    name,
                                    "started_moving",
                                    f"{name} started moving{spd_txt}",
                                    now,
                                    lat,
                                    lon,
                                    item=item,
                                )
                            )

                    if rule["alert_on_stop"] and prev_moving is True and cur_moving is False:
                        if self._can_fire(rule_id, tid, "stopped_moving", now):
                            spd_txt = f" ({item['speed_kt']:.1f} kt)" if item["speed_kt"] is not None else ""
                            events_out.append(
                                self._insert_alert_locked(
                                    rule,
                                    tid,
                                    name,
                                    "stopped_moving",
                                    f"{name} stopped moving{spd_txt}",
                                    now,
                                    lat,
                                    lon,
                                    item=item,
                                )
                            )

                    # 3. Altitude thresholds (ADS-B)
                    alt_ft = item["alt_ft"]
                    min_alt = _to_float(rule.get("min_alt_ft"))
                    max_alt = _to_float(rule.get("max_alt_ft"))
                    if alt_ft is not None:
                        if min_alt is not None and alt_ft <= min_alt:
                            prev_alt = prev.get("alt_ft") if prev else None
                            if prev_alt is None or prev_alt > min_alt:
                                if self._can_fire(rule_id, tid, "alt_below", now):
                                    events_out.append(
                                        self._insert_alert_locked(
                                            rule,
                                            tid,
                                            name,
                                            "alt_below",
                                            f"{name} descended to {int(round(alt_ft)):,} ft (<= {int(round(min_alt)):,} ft)",
                                            now,
                                            lat,
                                            lon,
                                            item=item,
                                        )
                                    )
                        if max_alt is not None and alt_ft >= max_alt:
                            prev_alt = prev.get("alt_ft") if prev else None
                            if prev_alt is None or prev_alt < max_alt:
                                if self._can_fire(rule_id, tid, "alt_above", now):
                                    events_out.append(
                                        self._insert_alert_locked(
                                            rule,
                                            tid,
                                            name,
                                            "alt_above",
                                            f"{name} climbed to {int(round(alt_ft)):,} ft (>= {int(round(max_alt)):,} ft)",
                                            now,
                                            lat,
                                            lon,
                                            item=item,
                                        )
                                    )

                    # 4. Speed thresholds
                    spd = item["speed_kt"]
                    min_spd = _to_float(rule.get("min_speed_kt"))
                    max_spd = _to_float(rule.get("max_speed_kt"))
                    if spd is not None:
                        if min_spd is not None and spd <= min_spd:
                            prev_spd = prev.get("speed_kt") if prev else None
                            if prev_spd is None or prev_spd > min_spd:
                                if self._can_fire(rule_id, tid, "speed_below", now):
                                    events_out.append(
                                        self._insert_alert_locked(
                                            rule,
                                            tid,
                                            name,
                                            "speed_below",
                                            f"{name} slowed to {spd:.1f} kt (<= {min_spd:.1f} kt)",
                                            now,
                                            lat,
                                            lon,
                                            item=item,
                                        )
                                    )
                        if max_spd is not None and spd >= max_spd:
                            prev_spd = prev.get("speed_kt") if prev else None
                            if prev_spd is None or prev_spd < max_spd:
                                if self._can_fire(rule_id, tid, "speed_above", now):
                                    events_out.append(
                                        self._insert_alert_locked(
                                            rule,
                                            tid,
                                            name,
                                            "speed_above",
                                            f"{name} reached {spd:.1f} kt (>= {max_spd:.1f} kt)",
                                            now,
                                            lat,
                                            lon,
                                            item=item,
                                        )
                                    )

                    # 5. Distance geofence
                    dist_nm = item["dist_nm"]
                    max_dist = _to_float(rule.get("max_dist_nm"))
                    if dist_nm is not None and max_dist is not None and dist_nm <= max_dist:
                        prev_dist = prev.get("dist_nm") if prev else None
                        if prev_dist is None or prev_dist > max_dist:
                            if self._can_fire(rule_id, tid, "near_receiver", now):
                                events_out.append(
                                    self._insert_alert_locked(
                                        rule,
                                        tid,
                                        name,
                                        "near_receiver",
                                        f"{name} entered {dist_nm:.1f} nm (<= {max_dist:.1f} nm)",
                                        now,
                                        lat,
                                        lon,
                                        item=item,
                                    )
                                )

                self._prev_state[key] = {
                    "seen_ts": now,
                    "speed_kt": item["speed_kt"],
                    "alt_ft": item["alt_ft"],
                    "status_text": item["status_text"],
                    "dist_nm": item["dist_nm"],
                }

            self._maybe_prune_locked(now)
            self._conn.commit()

        return events_out

    def _insert_alert_locked(
        self,
        rule: Dict[str, Any],
        target_id: str,
        target_name: str,
        event_type: str,
        message: str,
        ts: float,
        lat: Optional[float],
        lon: Optional[float],
        item: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        alert_sql = """
            INSERT INTO alert_events
                (rule_id, kind, target_id, target_name, event_type, message, ts, lat, lon, acknowledged)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
            """
        alert_params = (rule["id"], rule["kind"], target_id, target_name, event_type, message, ts, lat, lon)
        cur = self._conn.execute(alert_sql, alert_params)
        self._d1_enqueue(alert_sql, alert_params, urgent=True)
        telemetry: Dict[str, Any] = {}
        if item:
            for k in (
                "callsign",
                "alt_ft",
                "speed_kt",
                "heading_deg",
                "vrate_fpm",
                "dist_nm",
                "squawk",
                "status_text",
                "shiptype_text",
                "destination",
                "imo",
                "length_m",
                "beam_m",
            ):
                if item.get(k) is not None:
                    telemetry[k] = item[k]
        return {
            "id": int(cur.lastrowid),
            "rule_id": rule["id"],
            "kind": rule["kind"],
            "target_id": target_id,
            "target_name": target_name,
            "event_type": event_type,
            "message": message,
            "ts": ts,
            "lat": lat,
            "lon": lon,
            "acknowledged": False,
            "webhook_url": str(rule.get("webhook_url") or "").strip(),
            "telemetry": telemetry,
        }

    @staticmethod
    def _format_webhook_content(
        ev: Dict[str, Any],
        enrichment: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        kind = str(ev.get("kind") or "adsb").lower()
        is_adsb = kind == "adsb"
        target_id = str(ev.get("target_id") or "").strip()
        target_name = str(ev.get("target_name") or target_id).strip()
        event_type = str(ev.get("event_type") or "appeared")
        tel = ev.get("telemetry") if isinstance(ev.get("telemetry"), dict) else {}
        enr = enrichment if isinstance(enrichment, dict) else {}

        event_badges = {
            "appeared": ("✈️", "Detected") if is_adsb else ("🚢", "Detected"),
            "started_moving": ("🛫", "Started Moving") if is_adsb else ("⛵", "Started Moving"),
            "stopped_moving": ("🛬", "Stopped") if is_adsb else ("⚓", "Stopped"),
            "alt_below": ("📉", "Altitude Alert"),
            "alt_above": ("📈", "Altitude Alert"),
            "speed_below": ("🐢", "Speed Alert"),
            "speed_above": ("⚡", "Speed Alert"),
            "near_receiver": ("📍", "Entered Range"),
        }
        icon, badge = event_badges.get(event_type, ("✈️" if is_adsb else "🚢", "Alert"))

        # Time in Hong Kong Time (UTC+8)
        ts_val = _to_float(ev.get("ts")) or time.time()
        hkt_str = datetime.fromtimestamp(ts_val, tz=HKT_TZ).strftime("%H:%M:%S HKT")

        # Identity details
        identity_parts: List[str] = []
        route_str: Optional[str] = None
        if is_adsb:
            operator = enr.get("operator")
            ac_type = enr.get("aircraft_type") or enr.get("icao_type")
            reg = enr.get("registration")
            country = enr.get("country")
            route = enr.get("route")
            if isinstance(route, dict):
                o_code = str(route.get("origin_iata") or route.get("origin_icao") or "").strip()
                d_code = str(route.get("dest_iata") or route.get("dest_icao") or "").strip()
                o_city = str(route.get("origin_city") or "").strip()
                d_city = str(route.get("dest_city") or "").strip()
                if o_code or d_code:
                    route_str = f"{o_code or '?'} → {d_code or '?'}"
                    if o_city and d_city:
                        route_str += f" ({o_city} → {d_city})"
                elif o_city or d_city:
                    route_str = f"{o_city or '?'} → {d_city or '?'}"
            elif isinstance(route, str) and route.strip():
                route_str = route.strip()
            if operator:
                identity_parts.append(str(operator))
            if ac_type:
                identity_parts.append(f"{ac_type} ({reg})" if reg else str(ac_type))
            elif reg:
                identity_parts.append(str(reg))
            if country:
                identity_parts.append(str(country))
            if not identity_parts or target_name.upper() != target_id.upper():
                identity_parts.append(f"ICAO {target_id}")
        else:
            flag = enr.get("flag_country")
            stype = tel.get("shiptype_text") or enr.get("station_type")
            imo = tel.get("imo") or enr.get("imo")
            length_m = tel.get("length_m")
            beam_m = tel.get("beam_m")
            if flag:
                identity_parts.append(str(flag))
            if stype:
                identity_parts.append(str(stype))
            identity_parts.append(f"MMSI {target_id}")
            if imo:
                identity_parts.append(f"IMO {imo}")
            if length_m and beam_m:
                identity_parts.append(f"{int(round(length_m))}m × {int(round(beam_m))}m")

        # Live telemetry details
        telem_parts: List[str] = []
        if is_adsb:
            if tel.get("alt_ft") is not None:
                telem_parts.append(f"Alt {int(round(float(tel['alt_ft']))):,} ft")
            if tel.get("speed_kt") is not None:
                telem_parts.append(f"{int(round(float(tel['speed_kt'])))} kt")
            if tel.get("heading_deg") is not None:
                telem_parts.append(f"HDG {int(round(float(tel['heading_deg']))):03d}°")
            if tel.get("dist_nm") is not None:
                telem_parts.append(f"{float(tel['dist_nm']):.1f} nm")
            if tel.get("squawk"):
                telem_parts.append(f"Squawk {tel['squawk']}")
        else:
            if tel.get("speed_kt") is not None:
                telem_parts.append(f"{float(tel['speed_kt']):.1f} kt")
            if tel.get("heading_deg") is not None:
                telem_parts.append(f"HDG {int(round(float(tel['heading_deg']))):03d}°")
            if tel.get("dist_nm") is not None:
                telem_parts.append(f"{float(tel['dist_nm']):.1f} nm")
            if tel.get("destination"):
                telem_parts.append(f"Dest: {tel['destination']}")
            if tel.get("status_text"):
                telem_parts.append(str(tel["status_text"]))

        lat = _to_float(ev.get("lat"))
        lon = _to_float(ev.get("lon"))
        pos_str = f"{lat:.5f}, {lon:.5f}" if (lat is not None and lon is not None) else None

        # External links
        links: List[Tuple[str, str]] = [("HK SDR Live", LIVE_HUB_URL)]
        if is_adsb:
            links.append(("ADS-B Exchange", f"https://globe.adsbexchange.com/?icao={quote(target_id.lower())}"))
            links.append(("Planespotters", f"https://www.planespotters.net/hex/{quote(target_id)}"))
        else:
            imo = tel.get("imo") or enr.get("imo")
            vf_url = (
                f"https://www.vesselfinder.com/vessels/details/{imo}"
                if imo
                else f"https://www.vesselfinder.com/vessels?name={quote(target_id)}"
            )
            links.append(("VesselFinder", vf_url))
            links.append(("MarineTraffic", f"https://www.marinetraffic.com/en/ais/details/ships/mmsi:{quote(target_id)}"))
        if lat is not None and lon is not None:
            links.append(("Map", f"https://www.openstreetmap.org/?mlat={lat:.5f}&mlon={lon:.5f}#map=12/{lat:.5f}/{lon:.5f}"))

        photo_url = enr.get("photo_url")
        photo_credit = enr.get("photo_credit")
        photo_link = enr.get("photo_link") or photo_url

        title = f"{icon} {target_name} · {badge}"
        username = "HK SDR · ADS-B" if is_adsb else "HK SDR · Marine AIS"

        # Plain-text / Markdown fallback
        text_lines = [f"**{title}**"]
        if event_type != "appeared" and ev.get("message"):
            text_lines.append(str(ev["message"]))
        if identity_parts:
            text_lines.append(" · ".join(identity_parts))
        if route_str:
            text_lines.append(f"🛫 {route_str}")
        if telem_parts:
            text_lines.append(" · ".join(telem_parts))
        meta_line = f"📍 {pos_str} · 🕒 {hkt_str}" if pos_str else f"🕒 {hkt_str}"
        text_lines.append(meta_line)
        text_lines.append(" · ".join(f"[{lbl}]({href})" for lbl, href in links))
        if photo_url:
            credit_txt = f" (© {photo_credit})" if photo_credit else ""
            text_lines.append(f"📷 Photo{credit_txt}: {photo_link}")
        plain_text = "\n".join(text_lines)

        # Matrix-safe HTML (Hookshot renders this as formatted_body)
        esc = html.escape
        html_lines = [f"<b>{esc(title)}</b>"]
        if event_type != "appeared" and ev.get("message"):
            html_lines.append(esc(str(ev["message"])))
        if identity_parts:
            html_lines.append(" · ".join(esc(p) for p in identity_parts))
        if route_str:
            html_lines.append(f"🛫 <b>{esc(route_str)}</b>")
        if telem_parts:
            html_lines.append(f"<code>{' · '.join(esc(p) for p in telem_parts)}</code>")
        if pos_str:
            html_lines.append(f"📍 <code>{esc(pos_str)}</code> · 🕒 {esc(hkt_str)}")
        else:
            html_lines.append(f"🕒 {esc(hkt_str)}")
        link_items = [f'<a href="{esc(href, quote=True)}">{esc(lbl)}</a>' for lbl, href in links]
        if photo_url:
            photo_lbl = f"📷 Photo ({photo_credit})" if photo_credit else "📷 Photo"
            link_items.append(f'<a href="{esc(str(photo_link), quote=True)}">{esc(photo_lbl)}</a>')
        html_lines.append(" · ".join(link_items))
        html_body = "<br/>".join(html_lines)

        # Discord embed fields
        discord_fields: List[Dict[str, Any]] = []
        if identity_parts:
            discord_fields.append({"name": "Identity", "value": " · ".join(identity_parts), "inline": False})
        if route_str:
            discord_fields.append({"name": "Route", "value": route_str, "inline": False})
        if telem_parts:
            discord_fields.append({"name": "Telemetry", "value": " · ".join(telem_parts), "inline": False})
        if pos_str:
            discord_fields.append({"name": "Position", "value": pos_str, "inline": True})
        discord_fields.append({"name": "Links", "value": " · ".join(f"[{lbl}]({href})" for lbl, href in links), "inline": False})

        embed: Dict[str, Any] = {
            "title": title,
            "description": str(ev.get("message") or ""),
            "color": 0x38A3B8 if not is_adsb else 0x4CC38A,
            "fields": discord_fields,
            "footer": {"text": f"{username} · {hkt_str}"},
        }
        if photo_url:
            embed["image"] = {"url": str(photo_url)}

        return {
            "username": username,
            "title": title,
            "text": plain_text,
            "html": html_body,
            "photo_url": photo_url,
            "discord_embed": embed,
        }

    async def fire_webhooks(self, events: List[Dict[str, Any]]) -> None:
        """Send optional outbound notifications (Matrix Hookshot / Discord / ntfy / generic webhook)."""
        deliverable = [e for e in events if e.get("webhook_url")]
        if not deliverable:
            return
        async with httpx.AsyncClient(timeout=httpx.Timeout(6.0)) as client:
            for ev in deliverable:
                url = str(ev["webhook_url"])
                try:
                    # Enrich with aircraft/vessel metadata + photo (cached, bounded timeout)
                    enrichment: Optional[Dict[str, Any]] = None
                    tel = ev.get("telemetry") if isinstance(ev.get("telemetry"), dict) else {}
                    try:
                        if ev.get("kind") == "adsb":
                            enrichment = await asyncio.wait_for(
                                enrich_aircraft(str(ev.get("target_id") or ""), tel.get("callsign")),
                                timeout=4.0,
                            )
                        elif ev.get("kind") == "ais":
                            enrichment = await asyncio.wait_for(
                                enrich_vessel(
                                    str(ev.get("target_id") or ""),
                                    str(ev.get("target_name") or ""),
                                    tel.get("imo"),
                                ),
                                timeout=4.0,
                            )
                    except Exception:
                        enrichment = None

                    fmt = self._format_webhook_content(ev, enrichment)

                    if "discord.com/api/webhooks" in url or "discordapp.com/api/webhooks" in url:
                        await client.post(
                            url,
                            json={
                                "username": fmt["username"],
                                "embeds": [fmt["discord_embed"]],
                            },
                        )
                    elif "ntfy.sh" in url:
                        headers = {"Title": fmt["title"]}
                        if fmt["photo_url"]:
                            headers["Attach"] = str(fmt["photo_url"])
                        await client.post(
                            url,
                            content=fmt["text"].encode("utf-8"),
                            headers=headers,
                        )
                    elif "/hookshot/" in url or "/webhook/" in url:
                        await client.post(
                            url,
                            json={
                                "text": fmt["text"],
                                "html": fmt["html"],
                            },
                        )
                    else:
                        payload = {k: v for k, v in ev.items() if k not in ("webhook_url", "telemetry")}
                        payload["username"] = fmt["username"]
                        payload["text"] = fmt["text"]
                        payload["html"] = fmt["html"]
                        await client.post(url, json=payload)
                except Exception:
                    pass

    # --- Rules CRUD ---

    def _row_to_rule(self, r: sqlite3.Row) -> Dict[str, Any]:
        return {
            "id": r["id"],
            "kind": r["kind"],
            "target_id": r["target_id"],
            "label": r["label"],
            "enabled": bool(r["enabled"]),
            "alert_on_move": bool(r["alert_on_move"]),
            "alert_on_stop": bool(r["alert_on_stop"]),
            "alert_on_appear": bool(r["alert_on_appear"]),
            "move_speed_kt": r["move_speed_kt"],
            "min_alt_ft": r["min_alt_ft"],
            "max_alt_ft": r["max_alt_ft"],
            "min_speed_kt": r["min_speed_kt"],
            "max_speed_kt": r["max_speed_kt"],
            "max_dist_nm": r["max_dist_nm"],
            "webhook_url": r["webhook_url"],
            "created_at": r["created_at"],
        }

    def list_rules(self, kind: Optional[str] = None) -> List[Dict[str, Any]]:
        with self._lock:
            if kind:
                k = _normalize_kind(kind)
                rows = self._conn.execute(
                    "SELECT * FROM watch_rules WHERE kind = ? ORDER BY created_at DESC",
                    (k,),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM watch_rules ORDER BY created_at DESC"
                ).fetchall()
            return [self._row_to_rule(r) for r in rows]

    def upsert_rule(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        kind = _normalize_kind(str(payload.get("kind", "")))
        target_id = str(payload.get("target_id") or "*").strip()
        if not target_id:
            target_id = "*"
        if kind == "adsb" and target_id != "*":
            target_id = target_id.upper()

        rule_id = str(payload.get("id") or "").strip() or uuid.uuid4().hex[:12]
        label = str(payload.get("label") or "").strip() or (
            f"All {kind.upper()} targets" if target_id == "*" else target_id
        )
        enabled = 1 if payload.get("enabled", True) else 0
        alert_on_move = 1 if payload.get("alert_on_move") else 0
        alert_on_stop = 1 if payload.get("alert_on_stop") else 0
        alert_on_appear = 1 if payload.get("alert_on_appear") else 0
        move_speed_kt = _to_float(payload.get("move_speed_kt"))
        if move_speed_kt is None or move_speed_kt < 0:
            move_speed_kt = DEFAULT_MOVE_SPEED_KT[kind]

        min_alt_ft = _to_float(payload.get("min_alt_ft"))
        max_alt_ft = _to_float(payload.get("max_alt_ft"))
        min_speed_kt = _to_float(payload.get("min_speed_kt"))
        max_speed_kt = _to_float(payload.get("max_speed_kt"))
        max_dist_nm = _to_float(payload.get("max_dist_nm"))
        raw_webhook = payload.get("webhook_url")
        if raw_webhook is None:
            webhook_url = DEFAULT_WEBHOOK_URL[kind]
        else:
            webhook_url = str(raw_webhook).strip()
        created_at = _to_float(payload.get("created_at")) or time.time()

        with self._lock:
            rule_sql = """
                INSERT INTO watch_rules
                    (id, kind, target_id, label, enabled, alert_on_move, alert_on_stop,
                     alert_on_appear, move_speed_kt, min_alt_ft, max_alt_ft,
                     min_speed_kt, max_speed_kt, max_dist_nm, webhook_url, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    kind = excluded.kind,
                    target_id = excluded.target_id,
                    label = excluded.label,
                    enabled = excluded.enabled,
                    alert_on_move = excluded.alert_on_move,
                    alert_on_stop = excluded.alert_on_stop,
                    alert_on_appear = excluded.alert_on_appear,
                    move_speed_kt = excluded.move_speed_kt,
                    min_alt_ft = excluded.min_alt_ft,
                    max_alt_ft = excluded.max_alt_ft,
                    min_speed_kt = excluded.min_speed_kt,
                    max_speed_kt = excluded.max_speed_kt,
                    max_dist_nm = excluded.max_dist_nm,
                    webhook_url = excluded.webhook_url
                """
            rule_params = (
                rule_id,
                kind,
                target_id,
                label,
                enabled,
                alert_on_move,
                alert_on_stop,
                alert_on_appear,
                move_speed_kt,
                min_alt_ft,
                max_alt_ft,
                min_speed_kt,
                max_speed_kt,
                max_dist_nm,
                webhook_url,
                created_at,
            )
            self._conn.execute(rule_sql, rule_params)
            self._conn.commit()
            self._d1_enqueue(rule_sql, rule_params, urgent=True)
            row = self._conn.execute("SELECT * FROM watch_rules WHERE id = ?", (rule_id,)).fetchone()
            return self._row_to_rule(row)

    def delete_rule(self, rule_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM watch_rules WHERE id = ?", (rule_id,))
            self._conn.commit()
            if cur.rowcount > 0:
                self._d1_enqueue("DELETE FROM watch_rules WHERE id = ?", (rule_id,), urgent=True)
            return cur.rowcount > 0

    # --- Alerts ---

    def list_alerts(self, kind: Optional[str] = None, limit: int = 100) -> List[Dict[str, Any]]:
        lim = max(1, min(500, int(limit)))
        with self._lock:
            if kind:
                k = _normalize_kind(kind)
                rows = self._conn.execute(
                    "SELECT * FROM alert_events WHERE kind = ? ORDER BY ts DESC, id DESC LIMIT ?",
                    (k, lim),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM alert_events ORDER BY ts DESC, id DESC LIMIT ?",
                    (lim,),
                ).fetchall()
            return [
                {
                    "id": r["id"],
                    "rule_id": r["rule_id"],
                    "kind": r["kind"],
                    "target_id": r["target_id"],
                    "target_name": r["target_name"],
                    "event_type": r["event_type"],
                    "message": r["message"],
                    "ts": r["ts"],
                    "lat": r["lat"],
                    "lon": r["lon"],
                    "acknowledged": bool(r["acknowledged"]),
                }
                for r in rows
            ]

    def ack_alerts(self, kind: Optional[str] = None) -> None:
        with self._lock:
            if kind:
                k = _normalize_kind(kind)
                self._conn.execute("UPDATE alert_events SET acknowledged = 1 WHERE kind = ?", (k,))
                self._d1_enqueue("UPDATE alert_events SET acknowledged = 1 WHERE kind = ?", (k,), urgent=True)
            else:
                self._conn.execute("UPDATE alert_events SET acknowledged = 1")
                self._d1_enqueue("UPDATE alert_events SET acknowledged = 1", (), urgent=True)
            self._conn.commit()

    def clear_alerts(self, kind: Optional[str] = None) -> None:
        with self._lock:
            if kind:
                k = _normalize_kind(kind)
                self._conn.execute("DELETE FROM alert_events WHERE kind = ?", (k,))
                self._d1_enqueue("DELETE FROM alert_events WHERE kind = ?", (k,), urgent=True)
            else:
                self._conn.execute("DELETE FROM alert_events")
                self._d1_enqueue("DELETE FROM alert_events", (), urgent=True)
            self._conn.commit()

    # --- Recorded Tracks & Playback ---

    def list_tracks(
        self,
        kind: Optional[str] = None,
        watched_only: bool = False,
        since_hours: Optional[float] = 24.0,
        limit: int = 100,
    ) -> List[Dict[str, Any]]:
        lim = max(1, min(500, int(limit)))
        cutoff = (time.time() - float(since_hours) * 3600.0) if (since_hours and since_hours > 0) else 0.0

        with self._lock:
            watched_rows = self._conn.execute(
                "SELECT kind, UPPER(target_id) AS tid FROM watch_rules WHERE enabled = 1"
            ).fetchall()
            watched_by_kind: Dict[str, Set[str]] = {"adsb": set(), "ais": set()}
            for wr in watched_rows:
                watched_by_kind.setdefault(wr["kind"], set()).add(wr["tid"])

            clauses = ["last_seen >= ?"]
            params: List[Any] = [cutoff]
            if kind:
                clauses.append("kind = ?")
                params.append(_normalize_kind(kind))

            sql = f"SELECT * FROM targets WHERE {' AND '.join(clauses)} ORDER BY last_seen DESC LIMIT ?"
            params.append(lim * 3 if watched_only else lim)
            rows = self._conn.execute(sql, params).fetchall()

            results: List[Dict[str, Any]] = []
            for r in rows:
                k = r["kind"]
                tid_u = str(r["target_id"]).upper()
                name_u = str(r["name"] or "").upper()
                wset = watched_by_kind.get(k, set())
                is_watched = (tid_u in wset) or (bool(name_u) and name_u in wset)
                if watched_only and not is_watched:
                    continue
                results.append(
                    {
                        "kind": k,
                        "target_id": r["target_id"],
                        "name": r["name"] or r["target_id"],
                        "sublabel": r["sublabel"] or "",
                        "first_seen": r["first_seen"],
                        "last_seen": r["last_seen"],
                        "point_count": r["point_count"],
                        "last_lat": r["last_lat"],
                        "last_lon": r["last_lon"],
                        "last_speed_kt": r["last_speed_kt"],
                        "last_alt_ft": r["last_alt_ft"],
                        "last_heading": r["last_heading"],
                        "last_status": r["last_status"],
                        "watched": is_watched,
                    }
                )
                if len(results) >= lim:
                    break
            return results

    def get_track_points(
        self,
        kind: str,
        target_id: str,
        since_hours: Optional[float] = 24.0,
        max_points: int = 5000,
    ) -> Dict[str, Any]:
        k = _normalize_kind(kind)
        tid = target_id.strip().upper() if k == "adsb" else target_id.strip()
        cutoff = (time.time() - float(since_hours) * 3600.0) if (since_hours and since_hours > 0) else 0.0

        with self._lock:
            target_row = self._conn.execute(
                "SELECT * FROM targets WHERE kind = ? AND UPPER(target_id) = UPPER(?)",
                (k, tid),
            ).fetchone()
            actual_tid = target_row["target_id"] if target_row else tid

            rows = self._conn.execute(
                """
                SELECT ts, lat, lon, alt_ft, speed_kt, heading_deg, vrate_fpm, status_text, squawk
                FROM track_points
                WHERE kind = ? AND target_id = ? AND ts >= ?
                ORDER BY ts ASC, id ASC
                """,
                (k, actual_tid, cutoff),
            ).fetchall()

        total = len(rows)
        if total > max_points and max_points > 2:
            step = (total - 1) / float(max_points - 1)
            indices = [int(round(i * step)) for i in range(max_points)]
            sampled = [rows[idx] for idx in indices]
        else:
            sampled = rows

        points = [
            {
                "ts": r["ts"],
                "lat": r["lat"],
                "lon": r["lon"],
                "alt_ft": r["alt_ft"],
                "speed_kt": r["speed_kt"],
                "heading_deg": r["heading_deg"],
                "vrate_fpm": r["vrate_fpm"],
                "status_text": r["status_text"],
                "squawk": r["squawk"],
            }
            for r in sampled
        ]

        return {
            "kind": k,
            "target_id": actual_tid,
            "name": (target_row["name"] if target_row and target_row["name"] else actual_tid),
            "sublabel": (target_row["sublabel"] if target_row else ""),
            "total_points": total,
            "points": points,
        }

    def get_map_timeline(
        self,
        kind: str,
        since_hours: Optional[float] = 6.0,
        watched_only: bool = False,
        max_targets: int = 80,
        max_points_per_target: int = 600,
    ) -> Dict[str, Any]:
        """Return multi-target route points within a time window for whole-map history playback."""
        k = _normalize_kind(kind)
        lim = max(1, min(150, int(max_targets)))
        cutoff = (time.time() - float(since_hours) * 3600.0) if (since_hours and since_hours > 0) else 0.0

        with self._lock:
            watched_rows = self._conn.execute(
                "SELECT UPPER(target_id) AS tid FROM watch_rules WHERE kind = ? AND enabled = 1",
                (k,),
            ).fetchall()
            watched_set = {str(r["tid"]) for r in watched_rows if r["tid"]}

            target_rows = self._conn.execute(
                "SELECT * FROM targets WHERE kind = ? AND last_seen >= ? ORDER BY last_seen DESC LIMIT ?",
                (k, cutoff, lim * 3 if watched_only else lim),
            ).fetchall()

            selected_targets = []
            for r in target_rows:
                tid_u = str(r["target_id"]).upper()
                name_u = str(r["name"] or "").upper()
                is_watched = (tid_u in watched_set) or (bool(name_u) and name_u in watched_set)
                if watched_only and not is_watched:
                    continue
                selected_targets.append((r, is_watched))
                if len(selected_targets) >= lim:
                    break

            out_targets: List[Dict[str, Any]] = []
            min_ts: Optional[float] = None
            max_ts: Optional[float] = None
            total_points = 0

            for r, is_watched in selected_targets:
                pts_rows = self._conn.execute(
                    """
                    SELECT ts, lat, lon, alt_ft, speed_kt, heading_deg, vrate_fpm, status_text, squawk
                    FROM track_points
                    WHERE kind = ? AND target_id = ? AND ts >= ?
                    ORDER BY ts ASC, id ASC
                    """,
                    (k, r["target_id"], cutoff),
                ).fetchall()
                if not pts_rows:
                    continue

                if len(pts_rows) > max_points_per_target and max_points_per_target > 2:
                    step = (len(pts_rows) - 1) / float(max_points_per_target - 1)
                    sampled = [pts_rows[int(round(i * step))] for i in range(max_points_per_target)]
                else:
                    sampled = pts_rows

                pts = [
                    {
                        "ts": p["ts"],
                        "lat": p["lat"],
                        "lon": p["lon"],
                        "alt_ft": p["alt_ft"],
                        "speed_kt": p["speed_kt"],
                        "heading_deg": p["heading_deg"],
                        "vrate_fpm": p["vrate_fpm"],
                        "status_text": p["status_text"],
                        "squawk": p["squawk"],
                    }
                    for p in sampled
                ]
                t_start = float(pts[0]["ts"])
                t_end = float(pts[-1]["ts"])
                min_ts = t_start if min_ts is None else min(min_ts, t_start)
                max_ts = t_end if max_ts is None else max(max_ts, t_end)
                total_points += len(pts)

                out_targets.append(
                    {
                        "target_id": r["target_id"],
                        "name": r["name"] or r["target_id"],
                        "sublabel": r["sublabel"] or "",
                        "watched": is_watched,
                        "last_seen": r["last_seen"],
                        "points": pts,
                    }
                )

        return {
            "kind": k,
            "start_ts": min_ts or 0.0,
            "end_ts": max_ts or 0.0,
            "target_count": len(out_targets),
            "total_points": total_points,
            "targets": out_targets,
        }

    def delete_track(self, kind: str, target_id: str) -> bool:
        k = _normalize_kind(kind)
        tid = target_id.strip()
        with self._lock:
            cur1 = self._conn.execute(
                "DELETE FROM track_points WHERE kind = ? AND UPPER(target_id) = UPPER(?)",
                (k, tid),
            )
            cur2 = self._conn.execute(
                "DELETE FROM targets WHERE kind = ? AND UPPER(target_id) = UPPER(?)",
                (k, tid),
            )
            self._conn.commit()
            if (cur1.rowcount + cur2.rowcount) > 0:
                self._d1_enqueue(
                    "DELETE FROM track_points WHERE kind = ? AND UPPER(target_id) = UPPER(?)",
                    (k, tid),
                    urgent=True,
                )
                self._d1_enqueue(
                    "DELETE FROM targets WHERE kind = ? AND UPPER(target_id) = UPPER(?)",
                    (k, tid),
                    urgent=True,
                )
            return (cur1.rowcount + cur2.rowcount) > 0

    # --- Flipper Sub-GHz Chat Persistence ---

    def ingest_chat_snapshot(self, snapshot: Dict[str, Any], host_name: str = "") -> int:
        """Persist new or newly-unlocked Flipper chat messages and raw packets to SQLite & D1."""
        messages = snapshot.get("messages") or []
        packets = snapshot.get("packets") or []
        if not messages and not packets:
            return 0

        changes = 0
        host_str = str(host_name or "").strip()

        msg_sql = """
            INSERT INTO chat_messages
                (msg_key, ts, sender, text, status, frequency_hz, rssi_db, snr_db, cfo_hz,
                 packet_count, fec_recovered, replay_warning, run_id, counter, raw_hex, byte_len, host_name)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(msg_key) DO UPDATE SET
                sender = excluded.sender,
                text = excluded.text,
                status = excluded.status,
                replay_warning = excluded.replay_warning,
                run_id = COALESCE(excluded.run_id, chat_messages.run_id),
                counter = COALESCE(excluded.counter, chat_messages.counter),
                host_name = CASE WHEN excluded.host_name != '' THEN excluded.host_name ELSE chat_messages.host_name END
        """
        pkt_sql = """
            INSERT OR IGNORE INTO chat_packets
                (pkt_key, ts, frequency_hz, length, crc_ok, fec_recovered,
                 rssi_db, snr_db, cfo_hz, hex, ascii, host_name)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """

        with self._lock:
            for m in messages:
                if not isinstance(m, dict):
                    continue
                ts = _to_float(m.get("ts")) or time.time()
                raw_hex = str(m.get("raw_hex") or "").strip()
                sender = str(m.get("sender") or "Flipper Peer")
                text = str(m.get("text") or "")
                status = str(m.get("status") or "plaintext")
                if raw_hex:
                    msg_key = f"{round(ts, 2)}:{raw_hex[:64]}"
                else:
                    msg_key = f"{round(ts, 2)}:{sender[:24]}:{text[:48]}"

                if self._seen_chat_msgs.get(msg_key) == status:
                    continue

                params = (
                    msg_key,
                    ts,
                    sender,
                    text,
                    status,
                    _to_int(m.get("frequency_hz")) or 433920000,
                    _to_float(m.get("rssi_db")),
                    _to_float(m.get("snr_db")),
                    _to_float(m.get("cfo_hz")),
                    _to_int(m.get("packet_count")) or 1,
                    1 if m.get("fec_recovered") else 0,
                    1 if m.get("replay_warning") else 0,
                    str(m["run_id"]) if m.get("run_id") else None,
                    _to_int(m.get("counter")),
                    raw_hex,
                    _to_int(m.get("byte_len")) or 0,
                    host_str,
                )
                self._conn.execute(msg_sql, params)
                self._d1_enqueue(msg_sql, params, urgent=True)
                self._seen_chat_msgs[msg_key] = status
                changes += 1

            for p in packets:
                if not isinstance(p, dict):
                    continue
                ts = _to_float(p.get("ts")) or time.time()
                hex_str = str(p.get("hex") or "").strip()
                if not hex_str:
                    continue
                pkt_key = f"{round(ts, 2)}:{hex_str[:64]}"
                if pkt_key in self._seen_chat_pkts:
                    continue

                params = (
                    pkt_key,
                    ts,
                    _to_int(p.get("frequency_hz")) or 433920000,
                    _to_int(p.get("length")) or (len(hex_str) // 2),
                    1 if p.get("crc_ok", True) else 0,
                    1 if p.get("fec_recovered") else 0,
                    _to_float(p.get("rssi_db")),
                    _to_float(p.get("snr_db")),
                    _to_float(p.get("cfo_hz")),
                    hex_str,
                    str(p.get("ascii") or ""),
                    host_str,
                )
                self._conn.execute(pkt_sql, params)
                self._d1_enqueue(pkt_sql, params, urgent=True)
                self._seen_chat_pkts.add(pkt_key)
                changes += 1

            if changes:
                self._conn.commit()
        return changes

    def list_chat_messages(self, limit: int = 200) -> List[Dict[str, Any]]:
        lim = max(1, min(500, int(limit)))
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT * FROM (
                    SELECT * FROM chat_messages ORDER BY ts DESC, id DESC LIMIT ?
                ) ORDER BY ts ASC, id ASC
                """,
                (lim,),
            ).fetchall()
            return [
                {
                    "id": int(r["id"]),
                    "ts": r["ts"],
                    "sender": r["sender"],
                    "text": r["text"],
                    "status": r["status"],
                    "frequency_hz": int(r["frequency_hz"]),
                    "rssi_db": r["rssi_db"],
                    "snr_db": r["snr_db"],
                    "cfo_hz": r["cfo_hz"],
                    "packet_count": int(r["packet_count"]),
                    "fec_recovered": bool(r["fec_recovered"]),
                    "replay_warning": bool(r["replay_warning"]),
                    "run_id": r["run_id"],
                    "counter": r["counter"],
                    "raw_hex": r["raw_hex"],
                    "byte_len": int(r["byte_len"]),
                }
                for r in rows
            ]

    def list_chat_packets(self, limit: int = 200) -> List[Dict[str, Any]]:
        lim = max(1, min(500, int(limit)))
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM chat_packets ORDER BY ts DESC, id DESC LIMIT ?",
                (lim,),
            ).fetchall()
            return [
                {
                    "id": int(r["id"]),
                    "ts": r["ts"],
                    "frequency_hz": int(r["frequency_hz"]),
                    "length": int(r["length"]),
                    "crc_ok": bool(r["crc_ok"]),
                    "fec_recovered": bool(r["fec_recovered"]),
                    "rssi_db": r["rssi_db"],
                    "snr_db": r["snr_db"],
                    "cfo_hz": r["cfo_hz"],
                    "hex": r["hex"],
                    "ascii": r["ascii"],
                }
                for r in rows
            ]

    def clear_chat(self) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM chat_messages")
            self._conn.execute("DELETE FROM chat_packets")
            self._conn.commit()
            self._seen_chat_msgs.clear()
            self._seen_chat_pkts.clear()
            self._d1_enqueue("DELETE FROM chat_messages", (), urgent=True)
            self._d1_enqueue("DELETE FROM chat_packets", (), urgent=True)

    def storage_status(self) -> Dict[str, Any]:
        tables = ("targets", "track_points", "watch_rules", "alert_events", "chat_messages", "chat_packets")
        counts: Dict[str, int] = {}
        with self._lock:
            for tbl in tables:
                row = self._conn.execute(f"SELECT COUNT(*) AS c FROM {tbl}").fetchone()
                counts[tbl] = int(row["c"]) if row else 0
        out: Dict[str, Any] = {
            "sqlite_path": str(self.db_path),
            "counts": counts,
            "d1_enabled": False,
        }
        if self._d1 is not None:
            out.update(self._d1.status())
            if self._d1_hydrate_error:
                out["hydrate_error"] = self._d1_hydrate_error
        return out
