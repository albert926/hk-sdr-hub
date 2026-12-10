"""Pure-Python standard-library AES-256-GCM for esubghz_chat decryption and testing."""

from __future__ import annotations

import hashlib
import hmac
from typing import Optional, Tuple

_SBOX = (
    0x63, 0x7C, 0x77, 0x7B, 0xF2, 0x6B, 0x6F, 0xC5, 0x30, 0x01, 0x67, 0x2B, 0xFE, 0xD7, 0xAB, 0x76,
    0xCA, 0x82, 0xC9, 0x7D, 0xFA, 0x59, 0x47, 0xF0, 0xAD, 0xD4, 0xA2, 0xAF, 0x9C, 0xA4, 0x72, 0xC0,
    0xB7, 0xFD, 0x93, 0x26, 0x36, 0x3F, 0xF7, 0xCC, 0x34, 0xA5, 0xE5, 0xF1, 0x71, 0xD8, 0x31, 0x15,
    0x04, 0xC7, 0x23, 0xC3, 0x18, 0x96, 0x05, 0x9A, 0x07, 0x12, 0x80, 0xE2, 0xEB, 0x27, 0xB2, 0x75,
    0x09, 0x83, 0x2C, 0x1A, 0x1B, 0x6E, 0x5A, 0xA0, 0x52, 0x3B, 0xD6, 0xB3, 0x29, 0xE3, 0x2F, 0x84,
    0x53, 0xD1, 0x00, 0xED, 0x20, 0xFC, 0xB1, 0x5B, 0x6A, 0xCB, 0xBE, 0x39, 0x4A, 0x4C, 0x58, 0xCF,
    0xD0, 0xEF, 0xAA, 0xFB, 0x43, 0x4D, 0x33, 0x85, 0x45, 0xF9, 0x02, 0x7F, 0x50, 0x3C, 0x9F, 0xA8,
    0x51, 0xA3, 0x40, 0x8F, 0x92, 0x9D, 0x38, 0xF5, 0xBC, 0xB6, 0xDA, 0x21, 0x10, 0xFF, 0xF3, 0xD2,
    0xCD, 0x0C, 0x13, 0xEC, 0x5F, 0x97, 0x44, 0x17, 0xC4, 0xA7, 0x7E, 0x3D, 0x64, 0x5D, 0x19, 0x73,
    0x60, 0x81, 0x4F, 0xDC, 0x22, 0x2A, 0x90, 0x88, 0x46, 0xEE, 0xB8, 0x14, 0xDE, 0x5E, 0x0B, 0xDB,
    0xE0, 0x32, 0x3A, 0x0A, 0x49, 0x06, 0x24, 0x5C, 0xC2, 0xD3, 0xAC, 0x62, 0x91, 0x95, 0xE4, 0x79,
    0xE7, 0xC8, 0x37, 0x6D, 0x8D, 0xD5, 0x4E, 0xA9, 0x6C, 0x56, 0xF4, 0xEA, 0x65, 0x7A, 0xAE, 0x08,
    0xBA, 0x78, 0x25, 0x2E, 0x1C, 0xA6, 0xB4, 0xC6, 0xE8, 0xDD, 0x74, 0x1F, 0x4B, 0xBD, 0x8B, 0x8A,
    0x70, 0x3E, 0xB5, 0x66, 0x48, 0x03, 0xF6, 0x0E, 0x61, 0x35, 0x57, 0xB9, 0x86, 0xC1, 0x1D, 0x9E,
    0xE1, 0xF8, 0x98, 0x11, 0x69, 0xD9, 0x8E, 0x94, 0x9B, 0x1E, 0x87, 0xE9, 0xCE, 0x55, 0x28, 0xDF,
    0x8C, 0xA1, 0x89, 0x0D, 0xBF, 0xE6, 0x42, 0x68, 0x41, 0x99, 0x2D, 0x0F, 0xB0, 0x54, 0xBB, 0x16,
)

_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40)

_GF128_R = 0xE1 << 120


def _xtime(a: int) -> int:
    return ((a << 1) ^ 0x1B) & 0xFF if (a & 0x80) else (a << 1)


def _expand_key_256(key: bytes) -> list[list[int]]:
    if len(key) != 32:
        raise ValueError("AES-256 key must be exactly 32 bytes")
    words: list[list[int]] = [[key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]] for i in range(8)]
    for i in range(8, 60):
        temp = list(words[i - 1])
        if i % 8 == 0:
            temp = [_SBOX[temp[1]] ^ _RCON[(i // 8) - 1], _SBOX[temp[2]], _SBOX[temp[3]], _SBOX[temp[0]]]
        elif i % 8 == 4:
            temp = [_SBOX[b] for b in temp]
        prev = words[i - 8]
        words.append([prev[j] ^ temp[j] for j in range(4)])

    round_keys: list[list[int]] = []
    for r in range(15):
        rk: list[int] = []
        for c in range(4):
            rk.extend(words[4 * r + c])
        round_keys.append(rk)
    return round_keys


def _aes256_encrypt_block_rk(round_keys: list[list[int]], block: bytes) -> bytes:
    if len(block) != 16:
        raise ValueError("AES block must be 16 bytes")
    s = [block[i] ^ round_keys[0][i] for i in range(16)]

    for rnd in range(1, 15):
        # SubBytes + ShiftRows (column-major state: s[r + 4*c])
        t0, t1, t2, t3 = _SBOX[s[0]], _SBOX[s[5]], _SBOX[s[10]], _SBOX[s[15]]
        t4, t5, t6, t7 = _SBOX[s[4]], _SBOX[s[9]], _SBOX[s[14]], _SBOX[s[3]]
        t8, t9, t10, t11 = _SBOX[s[8]], _SBOX[s[13]], _SBOX[s[2]], _SBOX[s[7]]
        t12, t13, t14, t15 = _SBOX[s[12]], _SBOX[s[1]], _SBOX[s[6]], _SBOX[s[11]]

        if rnd < 14:
            rk = round_keys[rnd]
            cols = ((t0, t1, t2, t3), (t4, t5, t6, t7), (t8, t9, t10, t11), (t12, t13, t14, t15))
            out: list[int] = []
            for idx, (a0, a1, a2, a3) in enumerate(cols):
                base = idx * 4
                xor_all = a0 ^ a1 ^ a2 ^ a3
                out.append(a0 ^ xor_all ^ _xtime(a0 ^ a1) ^ rk[base])
                out.append(a1 ^ xor_all ^ _xtime(a1 ^ a2) ^ rk[base + 1])
                out.append(a2 ^ xor_all ^ _xtime(a2 ^ a3) ^ rk[base + 2])
                out.append(a3 ^ xor_all ^ _xtime(a3 ^ a0) ^ rk[base + 3])
            s = out
        else:
            rk = round_keys[14]
            s = [
                t0 ^ rk[0], t1 ^ rk[1], t2 ^ rk[2], t3 ^ rk[3],
                t4 ^ rk[4], t5 ^ rk[5], t6 ^ rk[6], t7 ^ rk[7],
                t8 ^ rk[8], t9 ^ rk[9], t10 ^ rk[10], t11 ^ rk[11],
                t12 ^ rk[12], t13 ^ rk[13], t14 ^ rk[14], t15 ^ rk[15],
            ]

    return bytes(s)


def aes256_encrypt_block(key: bytes, block: bytes) -> bytes:
    """Encrypt a single 16-byte block using AES-256."""
    return _aes256_encrypt_block_rk(_expand_key_256(key), block)


def _gf128_mul(x: int, y: int) -> int:
    z = 0
    v = y
    for i in range(127, -1, -1):
        if (x >> i) & 1:
            z ^= v
        if v & 1:
            v = (v >> 1) ^ _GF128_R
        else:
            v >>= 1
    return z


def ghash(h_int: int, aad: bytes, ciphertext: bytes) -> bytes:
    """Compute NIST SP 800-38D GHASH(H, A, C) returning 16 bytes."""
    acc = 0

    def _update(data: bytes) -> None:
        nonlocal acc
        for off in range(0, len(data), 16):
            chunk = data[off : off + 16]
            if len(chunk) < 16:
                chunk = chunk + b"\x00" * (16 - len(chunk))
            acc ^= int.from_bytes(chunk, "big")
            acc = _gf128_mul(acc, h_int)

    _update(aad)
    _update(ciphertext)
    len_block = ((len(aad) * 8) << 64) | (len(ciphertext) * 8)
    acc ^= len_block
    acc = _gf128_mul(acc, h_int)
    return acc.to_bytes(16, "big")


def _inc32(counter_block: bytes) -> bytes:
    prefix = counter_block[:12]
    ctr = (int.from_bytes(counter_block[12:], "big") + 1) & 0xFFFFFFFF
    return prefix + ctr.to_bytes(4, "big")


def _gcm_j0(h_int: int, iv: bytes) -> bytes:
    if len(iv) == 12:
        return iv + b"\x00\x00\x00\x01"
    return ghash(h_int, b"", iv)


def _gctr(round_keys: list[list[int]], icb: bytes, data: bytes) -> bytes:
    if not data:
        return b""
    out = bytearray(len(data))
    cb = icb
    for off in range(0, len(data), 16):
        keystream = _aes256_encrypt_block_rk(round_keys, cb)
        chunk = data[off : off + 16]
        for i, b in enumerate(chunk):
            out[off + i] = b ^ keystream[i]
        cb = _inc32(cb)
    return bytes(out)


def aes256_gcm_encrypt(
    key: bytes,
    iv: bytes,
    plaintext: bytes,
    aad: bytes = b"",
) -> Tuple[bytes, bytes]:
    """Encrypt plaintext with AES-256-GCM and return (ciphertext, tag16)."""
    if not iv:
        raise ValueError("IV must be non-empty")
    rk = _expand_key_256(key)
    h_int = int.from_bytes(_aes256_encrypt_block_rk(rk, b"\x00" * 16), "big")
    j0 = _gcm_j0(h_int, iv)
    ciphertext = _gctr(rk, _inc32(j0), plaintext)
    s_bytes = ghash(h_int, aad, ciphertext)
    tag = _gctr(rk, j0, s_bytes)
    return ciphertext, tag


def aes256_gcm_decrypt(
    key: bytes,
    iv: bytes,
    ciphertext: bytes,
    tag: bytes,
    aad: bytes = b"",
) -> Optional[bytes]:
    """Verify AES-256-GCM tag in constant time and return plaintext or None on failure."""
    if len(key) != 32 or not iv or len(tag) != 16:
        return None
    rk = _expand_key_256(key)
    h_int = int.from_bytes(_aes256_encrypt_block_rk(rk, b"\x00" * 16), "big")
    j0 = _gcm_j0(h_int, iv)
    s_bytes = ghash(h_int, aad, ciphertext)
    expected_tag = _gctr(rk, j0, s_bytes)
    if not hmac.compare_digest(expected_tag, tag):
        return None
    return _gctr(rk, _inc32(j0), ciphertext)


def derive_esubghz_key(mode: str, secret: str) -> Optional[bytes]:
    """Derive 32-byte AES-256 key for esubghz_chat from password or hex string."""
    norm = (mode or "none").strip().lower()
    cleaned = (secret or "").strip()
    if norm == "none" or not cleaned:
        return None
    if norm == "password":
        return hashlib.sha256(secret.encode("utf-8")).digest()
    if norm == "hex":
        compact = cleaned.replace(" ", "").replace(":", "").replace("-", "")
        if len(compact) != 64:
            raise ValueError("Hex key must be 64 hexadecimal characters (32 bytes / 256 bits).")
        try:
            raw = bytes.fromhex(compact)
        except ValueError as exc:
            raise ValueError("Hex key contains non-hexadecimal characters.") from exc
        if len(raw) != 32:
            raise ValueError("Hex key must decode to 32 bytes.")
        return raw
    raise ValueError(f"Unsupported encryption mode: {mode}")
