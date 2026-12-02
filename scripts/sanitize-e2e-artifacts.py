#!/usr/bin/env python3
"""Redact sensitive values from Playwright failure diagnostics before upload."""

from __future__ import annotations

import json
import os
import re
import sys
import zipfile
from pathlib import Path
from tempfile import NamedTemporaryFile

ROOT = Path("test-results")
EMAIL = os.environ.get("AIVANTA_E2E_EMAIL", "")
PASSWORD = os.environ.get("AIVANTA_E2E_PASSWORD", "")
OIDC_TOKEN = os.environ.get("VERCEL_TRUSTED_OIDC_TOKEN", "")
SENSITIVE_KEY = re.compile(
    r"(authorization|cookie|set-cookie|password|secret|token|api.?key|credential|"
    r"post.?data|request.?body|response.?body|local.?storage|session.?storage)",
    re.IGNORECASE,
)
HEADER_KEY = re.compile(r"^(headers|request|response|cookies|storage)$", re.IGNORECASE)
QUERY_SECRET = re.compile(r"([?&](?:access_token|refresh_token|token|api_key|key|secret|code|auth)=)[^&#\s]*", re.I)


def redact_text(value: str) -> str:
    if EMAIL:
        value = value.replace(EMAIL, "[REDACTED_EMAIL]")
    if PASSWORD:
        value = value.replace(PASSWORD, "[REDACTED_PASSWORD]")
    if OIDC_TOKEN:
        value = value.replace(OIDC_TOKEN, "[REDACTED_OIDC_TOKEN]")
    value = QUERY_SECRET.sub(r"\1[REDACTED]", value)
    value = re.sub(
        r"(?im)^((?:authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*).*$",
        r"\1[REDACTED]",
        value,
    )
    return value


def redact_json(value):
    if isinstance(value, dict):
        clean = {}
        for key, item in value.items():
            if SENSITIVE_KEY.search(str(key)) or HEADER_KEY.fullmatch(str(key)):
                clean[key] = "[REDACTED]"
            else:
                clean[key] = redact_json(item)
        return clean
    if isinstance(value, list):
        return [redact_json(item) for item in value]
    if isinstance(value, str):
        return redact_text(value)
    return value


def sanitize_text_bytes(data: bytes) -> bytes:
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return data
    if not text.strip():
        return data
    if ".trace" in current_name or current_name.endswith(".json") or current_name.endswith(".jsonl"):
        lines = []
        for line in text.splitlines():
            try:
                lines.append(json.dumps(redact_json(json.loads(line)), separators=(",", ":")))
            except json.JSONDecodeError:
                lines.append(redact_text(line))
        return ("\n".join(lines) + ("\n" if text.endswith("\n") else "")).encode("utf-8")
    return redact_text(text).encode("utf-8")


def sanitize_zip(path: Path) -> None:
    global current_name
    with NamedTemporaryFile(dir=path.parent, suffix=".zip", delete=False) as tmp:
        temp_path = Path(tmp.name)
    try:
        with zipfile.ZipFile(path, "r") as source, zipfile.ZipFile(temp_path, "w", zipfile.ZIP_DEFLATED) as target:
            for info in source.infolist():
                payload = source.read(info.filename)
                current_name = info.filename
                if not info.is_dir():
                    payload = sanitize_text_bytes(payload)
                target.writestr(info, payload)
        temp_path.replace(path)
    finally:
        if temp_path.exists():
            temp_path.unlink()


def contains_secret(data: bytes) -> bool:
    return bool((EMAIL and EMAIL.encode() in data) or (PASSWORD and PASSWORD.encode() in data) or (OIDC_TOKEN and OIDC_TOKEN.encode() in data))


def main() -> int:
    if not ROOT.exists():
        print("No test-results directory was produced; refusing to upload missing diagnostics.")
        return 1
    global current_name
    processed = 0
    for path in ROOT.rglob("*"):
        if not path.is_file():
            continue
        current_name = path.name
        if path.suffix.lower() == ".zip":
            sanitize_zip(path)
        elif path.suffix.lower() in {".md", ".txt", ".json", ".jsonl", ".trace", ".html", ".log"}:
            path.write_bytes(sanitize_text_bytes(path.read_bytes()))
        processed += 1
    for path in ROOT.rglob("*"):
        if not path.is_file():
            continue
        if path.suffix.lower() == ".zip":
            with zipfile.ZipFile(path, "r") as archive:
                for entry in archive.infolist():
                    if not entry.is_dir() and contains_secret(archive.read(entry.filename)):
                        print("Sensitive value remained inside a trace archive; upload is blocked.")
                        return 1
        elif contains_secret(path.read_bytes()):
            print("Sensitive value remained in an artifact file; upload is blocked.")
            return 1
    print(f"Sanitized {processed} Playwright diagnostic files.")
    return 0


if __name__ == "__main__":
    current_name = ""
    sys.exit(main())
