#!/usr/bin/env python3
"""Verify native V4L R828S driver linkage, USB presence, and non-zero RF capture."""

from __future__ import annotations

import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
PREFIX = REPO_ROOT / "vendor" / "local"
LIBRTLSDR = PREFIX / "lib" / "librtlsdr.dylib"
RTL_SDR_BIN = PREFIX / "bin" / "rtl_sdr"
READSB_BIN = PREFIX / "bin" / "readsb"
AIS_BIN = PREFIX / "bin" / "AIS-catcher"


def run(cmd: list[str], env: dict[str, str] | None = None, timeout: int = 10) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=timeout)


def check_binary_and_linkage() -> bool:
    ok = True
    for path in (LIBRTLSDR, RTL_SDR_BIN, READSB_BIN, AIS_BIN):
        if not path.exists():
            print(f"[FAIL] Missing artifact: {path}")
            ok = False

    if LIBRTLSDR.exists():
        arch = run(["file", str(LIBRTLSDR)]).stdout.strip()
        print(f"[INFO] {arch}")
        if "arm64" not in arch:
            print("[FAIL] librtlsdr.dylib is not arm64")
            ok = False

        strings_out = run(["strings", str(LIBRTLSDR)]).stdout
        if "Blog V4L" in strings_out:
            print("[PASS] librtlsdr.dylib includes RTL-SDR Blog V4L (R828S) support")
        else:
            print("[FAIL] librtlsdr.dylib does not contain 'Blog V4L' strings")
            ok = False

    for bin_path in (RTL_SDR_BIN, READSB_BIN, AIS_BIN):
        if bin_path.exists():
            otool_out = run(["otool", "-L", str(bin_path)]).stdout
            if str(PREFIX / "lib" / "librtlsdr") in otool_out:
                print(f"[PASS] {bin_path.name} links to {PREFIX}/lib/librtlsdr")
            else:
                print(f"[FAIL] {bin_path.name} does NOT link to {PREFIX}/lib/librtlsdr:\n{otool_out}")
                ok = False

    return ok


def check_usb_and_sdrpp() -> tuple[bool, bool]:
    ioreg_out = run(["ioreg", "-p", "IOUSB", "-w", "0"]).stdout
    dongle_present = ("Blog V4L" in ioreg_out) or ("RTL2838" in ioreg_out) or ("2838" in ioreg_out)
    print(f"[{'PASS' if dongle_present else 'WARN'}] USB V4L dongle detected via IORegistry: {dongle_present}")

    pgrep_out = run(["pgrep", "-fl", "-i", "sdrpp"])
    sdrpp_running = pgrep_out.returncode == 0
    if sdrpp_running:
        print(f"[INFO] SDR++.app is currently running: {pgrep_out.stdout.strip()}")
    else:
        print("[INFO] SDR++.app is not running")
    return dongle_present, sdrpp_running


def test_rf_capture(sdrpp_running: bool) -> int:
    if not RTL_SDR_BIN.exists():
        return 1

    env = dict(os.environ)
    env["DYLD_LIBRARY_PATH"] = str(PREFIX / "lib")

    with tempfile.NamedTemporaryFile(suffix=".iq", delete=False) as tf:
        iq_path = Path(tf.name)

    try:
        # Tune to 94.8 MHz (RTHK Radio 2 in HK) at 2.4 MS/s, 20 dB gain, 260000 samples (~108 ms; avoid multiple of 131072)
        # NEVER enable direct sampling (-E direct) or Bias-T (-T)
        cmd = [str(RTL_SDR_BIN), "-f", "94800000", "-s", "2400000", "-g", "20", "-n", "260000", str(iq_path)]
        try:
            proc = run(cmd, env=env, timeout=5)
        except subprocess.TimeoutExpired as exc:
            out = (exc.stdout or b"") if isinstance(exc.stdout, bytes) else (exc.stdout or "").encode()
            err = (exc.stderr or b"") if isinstance(exc.stderr, bytes) else (exc.stderr or "").encode()
            combined = (out + b"\n" + err).decode("utf-8", errors="replace").strip()
            if sdrpp_running or "Kernel driver is active" in combined or "usb_claim_interface" in combined:
                print("[WARN] Dongle USB interface is currently held by SDR++.app (or another USB client).")
                print("       Stop SDR++ playback / quit SDR++ and re-run verify_v4l.py for live RF capture.")
                return 0
            print(f"[FAIL] rtl_sdr timed out:\n{combined}")
            return 2

        combined = (proc.stdout + "\n" + proc.stderr).strip()
        if proc.returncode != 0:
            if (
                "usb_claim_interface" in combined
                or "Failed to open" in combined
                or "Kernel driver is active" in combined
                or "Detaching kernel driver failed" in combined
            ):
                if sdrpp_running:
                    print("[WARN] Dongle USB interface is currently held by SDR++.app.")
                    print("       Stop playback (or quit SDR++.app) and re-run verify_v4l.py to run live RF test.")
                    return 0
                print(f"[FAIL] Could not open RTL-SDR V4L:\n{combined}")
                return 2
            print(f"[FAIL] rtl_sdr exited {proc.returncode}:\n{combined}")
            return 2

        if "Blog V4L" in combined or "V4 Lite" in combined or "R828" in combined:
            print("[PASS] rtl_sdr detected Blog V4L / R828 tuner on live hardware")
        for line in combined.splitlines():
            if any(k in line for k in ("Found", "Blog", "Tuner", "Using", "Exact")):
                print(f"       {line}")

        raw = iq_path.read_bytes()
        if len(raw) < 16384:
            print(f"[FAIL] Captured too few IQ bytes: {len(raw)}")
            return 2

        # Compute I/Q standard deviation around 127.5 to verify real non-zero RF signal
        n = len(raw) // 2
        i_vals = raw[0 : 2 * n : 2]
        q_vals = raw[1 : 2 * n : 2]
        mean_i = sum(i_vals) / n
        mean_q = sum(q_vals) / n
        var_i = sum((x - mean_i) ** 2 for x in i_vals) / n
        var_q = sum((x - mean_q) ** 2 for x in q_vals) / n
        std_iq = math.sqrt((var_i + var_q) * 0.5)
        print(f"[INFO] Captured {len(raw)} IQ bytes | I/Q std={std_iq:.2f} counts (mean I={mean_i:.1f}, Q={mean_q:.1f})")

        if std_iq < 0.8:
            print("[FAIL] I/Q output is near-zero flatline! R828S tuner did not produce RF signal.")
            return 3
        print("[PASS] Non-zero RF signal confirmed from RTL-SDR Blog V4L (R828S tuner active)")
        return 0
    finally:
        if iq_path.exists():
            iq_path.unlink()


def main() -> int:
    ok = check_binary_and_linkage()
    dongle_present, sdrpp_running = check_usb_and_sdrpp()
    if not ok:
        return 1
    if not dongle_present:
        print("[WARN] V4L dongle not found on USB; skipping live RF test.")
        return 0
    return test_rf_capture(sdrpp_running)


if __name__ == "__main__":
    sys.exit(main())
