#!/usr/bin/env python3
"""Deploy the ParetoFront Worker to Cloudflare and attach custom domains.

Credentials come from ~/.config/paretofront/cloudflare.env (KEY=VALUE)
and/or the environment variables CLOUDFLARE_API_TOKEN and
CLOUDFLARE_ACCOUNT_ID (environment takes precedence). Secret values are
never printed.
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
API_BASE = "https://api.cloudflare.com/client/v4"
DEFAULT_ENV_FILE = "~/.config/paretofront/cloudflare.env"
DEFAULT_DOMAINS = "paretofront.net,www.paretofront.net"


def read_env_file(path: Path) -> dict:
    values = {}
    if not path.exists():
        return values
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if key:
            values[key] = value
    return values


def load_credentials(env_file: Path) -> dict:
    values = read_env_file(env_file)
    for key in (
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
        "CLOUDFLARE_ZONE_ID",
    ):
        env_value = os.environ.get(key)
        if env_value:
            values[key] = env_value
    return values


def format_errors(payload) -> str:
    errors = []
    if isinstance(payload, dict):
        for err in payload.get("errors") or []:
            if isinstance(err, dict):
                code = err.get("code")
                message = err.get("message", "")
                errors.append(f"[{code}] {message}".strip())
            else:
                errors.append(str(err))
    if errors:
        return "; ".join(errors)
    return json.dumps(payload)[:1000] if payload else "unknown error"


def api_request(method, url, token, body=None, content_type=None):
    """Return (parsed_json_or_None, http_status). Never raises on HTTP errors."""
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
    }
    if content_type:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            status = resp.status
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        status = exc.code
    except urllib.error.URLError as exc:
        raise RuntimeError(f"request to {url} failed: {exc.reason}") from exc
    if not raw.strip():
        payload = {}
    else:
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            payload = {"success": False, "errors": [{"message": raw[:1000]}]}
    return payload, status


def build_multipart(metadata: dict, worker_bytes: bytes):
    boundary = "paretofront-" + uuid.uuid4().hex
    metadata_json = json.dumps(metadata).encode("utf-8")
    parts = []
    parts.append(
        (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="metadata"\r\n'
            "Content-Type: application/json\r\n"
            "\r\n"
        ).encode("utf-8")
        + metadata_json
        + b"\r\n"
    )
    parts.append(
        (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="worker.js"; filename="worker.js"\r\n'
            "Content-Type: application/javascript+module\r\n"
            "\r\n"
        ).encode("utf-8")
        + worker_bytes
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)
    content_type = f"multipart/form-data; boundary={boundary}"
    return body, content_type


def resolve_zone_id(credentials, token, domains):
    zone_id = credentials.get("CLOUDFLARE_ZONE_ID")
    if zone_id:
        return zone_id, None
    zone_name = None
    for host in domains:
        candidate = host.removeprefix("www.")
        zone_name = candidate
        break
    if not zone_name:
        return None, "no domains configured to derive a zone name from"
    query = urllib.parse.urlencode({"name": zone_name})
    url = f"{API_BASE}/zones?{query}"
    payload, status = api_request("GET", url, token)
    if not payload.get("success"):
        return None, f"zone lookup for {zone_name} failed (HTTP {status}): {format_errors(payload)}"
    result = payload.get("result") or []
    if not result:
        return None, (
            f"no Cloudflare zone found for {zone_name!r}; add the domain to "
            "Cloudflare first (or set CLOUDFLARE_ZONE_ID)"
        )
    return result[0].get("id"), None


def remove_conflicting_dns_records(token, zone_id, host):
    """Delete A/AAAA/CNAME records at host so a Workers custom domain can own it.

    Leaves TXT/MX and unrelated record types untouched. Returns (removed, error).
    """
    query = urllib.parse.urlencode({"name": host, "per_page": 100})
    url = f"{API_BASE}/zones/{zone_id}/dns_records?{query}"
    payload, status = api_request("GET", url, token)
    if not payload.get("success"):
        return 0, f"DNS lookup for {host} failed (HTTP {status}): {format_errors(payload)}"
    removed = 0
    for record in payload.get("result") or []:
        if record.get("type") not in ("A", "AAAA", "CNAME"):
            continue
        record_id = record.get("id")
        delete_url = f"{API_BASE}/zones/{zone_id}/dns_records/{record_id}"
        del_payload, del_status = api_request("DELETE", delete_url, token)
        if not del_payload.get("success"):
            return removed, (
                f"could not delete conflicting {record.get('type')} record for {host} "
                f"(HTTP {del_status}): {format_errors(del_payload)}"
            )
        removed += 1
        print(
            f"removed conflicting DNS record: {record.get('type')} {host} -> "
            f"{record.get('content')}"
        )
    return removed, None


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Upload the ParetoFront Worker to Cloudflare and attach custom domains."
    )
    parser.add_argument(
        "--worker",
        default="dist/worker.js",
        help="Path to the built worker bundle (default: dist/worker.js)",
    )
    parser.add_argument(
        "--script",
        default="paretofront",
        help="Cloudflare Worker script name (default: paretofront)",
    )
    parser.add_argument(
        "--env-file",
        default=DEFAULT_ENV_FILE,
        help=f"Credentials env file (default: {DEFAULT_ENV_FILE})",
    )
    parser.add_argument(
        "--no-domains",
        action="store_true",
        help="Only upload the Worker; skip attaching custom domains",
    )
    parser.add_argument(
        "--domains",
        default=DEFAULT_DOMAINS,
        help=f"Comma-separated hostnames to attach (default: {DEFAULT_DOMAINS})",
    )
    args = parser.parse_args()

    env_file = Path(args.env_file).expanduser()
    credentials = load_credentials(env_file)
    token = credentials.get("CLOUDFLARE_API_TOKEN")
    account_id = credentials.get("CLOUDFLARE_ACCOUNT_ID")

    problems = []
    if not token:
        problems.append(
            "CLOUDFLARE_API_TOKEN is not set. Set it in the environment or in "
            f"{env_file} (KEY=VALUE)."
        )
    if not account_id:
        problems.append(
            "CLOUDFLARE_ACCOUNT_ID is not set. Set it in the environment or in "
            f"{env_file} (KEY=VALUE)."
        )

    worker_path = Path(args.worker)
    if not worker_path.is_absolute():
        worker_path = ROOT / worker_path
    if not worker_path.exists():
        problems.append(
            f"worker bundle not found: {worker_path}. Build it first with "
            "`python3 scripts/build_worker.py`."
        )

    if problems:
        print("error: cannot deploy:", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        return 1

    domains = [d.strip() for d in args.domains.split(",") if d.strip()]

    # --- Upload Worker -------------------------------------------------
    worker_bytes = worker_path.read_bytes()
    metadata = {
        "main_module": "worker.js",
        "compatibility_date": "2026-12-01",
    }
    body, content_type = build_multipart(metadata, worker_bytes)
    upload_url = (
        f"{API_BASE}/accounts/{account_id}/workers/scripts/{args.script}"
    )
    print(f"uploading {worker_path} ({len(worker_bytes)} bytes) as '{args.script}'...")
    payload, status = api_request("PUT", upload_url, token, body=body, content_type=content_type)
    if not payload.get("success"):
        print(
            f"error: worker upload failed (HTTP {status}): {format_errors(payload)}",
            file=sys.stderr,
        )
        return 1

    result = payload.get("result") or {}
    print("worker uploaded successfully:")
    if result.get("id"):
        print(f"  id: {result['id']}")
    if result.get("modified_on"):
        print(f"  modified_on: {result['modified_on']}")

    # --- Attach custom domains ----------------------------------------
    domain_failures = []
    if not args.no_domains and domains:
        zone_id, zone_error = resolve_zone_id(credentials, token, domains)
        if zone_error:
            domain_failures.append(zone_error)
        else:
            domains_url = f"{API_BASE}/accounts/{account_id}/workers/domains"
            list_payload, list_status = api_request("GET", domains_url, token)
            attached_hosts = set()
            if list_payload.get("success"):
                attached_hosts = {
                    item.get("hostname")
                    for item in list_payload.get("result") or []
                    if item.get("hostname")
                }
            elif list_status not in (401, 403):
                print(
                    "warning: could not list existing Worker domains: "
                    f"{format_errors(list_payload)}",
                    file=sys.stderr,
                )
            for host in domains:
                if host not in attached_hosts:
                    _removed, dns_error = remove_conflicting_dns_records(token, zone_id, host)
                    if dns_error:
                        domain_failures.append(dns_error)
                        print(f"error: {dns_error}", file=sys.stderr)
                        continue
                host_body = json.dumps(
                    {
                        "environment": "production",
                        "hostname": host,
                        "service": args.script,
                        "zone_id": zone_id,
                    }
                ).encode("utf-8")
                host_payload, host_status = api_request(
                    "PUT",
                    domains_url,
                    token,
                    body=host_body,
                    content_type="application/json",
                )
                if host_payload.get("success"):
                    print(f"attached domain: {host}")
                else:
                    detail = format_errors(host_payload)
                    domain_failures.append(
                        f"{host} (HTTP {host_status}): {detail}"
                    )
                    print(
                        f"warning: failed to attach domain {host}: {detail}",
                        file=sys.stderr,
                    )
                    print(
                        "  (the DNS zone may not be active at Cloudflare, or the "
                        "hostname still has conflicting DNS records such as TXT); "
                        "the Worker upload itself succeeded",
                        file=sys.stderr,
                    )

    # --- Summary -------------------------------------------------------
    print("summary:")
    print(f"  worker: {args.script} (account {account_id})")
    print(f"  API: {API_BASE}/accounts/{account_id}/workers/scripts/{args.script}")
    for host in domains:
        print(f"  site: https://{host}/")
    print("  health: https://paretofront.net/api/v1/health")
    print("  mcp: https://paretofront.net/mcp")

    if domain_failures:
        print("error: worker uploaded, but domain attach failed:", file=sys.stderr)
        for failure in domain_failures:
            print(f"  - {failure}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
