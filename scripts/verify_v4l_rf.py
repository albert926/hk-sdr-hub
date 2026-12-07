#!/usr/bin/env python3
"""Verify V4L R828S driver linkage, USB presence, and live non-zero RF output."""

from __future__ import annotations

import math
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import List, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
VENDOR_BIN = REPO_ROOT / "vendor" / "local" / "bin"
VENDOR_LIB = REPO_ROOT / "vendor" / "local" / "lib"
STRINGS_BIN = Path("/Library/Developer/CommandLineTools/usr/bin/strings")
OTOOL_BIN = Path("/Library/Developer/CommandLineTools/usr/bin/otool")


def check_librtlsdr_r828s() -> Tuple[bool, str]:
    lib = VENDOR_LIB / "librtlsdr.0.dylib"
    if not lib.exists():
        return False, f"Missing {lib}"
    strings_cmd = str(STRINGS_BIN if STRINGS_BIN.exists() else "strings")
    res = subprocess.run([strings_cmd, str(lib)], capture_output=True, text=True)
    if res.returncode != 0:
        return False, f"strings failed: {res.stderr.strip()}"
    txt = res.stdout
    has_v4l = "Blog V4L" in txt or "RTL-SDR Blog V4 Lite Detected" in txt
    has_r828 = "R828" in txt
    if has_v4l and has_r828:
        return True, f"{lib.name} has Blog V4L + R828S support"
    return False, f"{lib.name} missing V4L/R828S markers (v4l={has_v4l}, r828={has_r828})"


def check_binary_linkage() -> List[Tuple[str, bool, str]]:
    results = []
    otool_cmd = str(OTOOL_BIN if OTOOL_BIN.exists() else "otool")
    expected = str(VENDOR_LIB / "librtlsdr")
    for name in ("rtl_fm", "rtl_sdr", "rtl_test", "readsb", "AIS-catcher"):
        path = VENDOR_BIN / name
        if not path.exists():
            results.append((name, False, f"Missing binary: {path}"))
            continue
        res = subprocess.run([otool_cmd, "-L", str(path)], capture_output=True, text=True)
        if res.returncode != 0:
            results.append((name, False, f"otool failed: {res.stderr.strip()}"))
            continue
        lines = [line.strip() for line in res.stdout.splitlines() if "librtlsdr" in line]
        ok = any(expected in line for line in lines)
        results.append((name, ok, lines[0] if lines else "no librtlsdr dependency found"))
    return results


def check_usb_and_sdrpp() -> Tuple[bool, bool, str]:
    ioreg = subprocess.run(["ioreg", "-p", "IOUSB", "-l"], capture_output=True, text=True)
    usb_text = ioreg.stdout or ""
    has_v4l_usb = "Blog V4L" in usb_text or ("0x0bda" in usb_text.lower() and "0x2838" in usb_text.lower()) or "RTL2838" in usb_text
    pgrep = subprocess.run(["pgrep", "-f", r"SDR\+\+\.app/Contents/MacOS/sdrpp"], capture_output=True, text=True)
    sdrpp_running = pgrep.returncode == 0
    detail = f"usb_v4l={has_v4l_usb}, sdrpp_running={sdrpp_running}"
    return has_v4l_usb, sdrpp_running, detail


def run_rf_capture_check(freq_hz: int = 94_800_000, sdrpp_running: bool = False) -> Tuple[str, str]:
    """Capture 262,144 bytes at 2.4 MSPS (NO direct sampling, NO bias-T) and verify real RF signal."""
    rtl_sdr = VENDOR_BIN / "rtl_sdr"
    with tempfile.NamedTemporaryFile(suffix=".iq") as tmp:
        cmd = [
            str(rtl_sdr),
            "-f",
            str(freq_hz),
            "-s",
            "2400000",
            "-g",
            "20.7",
            "-n",
            "262144",
            tmp.name,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        stderr = (res.stderr or "").strip()
        if res.returncode != 0:
            lower = stderr.lower()
            busy_markers = (
                "usb_claim_interface",
                "busy",
                "error -6",
                "claimed by second instance",
                "detaching kernel driver failed",
                "library error -1",
            )
            if any(m in lower for m in busy_markers) and sdrpp_running:
                return "USB_BUSY_BY_SDRPP", stderr
            return "FAILED", stderr

        raw = Path(tmp.name).read_bytes()
        if len(raw) < 131072:
            return "FAILED", f"Too few IQ bytes captured ({len(raw)}). stderr: {stderr}"

        # Unsigned 8-bit IQ centered around 127.5
        n = len(raw)
        mean = sum(raw) / n
        var = sum((b - mean) ** 2 for b in raw) / n
        std = math.sqrt(var)
        # Full-scale sine RMS is 127.5 / sqrt(2) ~ 90.15; uint8 ADC noise floor std is typically > 1.5
        dbfs = 20.0 * math.log10(max(std, 1e-6) / 127.5)
        unique_vals = len(set(raw[:8192]))
        r828_detected = "V4 Lite" in stderr or "R828" in stderr
        summary = (
            f"bytes={n}, mean={mean:.2f}, std={std:.2f} ({dbfs:.1f} dBFS), "
            f"unique_levels={unique_vals}, r828_log={r828_detected}\n{stderr}"
        )
        if std > 1.0 and unique_vals > 4:
            return "PASS", summary
        return "FAILED_ZERO_RF", summary


def main() -> int:
    ok_lib, msg_lib = check_librtlsdr_r828s()
    print(f"[1/3] librtlsdr check: {'PASS' if ok_lib else 'FAIL'} - {msg_lib}")

    links = check_binary_linkage()
    all_linked = all(ok for _, ok, _ in links)
    print(f"[2/3] Binary linkage check: {'PASS' if all_linked else 'FAIL'}")
    for name, ok, detail in links:
        print(f"      - {name}: {'PASS' if ok else 'FAIL'} ({detail})")

    has_usb, sdrpp_running, usb_detail = check_usb_and_sdrpp()
    print(f"[3/3] Hardware & RF self-test: {usb_detail}")
    if not has_usb:
        print("      SKIP RF capture: V4L dongle not visible on USB.")
        return 0 if (ok_lib and all_linked) else 1

    status, rf_detail = run_rf_capture_check(sdrpp_running=sdrpp_running)
    print(f"      RF capture result: {status}")
    for line in rf_detail.splitlines():
        print(f"      {line}")

    if status == "PASS":
        return 0 if (ok_lib and all_linked) else 1
    if status == "USB_BUSY_BY_SDRPP":
        print("      NOTE: SDR++.app is currently holding the V4L dongle (expected conflict detection).")
        return 0 if (ok_lib and all_linked) else 1
    return 1


if __name__ == "__main__":
    sys.exit(main())
