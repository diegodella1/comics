#!/usr/bin/env python3
"""Install comics.service and expose comics.diegodella.ar via cloudflared."""

import datetime
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG = Path("/etc/cloudflared/config.yml")
ORIGINCERT = Path("/etc/cloudflared/cert.pem")
TUNNEL_ID = "55ecc138-2b04-4678-b3cf-5460da1aa1ff"
HOSTNAME = "comics.diegodella.ar"
ORIGIN_URL = "http://127.0.0.1:3491"
ENTRY = f"  - hostname: {HOSTNAME}\n    service: {ORIGIN_URL}\n"


def main():
    if os.geteuid() != 0:
        raise SystemExit("Run with sudo: sudo python3 scripts/install_host.py")

    # 1. Ensure data directory exists and install/start systemd service
    data_dir = ROOT / "data"
    for sub in ["files", "covers", "cache", "tmp"]:
        (data_dir / sub).mkdir(parents=True, exist_ok=True)
    shutil.copyfile(ROOT / "comics.service", "/etc/systemd/system/comics.service")
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "enable", "comics.service"], check=True)
    subprocess.run(["systemctl", "restart", "comics.service"], check=True)

    # 2. Verify local health endpoint
    subprocess.run(
        [
            "curl",
            "--retry",
            "10",
            "--retry-connrefused",
            "--retry-delay",
            "1",
            "--fail",
            "--silent",
            "--output",
            "/dev/null",
            f"{ORIGIN_URL}/healthz",
        ],
        check=True,
    )
    print("comics.service active and healthy on", ORIGIN_URL)

    if "--origin-only" in sys.argv:
        return

    # 3. Update cloudflared ingress safely with timestamped backup
    text = CONFIG.read_text()
    if f"hostname: {HOSTNAME}" in text and ENTRY not in text:
        raise SystemExit(f"Existing route for {HOSTNAME} differs; refusing to overwrite")
    if ENTRY not in text:
        if "  - service: http_status:404" not in text:
            raise SystemExit("Tunnel catch-all not found in /etc/cloudflared/config.yml")
        ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        backup = CONFIG.with_name(f"config.yml.pre-comics-{ts}.bak")
        shutil.copy2(CONFIG, backup)
        CONFIG.write_text(
            text.replace("  - service: http_status:404", ENTRY + "  - service: http_status:404", 1)
        )
        try:
            subprocess.run(["cloudflared", "--config", str(CONFIG), "tunnel", "ingress", "validate"], check=True)
            subprocess.run(["systemctl", "restart", "cloudflared.service"], check=True)
            print("Added cloudflared ingress rule and restarted cloudflared.service")
        except Exception:
            shutil.copy2(backup, CONFIG)
            subprocess.run(["systemctl", "restart", "cloudflared.service"], check=False)
            raise
    else:
        print("cloudflared ingress rule already present")

    # 4. Route DNS CNAME for comics.diegodella.ar
    if ORIGINCERT.exists():
        res = subprocess.run(
            [
                "cloudflared",
                "--origincert",
                str(ORIGINCERT),
                "tunnel",
                "route",
                "dns",
                "--overwrite-dns",
                TUNNEL_ID,
                HOSTNAME,
            ],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            print("Warning: DNS route command returned non-zero:", res.stderr.strip(), file=sys.stderr)
        else:
            print(res.stdout.strip() or f"DNS CNAME configured for {HOSTNAME}")
    else:
        print("Warning: /etc/cloudflared/cert.pem not found; configure DNS CNAME manually.")


if __name__ == "__main__":
    main()
