#!/usr/bin/env python3
"""
WoW: Forever Cloud Auto-Flipper (EU / Normal PvE / Allianz -> Ruleset 2, House 111)
Keine externen Pakete noetig (Python 3.10+ Standardbibliothek).
Abwaertskompatibel mit bestehenden wow_forever.db Datenbanken.
"""

import base64
import gzip
import json
import os
import sqlite3
import statistics
import urllib.parse
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

REGION = "eu"
NAMESPACE_DYNAMIC = f"dynamic-forever-{REGION}"
NAMESPACE_STATIC = f"static-forever-{REGION}"
RULESET_ID = 2
HOUSE_ID = 111
AH_CUT = 0.05
KEEP_DAYS = 14
MAX_SALES_GAP_SEC = 7200  # Max. 2 Stunden zwischen Scans fuer Komplettverkauf-Schaetzung
DEFAULT_MAX_POS_GOLD = 150
DEFAULT_MAX_POS_COPPER = DEFAULT_MAX_POS_GOLD * 10000
ENTRY_BAND_PCT = 0.30     # Einstieg nur im untersten 30%-Band der historischen Tiefstpreise
ICON_BASE = "https://render.worldofwarcraft.com/eu/icons/56/"
DB_PATH = "wow_forever.db"
EXPORT_JSON_PATH = "flips_export.json"

WEEKDAYS_DE = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]
QUALITIES = ["POOR", "COMMON", "UNCOMMON", "RARE", "EPIC", "LEGENDARY"]


def ensure_column(conn: sqlite3.Connection, table: str, column: str, col_def: str) -> None:
    cols = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
    if column not in cols:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {col_def}")


def init_db(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts_utc INTEGER NOT NULL,
            weekday INTEGER NOT NULL,
            hour INTEGER NOT NULL,
            total_listings INTEGER NOT NULL,
            sales_version INTEGER DEFAULT 1,
            delta_sec INTEGER DEFAULT 0,
            sales_gap_ok INTEGER DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS item_stats (
            snapshot_id INTEGER NOT NULL,
            item_id INTEGER NOT NULL,
            min_unit INTEGER NOT NULL,
            p10_unit INTEGER NOT NULL,
            median_unit INTEGER NOT NULL,
            total_qty INTEGER NOT NULL,
            listing_count INTEGER NOT NULL,
            est_sold_since_prev INTEGER DEFAULT 0,
            p25_unit INTEGER DEFAULT 0,
            bottom_qty INTEGER DEFAULT 0,
            has_random_suffix INTEGER DEFAULT 0,
            PRIMARY KEY (snapshot_id, item_id)
        );

        CREATE TABLE IF NOT EXISTS raw_last_snapshot (
            auction_id INTEGER PRIMARY KEY,
            item_id INTEGER NOT NULL,
            unit_price INTEGER NOT NULL,
            quantity INTEGER NOT NULL,
            time_left TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS item_meta (
            item_id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            sell_price INTEGER DEFAULT 0,
            quality TEXT DEFAULT 'COMMON',
            item_class TEXT DEFAULT '',
            icon_url TEXT DEFAULT ''
        );

        CREATE INDEX IF NOT EXISTS idx_item_stats_item ON item_stats(item_id);
        CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON snapshots(ts_utc);
        """
    )

    ensure_column(conn, "snapshots", "sales_version", "INTEGER DEFAULT 1")
    ensure_column(conn, "snapshots", "delta_sec", "INTEGER DEFAULT 0")
    ensure_column(conn, "snapshots", "sales_gap_ok", "INTEGER DEFAULT 1")
    ensure_column(conn, "item_stats", "p25_unit", "INTEGER DEFAULT 0")
    ensure_column(conn, "item_stats", "bottom_qty", "INTEGER DEFAULT 0")
    ensure_column(conn, "item_stats", "has_random_suffix", "INTEGER DEFAULT 0")
    ensure_column(conn, "item_meta", "item_class", "TEXT DEFAULT ''")
    ensure_column(conn, "item_meta", "icon_url", "TEXT DEFAULT ''")
    conn.commit()


def http_get_json(url: str, headers: dict, timeout: int = 45) -> dict:
    req = urllib.request.Request(url, headers={**headers, "Accept-Encoding": "gzip"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        if resp.headers.get("Content-Encoding") == "gzip":
            raw = gzip.decompress(raw)
        return json.loads(raw.decode("utf-8"))


def get_oauth_token() -> str:
    client_id = os.environ.get("BNET_CLIENT_ID", "").strip()
    client_secret = os.environ.get("BNET_CLIENT_SECRET", "").strip()
    if not client_id or not client_secret:
        raise RuntimeError("BNET_CLIENT_ID oder BNET_CLIENT_SECRET fehlt in den Secrets.")
    auth = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode()
    data = urllib.parse.urlencode({"grant_type": "client_credentials"}).encode()
    req = urllib.request.Request(
        "https://oauth.battle.net/token",
        data=data,
        headers={
            "Authorization": f"Basic {auth}",
            "Content-Type": "application/x-www-form-urlencoded",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=25) as resp:
        return json.loads(resp.read().decode("utf-8"))["access_token"]


def ensure_namespace(url: str, namespace: str) -> str:
    if "namespace=" in url:
        return url
    sep = "&" if "?" in url else "?"
    return f"{url}{sep}namespace={namespace}"


def extract_localized(val, fallback: str = "") -> str:
    if isinstance(val, dict):
        return val.get("de_DE") or val.get("en_US") or fallback
    if isinstance(val, str) and val.strip():
        return val.strip()
    return fallback


def percentile_sorted(sorted_vals: list, pct: float) -> int:
    if not sorted_vals:
        return 0
    idx = min(len(sorted_vals) - 1, max(0, int((len(sorted_vals) - 1) * pct)))
    return int(sorted_vals[idx])


def fetch_auctions(token: str) -> list:
    headers = {"Authorization": f"Bearer {token}"}
    base = f"https://{REGION}.api.blizzard.com"
    idx_url = f"{base}/data/wow/ruleset/{RULESET_ID}/auctions/index?namespace={NAMESPACE_DYNAMIC}"
    index_data = http_get_json(idx_url, headers, timeout=60)

    house_href = None
    for entry in index_data.get("auctions", []):
        href = entry.get("key", {}).get("href", "")
        if f"/auctions/{HOUSE_ID}" in href or entry.get("id") == HOUSE_ID:
            house_href = href
            break

    if not house_href:
        house_href = f"{base}/data/wow/ruleset/{RULESET_ID}/auctions/{HOUSE_ID}"

    payload = http_get_json(ensure_namespace(house_href, NAMESPACE_DYNAMIC), headers, timeout=60)
    auctions = list(payload.get("auctions", []))

    comm_href = payload.get("commodities", {}).get("href")
    if comm_href:
        comm_payload = http_get_json(ensure_namespace(comm_href, NAMESPACE_DYNAMIC), headers, timeout=60)
        auctions.extend(comm_payload.get("auctions", []))

    return auctions


def fetch_item_icon(base: str, headers: dict, iid: int, media_href: str, hit_ns: str) -> str:
    urls = []
    if media_href:
        urls.append(ensure_namespace(media_href, hit_ns))
    for ns in (
        hit_ns,
        NAMESPACE_STATIC,
        f"static-classic1x-{REGION}",
        f"static-classic-{REGION}",
        f"static-{REGION}",
    ):
        u = f"{base}/data/wow/media/item/{iid}?namespace={ns}"
        if u not in urls:
            urls.append(u)

    for url in urls:
        try:
            mdata = http_get_json(url, headers, timeout=15)
            for asset in mdata.get("assets", []):
                if asset.get("key") == "icon" and asset.get("value"):
                    return str(asset["value"])
        except Exception:
            continue
    return "NONE"


def _fetch_single_item_meta(
    headers: dict, base: str, namespaces: tuple, iid: int, existing: tuple | None
) -> tuple:
    name = existing[0] if existing else f"Item #{iid}"
    sell_price = existing[1] if existing else 0
    quality = existing[2] if existing else "COMMON"
    item_class = (existing[3] or "") if existing else ""
    icon_url = (existing[4] or "") if existing else ""
    media_href = ""
    hit_ns = NAMESPACE_STATIC

    for ns in namespaces:
        try:
            url = f"{base}/data/wow/item/{iid}?namespace={ns}&locale=de_DE"
            data = http_get_json(url, headers, timeout=15)
            name = extract_localized(data.get("name"), name)
            sell_price = int(data.get("sell_price", sell_price))
            quality = data.get("quality", {}).get("type", quality) or quality
            item_class = extract_localized(data.get("item_class", {}).get("name"), item_class)
            media_href = data.get("media", {}).get("key", {}).get("href", "")
            hit_ns = ns
            break
        except Exception:
            continue

    if not icon_url:
        icon_url = fetch_item_icon(base, headers, iid, media_href, hit_ns)
    if not item_class:
        item_class = "Sonstiges"

    return (iid, name, sell_price, quality, item_class, icon_url)


def fetch_missing_item_meta(
