#!/usr/bin/env python3
"""Provision Cloudflare D1 database 'hk-sdr-hub' and migrate local SQLite tracks/chat data into it."""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys
from pathlib import Path
from typing import Any, List, Sequence

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.d1_store import D1Client, D1Config


def _sql_literal(val: Any) -> str:
    if val is None:
        return "NULL"
    if isinstance(val, bool):
        return "1" if val else "0"
    if isinstance(val, (int, float)):
        return repr(val)
    s = str(val).replace("'", "''")
    return f"'{s}'"


def _chunked_insert(
    d1: D1Client,
    table: str,
    columns: Sequence[str],
    rows: List[Sequence[Any]],
    or_replace: bool = True,
    max_sql_bytes: int = 60_000,
    max_rows_per_stmt: int = 400,
) -> int:
    """Bulk-insert rows into Cloudflare D1 using literal multi-row VALUES chunks (avoids 100-param limit)."""
    if not rows:
        return 0
    col_list = ", ".join(columns)
    verb = "INSERT OR REPLACE" if or_replace else "INSERT OR IGNORE"
    prefix = f"{verb} INTO {table} ({col_list}) VALUES "
    inserted = 0
    total = len(rows)

    batch_tuples: List[str] = []
    batch_bytes = len(prefix)

    def _flush() -> None:
        nonlocal inserted, batch_tuples, batch_bytes
        if not batch_tuples:
            return
        sql = prefix + ", ".join(batch_tuples)
        d1.query(sql)
        inserted += len(batch_tuples)
        batch_tuples = []
        batch_bytes = len(prefix)
        if total >= 1000 and (inserted % 5000 < max_rows_per_stmt or inserted == total):
            print(f"    {table}: {inserted}/{total} rows...", flush=True)

    for r in rows:
        tup = "(" + ", ".join(_sql_literal(v) for v in r) + ")"
        if batch_tuples and (len(batch_tuples) >= max_rows_per_stmt or batch_bytes + len(tup) + 2 > max_sql_bytes):
            _flush()
        batch_tuples.append(tup)
        batch_bytes += len(tup) + 2

    _flush()
    return inserted


def migrate_sqlite_to_d1(d1: D1Client, sqlite_path: Path) -> None:
    if not sqlite_path.exists():
        print(f"No local SQLite database at {sqlite_path}; skipping row migration.")
        return

    conn = sqlite3.connect(str(sqlite_path))
    conn.row_factory = sqlite3.Row
    existing_tables = {
        str(r["name"])
        for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }

    if "watch_rules" in existing_tables:
        cols = [
            "id", "kind", "target_id", "label", "enabled", "alert_on_move", "alert_on_stop",
            "alert_on_appear", "move_speed_kt", "min_alt_ft", "max_alt_ft", "min_speed_kt",
            "max_speed_kt", "max_dist_nm", "webhook_url", "created_at",
        ]
        rows = [tuple(r[c] for c in cols) for r in conn.execute(f"SELECT {', '.join(cols)} FROM watch_rules").fetchall()]
        n = _chunked_insert(d1, "watch_rules", cols, rows, or_replace=True)
        print(f"  Migrated watch_rules: {n}")

    if "targets" in existing_tables:
        cols = [
            "kind", "target_id", "name", "sublabel", "first_seen", "last_seen", "point_count",
            "last_lat", "last_lon", "last_speed_kt", "last_alt_ft", "last_heading", "last_status",
        ]
        rows = [tuple(r[c] for c in cols) for r in conn.execute(f"SELECT {', '.join(cols)} FROM targets").fetchall()]
        n = _chunked_insert(d1, "targets", cols, rows, or_replace=True)
        print(f"  Migrated targets: {n}")

    if "alert_events" in existing_tables:
        cols = [
            "id", "rule_id", "kind", "target_id", "target_name", "event_type",
            "message", "ts", "lat", "lon", "acknowledged",
        ]
        rows = [tuple(r[c] for c in cols) for r in conn.execute(f"SELECT {', '.join(cols)} FROM alert_events").fetchall()]
        n = _chunked_insert(d1, "alert_events", cols, rows, or_replace=True)
        print(f"  Migrated alert_events: {n}")

    if "track_points" in existing_tables:
        cols = [
            "id", "kind", "target_id", "ts", "lat", "lon", "alt_ft",
            "speed_kt", "heading_deg", "vrate_fpm", "status_text", "squawk",
        ]
        rows = [tuple(r[c] for c in cols) for r in conn.execute(f"SELECT {', '.join(cols)} FROM track_points").fetchall()]
        n = _chunked_insert(d1, "track_points", cols, rows, or_replace=True)
        print(f"  Migrated track_points: {n}")

    if "chat_messages" in existing_tables:
        cols = [
            "msg_key", "ts", "sender", "text", "status", "frequency_hz", "rssi_db", "snr_db",
            "cfo_hz", "packet_count", "fec_recovered", "replay_warning", "run_id", "counter",
            "raw_hex", "byte_len", "host_name",
        ]
        rows = [tuple(r[c] for c in cols) for r in conn.execute(f"SELECT {', '.join(cols)} FROM chat_messages").fetchall()]
        n = _chunked_insert(d1, "chat_messages", cols, rows, or_replace=True)
        print(f"  Migrated chat_messages: {n}")

    if "chat_packets" in existing_tables:
        cols = [
            "pkt_key", "ts", "frequency_hz", "length", "crc_ok", "fec_recovered",
            "rssi_db", "snr_db", "cfo_hz", "hex", "ascii", "host_name",
        ]
        rows = [tuple(r[c] for c in cols) for r in conn.execute(f"SELECT {', '.join(cols)} FROM chat_packets").fetchall()]
        n = _chunked_insert(d1, "chat_packets", cols, rows, or_replace=True)
        print(f"  Migrated chat_packets: {n}")

    conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Create/verify Cloudflare D1 database and migrate SQLite data.")
    parser.add_argument("--db-name", default=os.environ.get("CLOUDFLARE_D1_DATABASE_NAME", "hk-sdr-hub"))
    parser.add_argument("--sqlite", default=str(REPO_ROOT / "data" / "tracks.db"))
    parser.add_argument("--skip-migrate", action="store_true")
    args = parser.parse_args()

    token = (os.environ.get("CLOUDFLARE_API_TOKEN") or os.environ.get("CLOUDFLARE_MOST_USED") or "").strip()
    if not token:
        print("ERROR: Set CLOUDFLARE_API_TOKEN or CLOUDFLARE_MOST_USED in environment.", file=sys.stderr)
        sys.exit(1)

    account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    if not account_id:
        account_id = D1Client.resolve_account_id(token)

    database_id = os.environ.get("CLOUDFLARE_D1_DATABASE_ID", "").strip()
    created = False
    if not database_id:
        database_id, created = D1Client.ensure_database(token, account_id, name=args.db_name)

    print(f"CLOUDFLARE_ACCOUNT_ID={account_id}")
    print(f"CLOUDFLARE_D1_DATABASE_ID={database_id}")
    print(f"CLOUDFLARE_D1_DATABASE_NAME={args.db_name} ({'created' if created else 'existing'})")

    d1 = D1Client(D1Config(api_token=token, account_id=account_id, database_id=database_id, database_name=args.db_name))
    try:
        print("Applying 6-table D1 schema...")
        d1.ensure_schema()

        if not args.skip_migrate:
            print(f"Migrating SQLite rows from {args.sqlite} ...")
            migrate_sqlite_to_d1(d1, Path(args.sqlite))

        print("Verifying Cloudflare D1 table counts:")
        for tbl in ("targets", "track_points", "watch_rules", "alert_events", "chat_messages", "chat_packets"):
            res = d1.query(f"SELECT COUNT(*) AS cnt FROM {tbl}")
            cnt = res[0]["cnt"] if res else 0
            print(f"  {tbl}: {cnt}")
    finally:
        d1.close()


if __name__ == "__main__":
    main()
