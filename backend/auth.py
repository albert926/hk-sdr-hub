"""Master-password authentication, per-IP rate limiting, and session kick control for Hoster endpoints."""

from __future__ import annotations

import hmac
import os
import secrets
import time
from collections import defaultdict
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from fastapi import HTTPException

from backend.config import REPO_ROOT

PASSWORD_FILE: Path = REPO_ROOT / ".hk_sdr_host_password"
TOKEN_TTL_SECONDS = 24 * 3600
RATE_WINDOW_SECONDS = 60
MAX_FAILURES_PER_WINDOW = 8


def extract_bearer_token(authorization: Optional[str]) -> Optional[str]:
    """Parse an HTTP `Authorization: Bearer <token>` header value."""
    if not authorization:
        return None
    parts = authorization.strip().split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None


class HostAuthManager:
    """In-memory bearer token store backed by a master password (env var or 0600 file)."""

    def __init__(self, password_file: Path = PASSWORD_FILE) -> None:
        self.password_file = password_file
        self._tokens: Dict[str, float] = {}
        self._failures: Dict[str, List[float]] = defaultdict(list)

    def get_master_password(self) -> str:
        env_pw = os.environ.get("HK_SDR_HOST_PASSWORD", "").strip()
        if env_pw:
            return env_pw

        if self.password_file.exists():
            stored = self.password_file.read_text(encoding="utf-8").strip()
            if stored:
                return stored

        generated = secrets.token_urlsafe(12)
        self.password_file.write_text(f"{generated}\n", encoding="utf-8")
        try:
            os.chmod(self.password_file, 0o600)
        except OSError:
            pass
        return generated

    def _prune_expired(self) -> None:
        now = time.time()
        expired = [tok for tok, exp in self._tokens.items() if exp <= now]
        for tok in expired:
            del self._tokens[tok]

    def _check_rate_limit(self, client_ip: str) -> None:
        now = time.time()
        cutoff = now - RATE_WINDOW_SECONDS
        recent = [ts for ts in self._failures.get(client_ip, []) if ts > cutoff]
        self._failures[client_ip] = recent
        if len(recent) >= MAX_FAILURES_PER_WINDOW:
            raise HTTPException(
                status_code=429,
                detail="Too many failed password attempts. Try again in 60 seconds.",
            )

    def login(self, password: str, client_ip: str, kick_others: bool = False) -> Tuple[str, int, int]:
        self._check_rate_limit(client_ip)
        expected = self.get_master_password()
        if not password or not hmac.compare_digest(password.encode("utf-8"), expected.encode("utf-8")):
            self._failures[client_ip].append(time.time())
            raise HTTPException(status_code=401, detail="Invalid Hoster Master Password.")

        self._failures.pop(client_ip, None)
        self._prune_expired()

        if kick_others:
            self._tokens.clear()

        token = secrets.token_urlsafe(32)
        self._tokens[token] = time.time() + TOKEN_TTL_SECONDS
        return token, TOKEN_TTL_SECONDS, len(self._tokens)

    def verify_token(self, token: Optional[str]) -> bool:
        if not token:
            return False
        self._prune_expired()
        exp = self._tokens.get(token)
        return exp is not None and exp > time.time()

    def kick_others(self, keep_token: str) -> int:
        self._prune_expired()
        if keep_token not in self._tokens:
            return 0
        kicked = sum(1 for tok in self._tokens if tok != keep_token)
        keep_exp = self._tokens[keep_token]
        self._tokens = {keep_token: keep_exp}
        return kicked

    def logout(self, token: Optional[str]) -> None:
        if token:
            self._tokens.pop(token, None)

    def active_count(self) -> int:
        self._prune_expired()
        return len(self._tokens)
