#!/usr/bin/env python3
"""Safely merge Hong Kong frequency presets into SDR++ Frequency Manager.

1. Backs up ~/Library/Application Support/sdrpp/frequency_manager_config.json.
2. Inspects /Applications/SDR++.app/Contents/Plugins/frequency_manager.dylib
   to discover the exact radio demod mode integer indices in this SDR++ build.
3. Merges all Hong Kong lists with showOnWaterfall=true without deleting existing
   user lists or bookmarks.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

EXPECTED_MODES = ("NFM", "WFM", "AM", "DSB", "USB", "CW", "LSB", "RAW")
DEFAULT_SDRPP_APP = Path("/Applications/SDR++.app")
DEFAULT_SDRPP_CONFIG = (
    Path.home() / "Library" / "Application Support" / "sdrpp" / "frequency_manager_config.json"
)
DEFAULT_PRESETS = Path(__file__).resolve().parent.parent / "presets" / "hk_frequencies.json"


def detect_sdrpp_mode_indices(sdrpp_app: Path = DEFAULT_SDRPP_APP) -> dict[str, int]:
    """Read the demod mode enum order directly from SDR++ frequency_manager.dylib."""
    dylib = sdrpp_app / "Contents" / "Plugins" / "frequency_manager.dylib"
    if not dylib.exists():
        raise FileNotFoundError(f"SDR++ plugin not found: {dylib}")

    data = dylib.read_bytes()
    needle = b"NFM\x00WFM\x00AM\x00DSB\x00USB\x00CW\x00LSB\x00RAW\x00"
    idx = data.find(needle)
    if idx != -1:
        raw_chunk = data[idx : idx + len(needle)]
        names = [part.decode("ascii") for part in raw_chunk.split(b"\x00") if part]
        if tuple(names) == EXPECTED_MODES:
            return {name: i for i, name in enumerate(names)}

    # Fallback: check for individual null-terminated mode strings in sequence
    # starting from NFM\0WFM\0
    start = data.find(b"NFM\x00WFM\x00")
    if start == -1:
        raise RuntimeError(
            f"Could not locate demod mode enum table inside {dylib}"
        )
    parts = data[start : start + 64].split(b"\x00")
    names: list[str] = []
    for part in parts:
        if not part:
            break
        names.append(part.decode("ascii"))
    if len(names) < 8:
        raise RuntimeError(f"Unexpected demod mode enum table in {dylib}: {names}")
    return {name: i for i, name in enumerate(names)}


def merge_frequency_manager_config(
    existing_cfg: dict,
    hk_presets: dict,
    mode_map: dict[str, int],
) -> dict:
    """Return a new frequency_manager_config dict merging HK lists cleanly."""
    merged = json.loads(json.dumps(existing_cfg)) if existing_cfg else {}
    merged.setdefault("bookmarkDisplayMode", 1)
    lists = merged.setdefault("lists", {})
    if not isinstance(lists, dict):
        raise ValueError("Existing frequency_manager_config.json 'lists' is not an object")

    for list_name, list_spec in hk_presets["lists"].items():
        existing_list = lists.get(list_name, {})
        existing_bookmarks = dict(existing_list.get("bookmarks", {}))
        for bm_name, bm in list_spec["bookmarks"].items():
            mode_name = bm["mode"]
            if mode_name not in mode_map:
                raise KeyError(
                    f"Mode {mode_name!r} for {bm_name!r} not in SDR++ mode map {mode_map}"
                )
            existing_bookmarks[bm_name] = {
                "frequency": float(bm["frequency"]),
                "bandwidth": float(bm["bandwidth"]),
                "mode": int(mode_map[mode_name]),
            }
        lists[list_name] = {
            "bookmarks": existing_bookmarks,
            "showOnWaterfall": bool(list_spec.get("showOnWaterfall", True)),
        }

    merged.setdefault("selectedList", "HK - Aviation (VHHH ATC)")
    return merged


def atomic_write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".freq_mgr_", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=4)
            fh.write("\n")
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def is_sdrpp_running() -> bool:
    res = subprocess.run(["pgrep", "-x", "sdrpp"], capture_output=True, text=True)
    return res.returncode == 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Install All-HK presets into SDR++")
    parser.add_argument("--presets", type=Path, default=DEFAULT_PRESETS)
    parser.add_argument("--config", type=Path, default=DEFAULT_SDRPP_CONFIG)
    parser.add_argument("--sdrpp-app", type=Path, default=DEFAULT_SDRPP_APP)
    args = parser.parse_args()

    mode_map = detect_sdrpp_mode_indices(args.sdrpp_app)
    print(f"Detected SDR++ mode indices from {args.sdrpp_app.name}: {mode_map}")

    hk_presets = json.loads(args.presets.read_text(encoding="utf-8"))

    existing_cfg: dict = {}
    if args.config.exists():
        raw_text = args.config.read_text(encoding="utf-8")
        existing_cfg = json.loads(raw_text)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        backup_path = args.config.with_name(f"{args.config.name}.bak.{stamp}")
        shutil.copy2(args.config, backup_path)
        print(f"Backed up existing SDR++ config to: {backup_path}")
    else:
        print(f"No existing config found at {args.config}; a new file will be created.")

    merged = merge_frequency_manager_config(existing_cfg, hk_presets, mode_map)
    atomic_write_json(args.config, merged)

    # Verify round-trip JSON parse
    verified = json.loads(args.config.read_text(encoding="utf-8"))
    total_lists = len(hk_presets["lists"])
    total_bm = sum(len(v["bookmarks"]) for v in hk_presets["lists"].values())
    print(f"Merged {total_lists} Hong Kong lists ({total_bm} bookmarks) into {args.config}")
    for list_name in hk_presets["lists"]:
        count = len(verified["lists"][list_name]["bookmarks"])
        waterfall = verified["lists"][list_name]["showOnWaterfall"]
        print(f"  - {list_name}: {count} bookmarks (showOnWaterfall={waterfall})")

    if is_sdrpp_running():
        print(
            "\nNOTE: SDR++.app is currently running. Restart SDR++ (or reload Frequency Manager) "
            "for the newly installed Hong Kong lists to appear."
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
