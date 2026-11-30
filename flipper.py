#!/usr/bin/env python3
"""
WoW: Forever Cloud Auto-Flipper (EU / Normal PvE / Allianz -> Ruleset 2, House 111)
- Live-Signale (Variante C + Orderbuch-VWAP): Echter Orderbuch-Walk statt cur_min
- Zyklus-Watchlist (Variante B + Volumen-P10): 7T-Zeitverfall, realer Live-Bestandscheck
- NPC-Handel (Vendor-to-AH): Verifizierter Allianz-Katalog pro Stadt (SW / IF / Darnassus)
Keine externen Pakete noetig (Python 3.10+ Standardbibliothek).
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
MAX_SALES_GAP_SEC = 7200
DEFAULT_MAX_INVEST_COPPER = 150 * 10000
ENTRY_BAND_PCT = 0.30
MIN_LIVE_TIER_ROI = 0.08
MIN_CYCLE_PROFIT_COPPER = 2 * 10000
DB_PATH = "wow_forever.db"
EXPORT_JSON_PATH = "flips_export.json"

WEEKDAYS_DE = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]

# Stadt-Standorte je Haendlergruppe: city_key -> {"zone": "ah_near"|"district", "npc": "..."}
_C_VIALS = {
    "sw": {"zone": "ah_near", "npc": "Handelsdistrikt · Keldric Boucher"},
    "if": {"zone": "ah_near", "npc": "Das Gemeine Volk · Burbik Gangspanner"},
    "dar": {"zone": "ah_near", "npc": "Terrasse der Handwerker · Ulthir"},
}
_C_REAGENTS = {
    "sw": {"zone": "ah_near", "npc": "Handelsdistrikt · Keldric Boucher"},
    "if": {"zone": "ah_near", "npc": "Das Gemeine Volk · Barim Jurgenstaad"},
    "dar": {"zone": "district", "npc": "Enklave des Cenarius · Cyroen"},
}
_C_TRADE = {
    "sw": {"zone": "ah_near", "npc": "Handelsdistrikt · Edna Mullby"},
    "if": {"zone": "ah_near", "npc": "Das Gemeine Volk · Burbik Gangspanner"},
    "dar": {"zone": "ah_near", "npc": "Terrasse der Handwerker · Mythrin'dir"},
}
_C_TAILOR_HIGH = {
    "sw": {"zone": "district", "npc": "Magierviertel · Alexandra Bolero"},
    "if": {"zone": "ah_near", "npc": "Das Gemeine Volk · Ausstatter Eric"},
    "dar": {"zone": "ah_near", "npc": "Terrasse der Handwerker · Elynna"},
}
_C_DRINKS = {
    "sw": {"zone": "ah_near", "npc": "Handelsdistrikt · Gastwirtin Allison (Güldene Rose)"},
    "if": {"zone": "ah_near", "npc": "Das Gemeine Volk · Gastwirt Feuerbräu"},
    "dar": {"zone": "ah_near", "npc": "Terrasse der Handwerker · Gastwirtin Saelienne"},
}
_C_FISHING = {
    "sw": {"zone": "ah_near", "npc": "Kanäle am AH · Catherine Leland"},
    "if": {"zone": "district", "npc": "Düstergasse · Tansy Pfützenzisch"},
    "dar": {"zone": "ah_near", "npc": "Terrasse der Handwerker · Astaia"},
}
_C_TOOLS = {
    "sw": {"zone": "ah_near", "npc": "Handelsdistrikt · Thurman / Edna Mullby"},
    "if": {"zone": "ah_near", "npc": "Das Gemeine Volk · Burbik Gangspanner"},
    "dar": {"zone": "ah_near", "npc": "Terrasse der Handwerker · Mythrin'dir"},
}
_C_SMITH = {
    "sw": {"zone": "district", "npc": "Zwergendistrikt · Kaita Tiefenschmied"},
    "if": {"zone": "district", "npc": "Die Große Schmiede · Emrul Riknussun"},
}
_C_ENCHANT = {
    "sw": {"zone": "district", "npc": "Magierviertel (Kanal) · Jessara Cordell"},
    "if": {"zone": "district", "npc": "Die Große Schmiede · Tilli Distelflaum"},
    "dar": {"zone": "ah_near", "npc": "Terrasse der Handwerker · Vaean"},
}
_C_ENGI = {
    "sw": {"zone": "district", "npc": "Zwergendistrikt · Billibub Ritzelspinner"},
    "if": {"zone": "district", "npc": "Tüftlerstadt · Ritzelschneider Gangspanner"},
}
_C_POISON = {
    "sw": {"zone": "district", "npc": "Altstadt (SI:7) · Sloan McCoy"},
    "if": {"zone": "district", "npc": "Düstergasse · Tynnus Giftspross"},
    "dar": {"zone": "district", "npc": "Enklave des Cenarius · Kyrai"},
}

# item_id: (neutraler_stueckpreis_kupfer_fallback, cities_dict)
VENDOR_CATALOG = {
    # --- Phiolen (im 5er-Pack verkauft -> exakter Stueckpreis) ---
    3371: (4, _C_VIALS),        # Leere Phiole (20c / 5)
    3372: (40, _C_VIALS),       # Verbleite Phiole (2s / 5)
    8925: (500, _C_VIALS),      # Kristallphiole (25s / 5)
    # --- Klassen-Reagenzien ---
    17020: (1000, _C_REAGENTS),  # Arkanes Pulver (10s)
    17031: (1000, _C_REAGENTS),  # Rune der Teleportation (10s)
    17032: (2000, _C_REAGENTS),  # Rune der Portale (20s)
    17028: (700, _C_REAGENTS),   # Heilige Kerze (7s neutral -> 6s 30c bei -10%)
    17029: (1000, _C_REAGENTS),  # Hochheilige Kerze (10s)
    17033: (2000, _C_REAGENTS),  # Symbol der Offenbarung (20s)
    21177: (150, _C_REAGENTS),   # Symbol der Koenige (30s / 20)
    17021: (700, _C_REAGENTS),   # Wilde Beeren (7s)
    17026: (1000, _C_REAGENTS),  # Wilder Dornwurz (10s)
    17030: (2000, _C_REAGENTS),  # Ankh (20s)
    17034: (200, _C_REAGENTS),   # Ahornsamenkorn (2s)
    17035: (400, _C_REAGENTS),   # Schlingendornsamenkorn (4s)
    17036: (800, _C_REAGENTS),   # Eschensamenkorn (8s)
    17037: (1400, _C_REAGENTS),  # Hainbuchensamenkorn (14s)
    17038: (2000, _C_REAGENTS),  # Eisenholzsamenkorn (20s)
    5565: (5000, _C_REAGENTS),   # Hoellenstein (50s)
    16583: (10000, _C_REAGENTS), # Daemonenstatuette (1g)
    # --- Handwerkswaren, Basis-Faeden, Farben, Gewuerze & Kohle ---
    2320: (10, _C_TRADE),        # Grober Faden (10c)
    2321: (100, _C_TRADE),       # Feiner Faden (1s)
    4291: (500, _C_TRADE),       # Seidenfaden (5s)
    2324: (25, _C_TRADE),        # Bleiche (25c)
    2604: (50, _C_TRADE),        # Roter Farbstoff (50c)
    6260: (50, _C_TRADE),        # Blauer Farbstoff (50c)
    4289: (50, _C_TRADE),        # Salz (50c)
    2678: (2, _C_TRADE),         # Milde Gewuerze (10c / 5)
    2692: (40, _C_TRADE),        # Scharfe Gewuerze (40c)
    3713: (160, _C_TRADE),       # Lindernde Gewuerze (1s 60c)
    3857: (500, _C_TRADE),       # Kohle (5s)
    # --- Hoehere Faeden & Farben ---
    8343: (2000, _C_TAILOR_HIGH),   # Schwerer Seidenfaden (20s)
    14341: (5000, _C_TAILOR_HIGH),  # Runenfaden (50s)
    2605: (100, _C_TAILOR_HIGH),    # Gruener Farbstoff (1s)
    4340: (350, _C_TAILOR_HIGH),    # Grauer Farbstoff (3s 50c)
    4341: (500, _C_TAILOR_HIGH),    # Gelber Farbstoff (5s)
    2325: (1000, _C_TAILOR_HIGH),   # Schwarzer Farbstoff (10s)
    6261: (1000, _C_TAILOR_HIGH),   # Oranger Farbstoff (10s)
    4342: (2500, _C_TAILOR_HIGH),   # Lila Farbstoff (25s)
    10290: (2500, _C_TAILOR_HIGH),  # Rosa Farbstoff (25s)
    # --- Getraenke (5er-Packs -> exakter Stueckpreis) ---
    159: (5, _C_DRINKS),         # Erfrischendes Quellwasser (25c / 5)
    1179: (25, _C_DRINKS),       # Eiskalte Milch (1s 25c / 5)
    1205: (100, _C_DRINKS),      # Melonensaft (5s / 5)
    1708: (200, _C_DRINKS),      # Suesser Nektar (10s / 5)
    1645: (400, _C_DRINKS),      # Mondbeerensaft (20s / 5)
    8766: (800, _C_DRINKS),      # Morgentau (40s / 5)
    # --- Angelbedarf & Werkzeuge ---
    6256: (23, _C_FISHING),      # Angel (23c)
    6529: (50, _C_FISHING),      # Glaenzendes Schmuckstueck (50c)
    6530: (100, _C_FISHING),     # Nachtkriecher (1s)
    6532: (250, _C_FISHING),     # Helle Schmuckstuecke (2s 50c)
    2901: (81, _C_TOOLS),        # Spitzhacke (81c)
    5956: (18, _C_TOOLS),        # Schmiedehammer (18c)
    7005: (82, _C_TOOLS),        # Kuerschnermesser (82c)
    4470: (38, _C_TOOLS),        # Einfaches Holz (38c)
    4471: (142, _C_TOOLS),       # Feuerstein und Zunder (1s 42c)
    # --- Schmiede-, Verzauber-, Ingi- & Giftbedarf ---
    2880: (100, _C_SMITH),       # Schwacher Fluxus (1s)
    3466: (2000, _C_SMITH),      # Starker Fluxus (20s)
    18567: (150000, _C_SMITH),   # Elementarfluxus (15g)
    6217: (124, _C_ENCHANT),     # Kupferrute (1s 24c)
    11291: (4500, _C_ENCHANT),   # Sternenholz (45s)
    4399: (200, _C_ENGI),        # Hoelzerner Schaft (2s)
    4400: (2000, _C_ENGI),       # Schwerer Schaft (20s)
    5140: (25, _C_POISON),       # Blitzstrahlpulver (25c)
    2928: (20, _C_POISON),       # Staub des Zerfalls (20c)
    2930: (50, _C_POISON),       # Essenz des Schmerzes (50c)
    5173: (100, _C_POISON),      # Todeswurz (1s)
    8924: (100, _C_POISON),      # Staub des Verfalls (1s)
    8923: (200, _C_POISON),      # Essenz der Pein (2s)
}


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
            icon_url TEXT DEFAULT '',
            purchase_price INTEGER DEFAULT 0,
            purchase_quantity INTEGER DEFAULT 1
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
    ensure_column(conn, "item_meta", "purchase_price", "INTEGER DEFAULT 0")
    ensure_column(conn, "item_meta", "purchase_quantity", "INTEGER DEFAULT 1")
    conn.commit()


def http_get_json(url: str, headers: dict, timeout: int = 25) -> dict:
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


def _fetch_one_item_meta(base: str, headers: dict, iid: int, existing, need_icon: bool) -> tuple:
    namespaces = (
        NAMESPACE_STATIC,
        f"static-classic1x-{REGION}",
        f"static-classic-{REGION}",
        f"static-{REGION}",
    )
    name = existing[0] if existing else f"Item #{iid}"
    sell_price = existing[1] if existing else 0
    quality = existing[2] if existing else "COMMON"
    item_class = (existing[3] or "") if existing else ""
    icon_url = (existing[4] or "") if existing else ""
    purchase_price = existing[5] if (existing and len(existing) > 5) else 0
    purchase_qty = existing[6] if (existing and len(existing) > 6) else 1
    media_href = ""
    hit_ns = NAMESPACE_STATIC

    for ns in namespaces:
        try:
            url = f"{base}/data/wow/item/{iid}?namespace={ns}&locale=de_DE"
            data = http_get_json(url, headers, timeout=15)
            name = extract_localized(data.get("name"), name)
            sell_price = int(data.get("sell_price", sell_price) or 0)
            purchase_price = int(data.get("purchase_price", purchase_price) or 0)
            purchase_qty = max(1, int(data.get("purchase_quantity", purchase_qty) or 1))
            quality = data.get("quality", {}).get("type", quality) or quality
            item_class = extract_localized(data.get("item_class", {}).get("name"), item_class)
            media_href = data.get("media", {}).get("key", {}).get("href", "")
            hit_ns = ns
            break
        except Exception:
            continue

    if need_icon and not icon_url:
        icon_url = fetch_item_icon(base, headers, iid, media_href, hit_ns)
    if not item_class:
        item_class = "Sonstiges"

    return (iid, name, sell_price, quality, item_class, icon_url, purchase_price, purchase_qty)


def fetch_missing_item_meta(
    conn: sqlite3.Connection,
    token: str,
    priority_ids: list,
    catalog_ids: list,
    vendor_ids: set,
    max_priority: int = 300,
    max_catalog: int = 250,
) -> None:
    cur = conn.cursor()
    existing_map = {
        row[0]: (row[1], row[2], row[3], row[4] or "", row[5] or "", row[6] or 0, row[7] or 1)
        for row in cur.execute(
            "SELECT item_id, name, sell_price, quality, item_class, icon_url, "
            "COALESCE(purchase_price, 0), COALESCE(purchase_quantity, 1) FROM item_meta"
        )
    }

    jobs = []
    seen = set()

    # 1) NPC-Katalog zuerst: erzwingt Abruf von purchase_price / purchase_quantity aus static-forever-eu
    for iid in vendor_ids:
        ex = existing_map.get(iid)
        if not ex or not ex[3] or not ex[4] or ex[5] <= 0:
            jobs.append((iid, ex, not (ex and ex[4])))
            seen.add(iid)

    # 2) Top-Flips & Zyklus-Watchlist
    for iid in priority_ids:
        if iid in seen:
            continue
        ex = existing_map.get(iid)
        if not ex or not ex[3] or not ex[4]:
            jobs.append((iid, ex, True))
            seen.add(iid)
            if len(jobs) >= max_priority:
                break

    # 3) Allgemeiner AH-Katalog Backfill
    cat_added = 0
    for iid in catalog_ids:
        if iid in seen or iid in existing_map:
            continue
        jobs.append((iid, None, False))
        seen.add(iid)
        cat_added += 1
        if cat_added >= max_catalog:
            break

    if not jobs:
        return

    headers = {"Authorization": f"Bearer {token}"}
    base = f"https://{REGION}.api.blizzard.com"
    results = []

    with ThreadPoolExecutor(max_workers=5) as pool:
        futs = [
            pool.submit(_fetch_one_item_meta, base, headers, iid, ex, need_icon)
            for iid, ex, need_icon in jobs
        ]
        for fut in as_completed(futs):
            try:
                results.append(fut.result())
            except Exception:
                continue

    if results:
        cur.executemany(
            """
            INSERT OR REPLACE INTO item_meta(
                item_id, name, sell_price, quality, item_class, icon_url,
                purchase_price, purchase_quantity
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            results,
        )
        conn.commit()
        print(f"[META OK] {len(results)} Items aktualisiert (Katalog-Backfill: {cat_added}).")


def sync_and_prune(conn: sqlite3.Connection, token: str) -> int:
    auctions = fetch_auctions(token)
    now_local = datetime.now().astimezone()
    now_utc_ts = int(datetime.now(timezone.utc).timestamp())

    cur = conn.cursor()
    prev_snap = cur.execute(
        "SELECT id, ts_utc FROM snapshots ORDER BY ts_utc DESC LIMIT 1"
    ).fetchone()
    prev_snap_ts = prev_snap[1] if prev_snap else 0
    delta_sec = max(0, now_utc_ts - prev_snap_ts) if prev_snap_ts else 0
    gap_ok = 1 if (prev_snap_ts and 0 < delta_sec <= MAX_SALES_GAP_SEC) else 0

    prev_map = {
        row[0]: (row[1], row[2], row[3], row[4])
        for row in cur.execute(
            "SELECT auction_id, item_id, unit_price, quantity, time_left FROM raw_last_snapshot"
        )
    }

    curr_map = {}
    per_item_prices = defaultdict(list)
    per_item_offers = defaultdict(list)
    per_item_qty = defaultdict(int)
    per_item_count = defaultdict(int)
    per_item_suffix = defaultdict(int)

    for a in auctions:
        aid = a.get("id")
        item_obj = a.get("item", {}) or {}
        item_id = item_obj.get("id")
        qty = int(a.get("quantity", 1))
        time_left = a.get("time_left", "LONG")

        if "unit_price" in a and a["unit_price"]:
            unit_price = int(a["unit_price"])
        elif a.get("buyout"):
            unit_price = int(a["buyout"]) // max(qty, 1)
        else:
            continue

        if not aid or not item_id or unit_price <= 0:
            continue

        curr_map[aid] = (item_id, unit_price, qty, time_left)
        per_item_prices[item_id].extend([unit_price] * min(qty, 200))
        per_item_offers[item_id].append((unit_price, qty))
        per_item_qty[item_id] += qty
        per_item_count[item_id] += 1

        if (
            bool(item_obj.get("rand"))
            or bool(item_obj.get("seed"))
            or bool(item_obj.get("bonus_lists"))
        ):
            per_item_suffix[item_id] = 1

    if prev_map and curr_map == prev_map and prev_snap:
        print("[SYNC SKIP] Blizzard-Daten seit letztem Scan unveraendert.")
        return prev_snap[0]

    item_summary = {}
    curr_price_cap = {}
    for item_id, prices in per_item_prices.items():
        prices.sort()
        min_u = prices[0]
        p10_u = percentile_sorted(prices, 0.10)
        p25_u = percentile_sorted(prices, 0.25)
        med_u = int(statistics.median(prices))
        floor_cap = min_u * 1.05
        bottom_qty = sum(q for p, q in per_item_offers[item_id] if p <= floor_cap)
        item_summary[item_id] = (min_u, p10_u, p25_u, med_u, bottom_qty)
        curr_price_cap[item_id] = int(max(p25_u, p10_u) * 1.15)

    est_sold = defaultdict(int)
    for aid, (item_id, prev_price, prev_qty, prev_tl) in prev_map.items():
        if aid in curr_map:
            curr_qty = curr_map[aid][2]
            if curr_qty < prev_qty:
                est_sold[item_id] += prev_qty - curr_qty
        elif gap_ok == 1 and prev_tl in ("LONG", "VERY_LONG"):
            cap = curr_price_cap.get(item_id)
            if cap and prev_price <= cap:
                est_sold[item_id] += prev_qty

    cur.execute(
        """
        INSERT INTO snapshots(
            ts_utc, weekday, hour, total_listings, sales_version, delta_sec, sales_gap_ok
        ) VALUES (?, ?, ?, ?, 2, ?, ?)
        """,
        (now_utc_ts, now_local.weekday(), now_local.hour, len(curr_map), delta_sec, gap_ok),
    )
    snap_id = cur.lastrowid

    rows = [
        (
            snap_id,
            item_id,
            min_u,
            p10_u,
            p25_u,
            med_u,
            per_item_qty[item_id],
            per_item_count[item_id],
            est_sold.get(item_id, 0),
            bottom_qty,
            per_item_suffix.get(item_id, 0),
        )
        for item_id, (min_u, p10_u, p25_u, med_u, bottom_qty) in item_summary.items()
    ]

    cur.executemany(
        """
        INSERT INTO item_stats(
            snapshot_id, item_id, min_unit, p10_unit, p25_unit, median_unit,
            total_qty, listing_count, est_sold_since_prev, bottom_qty, has_random_suffix
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        rows,
    )

    cur.execute("DELETE FROM raw_last_snapshot")
    cur.executemany(
        "INSERT INTO raw_last_snapshot VALUES (?, ?, ?, ?, ?)",
        [(aid, v[0], v[1], v[2], v[3]) for aid, v in curr_map.items()],
    )

    cutoff_ts = now_utc_ts - (KEEP_DAYS * 86400)
    old_ids = [r[0] for r in cur.execute("SELECT id FROM snapshots WHERE ts_utc < ?", (cutoff_ts,))]
    if old_ids:
        ph = ",".join("?" * len(old_ids))
        cur.execute(f"DELETE FROM item_stats WHERE snapshot_id IN ({ph})", old_ids)
        cur.execute(f"DELETE FROM snapshots WHERE id IN ({ph})", old_ids)

    conn.commit()
    if snap_id % 24 == 0:
        conn.execute("VACUUM")

    print(f"[SYNC OK] Snapshot #{snap_id}: {len(curr_map)} Auktionen, {len(rows)} Items (delta={delta_sec}s).")
    return snap_id


def calc_ref_price(p10_u: int, p25_u: int, listing_cnt: int) -> int:
    if listing_cnt >= 10:
        return p10_u
    return p25_u if p25_u > 0 else p10_u


def sat(val: float, k: float) -> float:
    return (val / (val + k)) if (val > 0.0 and k > 0.0) else 0.0


def calc_daily_sold(h: list, v2_ids: set, v2_hours: float, v1_ids: set, v1_hours: float) -> float:
    sold_v2 = sum(r[8] for r in h if r[0] in v2_ids)
    sold_v1 = sum(r[8] for r in h if r[0] in v1_ids)
    daily_v2 = (sold_v2 / v2_hours) * 24.0 if v2_hours >= 0.5 else None
    daily_v1_damp = ((sold_v1 / v1_hours) * 24.0 * 0.35) if v1_hours >= 1.0 else None

    if daily_v2 is not None and (v2_hours >= 6.0 or daily_v1_damp is None):
        return daily_v2
    if daily_v2 is not None and daily_v1_damp is not None:
        w = min(1.0, v2_hours / 6.0)
        return (w * daily_v2) + ((1.0 - w) * daily_v1_damp)
    return daily_v1_damp or 0.0


def eff_buy_row(r: tuple) -> int:
    return r[3] if (r[2] < r[3] * 0.65 and r[7] >= 4) else r[2]


def fill_buy_row(r: tuple, is_bulk: bool) -> int:
    if is_bulk and r[3] > 0:
        return r[3]
    return eff_buy_row(r)


def load_live_order_books(cur: sqlite3.Cursor) -> dict:
    books = defaultdict(list)
    for item_id, unit_price, qty in cur.execute(
        "SELECT item_id, unit_price, quantity FROM raw_last_snapshot "
        "WHERE unit_price > 0 AND quantity > 0 ORDER BY item_id ASC, unit_price ASC"
    ):
        tiers = books[item_id]
        if tiers and tiers[-1][0] == unit_price:
            tiers[-1][1] += qty
        else:
            tiers.append([unit_price, qty])
    return books


def walk_order_book(
    tiers: list,
    max_unit_price: int,
    max_qty: int,
    max_invest_copper: int,
    min_unit_price: int = 1,
) -> tuple:
    buy_qty = 0
    total_cost = 0
    max_buy = 0
    avail_at_cap = 0
    eligible_tiers = []

    for price, qty in tiers:
        if price < min_unit_price:
            continue
        if price > max_unit_price:
            break
        avail_at_cap += qty
        if len(eligible_tiers) < 12:
            eligible_tiers.append([price, qty])

        rem_qty = max_qty - buy_qty
        rem_budget = max_invest_copper - total_cost
        if rem_qty <= 0 or rem_budget < price:
            continue
        take = min(qty, rem_qty, rem_budget // price)
        if take > 0:
            buy_qty += take
            total_cost += take * price
            max_buy = price

    avg_buy = int(round(total_cost / buy_qty)) if buy_qty > 0 else 0
    return buy_qty, avg_buy, max_buy, total_cost, avail_at_cap, eligible_tiers


def walk_qty_vwap(tiers: list, want_qty: int, min_unit_price: int = 1) -> tuple:
    got = 0
    cost = 0
    max_p = 0
    for price, qty in tiers:
        if price < min_unit_price:
            continue
        take = min(qty, want_qty - got)
        if take > 0:
            got += take
            cost += take * price
            max_p = price
            if got >= want_qty:
                break
    avg_p = int(round(cost / got)) if got > 0 else 0
    return got, avg_p, max_p


def resolve_vendor_unit_cost(fallback_cost: int, api_pp: int, api_pq: int, sell_price: int) -> int:
    """Ermittelt den exakten neutralen NPC-Stueckpreis aus Blizzard-API (mit Stack-Pruefung)."""
    if api_pp > 0:
        pq = max(1, api_pq)
        if pq > 1:
            per_unit = int(round(api_pp / pq))
            if sell_price > 0:
                if per_unit >= sell_price * 2:
                    return per_unit
                if sell_price * 2 <= api_pp <= max(sell_price * 10, fallback_cost * 5):
                    return api_pp
            elif per_unit > 0:
                return per_unit
        else:
            if sell_price <= 0 or (sell_price <= api_pp <= max(sell_price * 10, fallback_cost * 5)):
                return api_pp
    return fallback_cost


def select_diversified_pool(candidates: list, max_total: int = 240) -> list:
    if len(candidates) <= max_total:
        return sorted(candidates, key=lambda x: x["score"], reverse=True)

    selected = {}
    clean = [c for c in candidates if "SUFFIX_GEAR" not in c["flags"] and "BAIT" not in c["flags"]]

    def add_top(items: list, limit: int) -> None:
        added = 0
        for it in items:
            iid = it["item_id"]
            if iid not in selected:
                selected[iid] = it
                added += 1
                if added >= limit or len(selected) >= max_total:
                    break

    add_top(sorted(clean, key=lambda x: x["score"], reverse=True), 90)

    low_budget = [c for c in clean if c["buy_now"] <= 50000]
    low_budget.sort(
        key=lambda c: (
            35.0 * sat(c["net_roi_pct"], 20.0)
            + 30.0 * sat(c["flip_rate_pct"] / 100.0, 0.20)
            + 20.0 * sat(max(0.0, ((c["fair_value"] - c["buy_now"]) / max(1, c["fair_value"])) * 100.0), 15.0)
            + 10.0 * sat(c["daily_sold_est"], 12.0)
            + 5.0 * sat((c["net_profit"] * c["rec_qty"]) / 10000.0, 0.5)
        ),
        reverse=True,
    )
    add_top(low_budget, 60)

    fast_movers = sorted(
        clean,
        key=lambda c: (
            40.0 * sat(c["flip_rate_pct"] / 100.0, 0.20)
            + 30.0 * sat(c["daily_sold_est"], 15.0)
            + 20.0 * sat(c["net_roi_pct"], 15.0)
            + 10.0 * sat((c["net_profit"] * c["rec_qty"]) / 10000.0, 2.0)
        ),
        reverse=True,
    )
    add_top(fast_movers, 50)

    high_profit = sorted(clean, key=lambda c: c["net_profit"] * c["rec_qty"], reverse=True)
    add_top(high_profit, 40)

    if len(selected) < max_total:
        add_top(sorted(candidates, key=lambda x: x["score"], reverse=True), max_total - len(selected))

    result = list(selected.values())
    result.sort(key=lambda x: x["score"], reverse=True)
    return result


def build_cycle_watchlist(
    hist_by_item: dict,
    snap_meta: dict,
    vendor_map: dict,
    order_books: dict,
    latest_ts: int,
    hours_span: float,
    snaps_in_48h: int,
    v2_valid_ids: set,
    v2_hours: float,
    v1_valid_ids: set,
    v1_hours: float,
    max_total: int = 150,
) -> list:
    cutoff_48h = latest_ts - 48 * 3600
    cutoff_72h = latest_ts - 72 * 3600
    cutoff_7d = latest_ts - 7 * 86400
    watchlist = []

    for item_id, h_raw in hist_by_item.items():
        if len(h_raw) < 12:
            continue
        h = sorted(h_raw, key=lambda r: snap_meta[r[0]][0])
        last_ts = snap_meta[h[-1][0]][0]
        if (latest_ts - last_ts) > 6 * 3600:
            continue

        avg_qty = statistics.mean(r[6] for r in h)
        if avg_qty < 4.0:
            continue
        is_bulk = avg_qty >= 10.0

        buys_all = sorted(fill_buy_row(r, is_bulk) for r in h)
        p20_all = percentile_sorted(buys_all, 0.20)
        buys_7d = sorted(fill_buy_row(r, is_bulk) for r in h if snap_meta[r[0]][0] >= cutoff_7d)
        target_buy = int((p20_all + percentile_sorted(buys_7d, 0.20)) / 2) if len(buys_7d) >= 12 else p20_all
        if target_buy <= 0 or target_buy > DEFAULT_MAX_INVEST_COPPER:
            continue

        flags = []
        if any(r[9] == 1 for r in h):
            flags.append("SUFFIX_GEAR")

        vm = vendor_map.get(item_id, (f"Item #{item_id}", 0, "COMMON", "", "", 0, 1))
        name, vendor_price, quality, item_class, icon_url = vm[0], vm[1], vm[2], vm[3], vm[4]
        clean_icon = "" if icon_url == "NONE" else icon_url

        avg_cnt = statistics.mean(r[7] for r in h)
        ref_label = "P10" if avg_cnt >= 10 else "P25"
        hist_refs = [calc_ref_price(r[3], r[4], r[7]) for r in h]
        fair_value = int(statistics.median(hist_refs))
        if fair_value <= 0:
            continue

        daily_sold = calc_daily_sold(h, v2_valid_ids, v2_hours, v1_valid_ids, v1_hours)
        if daily_sold < 1.5:
            continue
        daily_turnover = min(1.0, daily_sold / max(1.0, avg_qty))
        if daily_sold < 5.0:
            flags.append("LOW_LIQ")

        cur_row = h[-1]
        cur_qty = cur_row[6]
        if cur_qty > avg_qty * 2.0 and cur_qty >= 20:
            flags.append("SELL_WALL")

        refs_48h = [calc_ref_price(r[3], r[4], r[7]) for r in h if snap_meta[r[0]][0] >= cutoff_48h]
        refs_old = [calc_ref_price(r[3], r[4], r[7]) for r in h if snap_meta[r[0]][0] < cutoff_48h]
        med_48h = int(statistics.median(refs_48h)) if refs_48h else fair_value
        if hours_span >= 48.0 and snaps_in_48h >= 20 and len(refs_48h) >= 8 and len(refs_old) >= 8:
            med_old = statistics.median(refs_old)
            if med_old > 0 and med_48h < med_old * 0.85:
                flags.append("DOWNTREND")
                fair_value = min(fair_value, med_48h)

        slot_prices = defaultdict(list)
        for r in h:
            _, wd, hr, *_ = snap_meta[r[0]]
            slot_prices[(wd, (hr // 4) * 4)].append(calc_ref_price(r[3], r[4], r[7]))
        slot_medians = {k: int(statistics.median(v)) for k, v in slot_prices.items()}
        if not slot_medians:
            continue
        best_buy_key = min(slot_medians, key=slot_medians.get)
        best_sell_key = max(slot_medians, key=slot_medians.get)
        target_sell = int(min(fair_value * 1.05, slot_medians[best_sell_key]))

        h_72h = [r for r in h if snap_meta[r[0]][0] >= cutoff_72h]
        refs_72h_sorted = sorted(calc_ref_price(r[3], r[4], r[7]) for r in h_72h)
        if len(refs_72h_sorted) >= 4:
            target_sell = min(target_sell, percentile_sorted(refs_72h_sorted, 0.85))
        if "DOWNTREND" in flags:
            target_sell = min(target_sell, int(med_48h * 1.02))
        if target_sell <= target_buy:
            continue

        state = "WAIT"
        buy_ts = 0
        cycles_raw = 0
        cycles_eff = 0.0
        recent_cycles = 0
        timeouts_eff = 0.0
        for r in h:
            ts_r = snap_meta[r[0]][0]
            eb = fill_buy_row(r, is_bulk)
            if state == "WAIT":
                if eb <= target_buy * 1.05:
                    state = "HOLD"
                    buy_ts = ts_r
            else:
                age_d = max(0.0, (latest_ts - ts_r) / 86400.0)
                w_time = 0.5 ** (age_d / 7.0)
                if ts_r >= buy_ts + 2 * 3600 and r[2] >= target_sell * 0.95:
                    cycles_raw += 1
                    cycles_eff += w_time
                    if ts_r >= cutoff_7d:
                        recent_cycles += 1
                    state = "WAIT"
                elif ts_r >= buy_ts + 48 * 3600:
                    timeouts_eff += w_time
                    state = "WAIT"

        if cycles_raw < 2 or recent_cycles < 1:
            continue

        expected_relists = min(5.0, max(0.25, (1.0 / max(daily_turnover, 0.05)) - 1.0))
        est_deposit = int(vendor_price * 0.30 * expected_relists)
        net_profit = int(target_sell * (1.0 - AH_CUT) - target_buy - est_deposit)
        if net_profit <= 0:
            continue
        if est_deposit > net_profit * 0.25:
            flags.append("HIGH_DEPOSIT")

        net_roi = (net_profit / target_buy) * 100.0
        if net_roi < 10.0:
            continue

        base_rec_qty = max(1, int(min(avg_qty * 0.25, max(1.0, daily_sold * 0.35))))
        rec_qty = min(base_rec_qty, max(1, DEFAULT_MAX_INVEST_COPPER // target_buy))
        total_profit_copper = net_profit * rec_qty
        if total_profit_copper < MIN_CYCLE_PROFIT_COPPER:
            continue

        total_profit_g = total_profit_copper / 10000.0
        raw_score = (
            25.0 * sat(cycles_eff, 2.0)
            + 25.0 * sat(net_roi, 25.0)
            + 20.0 * sat(daily_turnover, 0.20)
            + 15.0 * sat(daily_sold, 12.0)
            + 15.0 * sat(total_profit_g, 5.0)
        )
        penalty = (
            (15.0 if "HIGH_DEPOSIT" in flags else 0.0)
            + (10.0 if "LOW_LIQ" in flags else 0.0)
            + (25.0 if "DOWNTREND" in flags else 0.0)
            + (25.0 if "SUFFIX_GEAR" in flags else 0.0)
            + (8.0 * timeouts_eff)
        )
        score = max(1.0, min(99.0, raw_score - penalty))

        tiers = order_books.get(item_id, [])
        is_cur_bait = cur_row[2] < cur_row[3] * 0.65 and cur_row[7] >= 4
        min_tier_p = int(cur_row[3] * 0.65) if is_cur_bait else 1
        zone_cap = int(target_buy * 1.05)

        if tiers:
            _, z_avg, z_max, _, z_avail, _ = walk_order_book(
                tiers, zone_cap, rec_qty, DEFAULT_MAX_INVEST_COPPER, min_unit_price=min_tier_p
            )
            min_meaningful = max(1, min(rec_qty, 3 if is_bulk else 1))
            if z_avail >= min_meaningful and z_avail >= int(rec_qty * 0.4) and z_avg > 0:
                cur_buy = z_avg
                live_max_buy = z_max
            else:
                _, vwap_all, vwap_max = walk_qty_vwap(tiers, rec_qty, min_unit_price=min_tier_p)
                cur_buy = vwap_all if vwap_all > 0 else fill_buy_row(cur_row, is_bulk)
                live_max_buy = vwap_max if vwap_max > 0 else cur_buy
            book_export = [[p, q] for p, q in tiers if p >= min_tier_p and p <= target_sell][:10]
        else:
            z_avail = 0
            cur_buy = fill_buy_row(cur_row, is_bulk)
            live_max_buy = cur_buy
            book_export = []

        dist_pct = ((cur_buy - target_buy) / target_buy) * 100.0
        history_export = [
            [snap_meta[r[0]][0], r[2], calc_ref_price(r[3], r[4], r[7]), r[5], r[6]]
            for r in h
        ]
        heatmap = {f"{wd}_{blk}": price for (wd, blk), price in slot_medians.items()}

        watchlist.append(
            {
                "mode": "cycle", "item_id": item_id, "name": name, "quality": quality,
                "item_class": item_class, "icon_url": clean_icon, "ref_label": ref_label,
                "score": round(score, 1), "cycles_raw": cycles_raw,
                "cycles_eff": round(cycles_eff, 1), "recent_cycles": recent_cycles,
                "timeouts_eff": round(timeouts_eff, 1), "target_buy": target_buy,
                "buy_now": target_buy, "max_buy": live_max_buy, "cur_buy": cur_buy,
                "cur_min": cur_row[2], "live_avail_qty": z_avail,
                "dist_pct": round(dist_pct, 1), "fair_value": fair_value,
                "target_sell": target_sell, "est_deposit": est_deposit,
                "net_profit": net_profit, "net_roi_pct": round(net_roi, 1),
                "daily_sold_est": round(daily_sold, 1),
                "flip_rate_pct": round(daily_turnover * 100.0, 1), "cur_qty": cur_qty,
                "bottom_qty": z_avail, "base_rec_qty": base_rec_qty, "rec_qty": rec_qty,
                "book": book_export,
                "best_buy_window": f"{WEEKDAYS_DE[best_buy_key[0]]} {best_buy_key[1]:02d}-{best_buy_key[1]+4:02d}h",
                "best_sell_window": f"{WEEKDAYS_DE[best_sell_key[0]]} {best_sell_key[1]:02d}-{best_sell_key[1]+4:02d}h",
                "flags": flags, "history": history_export, "heatmap": heatmap,
            }
        )

    watchlist.sort(key=lambda x: x["score"], reverse=True)
    return watchlist[:max_total]


def build_vendor_flips(
    latest_map: dict,
    hist_by_item: dict,
    snap_meta: dict,
    vendor_map: dict,
    order_books: dict,
    v2_valid_ids: set,
    v2_hours: float,
    v1_valid_ids: set,
    v1_hours: float,
) -> list:
    results = []

    for item_id, (fallback_cost, cities_dict) in VENDOR_CATALOG.items():
        h_raw = hist_by_item.get(item_id, [])
        cur_row = latest_map.get(item_id)
        if not cur_row and not h_raw:
            continue

        h = sorted(h_raw, key=lambda r: snap_meta[r[0]][0]) if h_raw else []
        vm = vendor_map.get(item_id, (f"Item #{item_id}", 0, "COMMON", "", "", 0, 1))
        name, sell_price, quality, item_class, icon_url, api_pp, api_pq = vm
        clean_icon = "" if icon_url == "NONE" else icon_url

        vendor_cost = resolve_vendor_unit_cost(fallback_cost, api_pp, api_pq, sell_price)
        if vendor_cost <= 0:
            continue

        avg_cnt = statistics.mean(r[7] for r in h) if h else (cur_row[6] if cur_row else 0)
        ref_label = "P10" if avg_cnt >= 10 else "P25"
        hist_refs = [calc_ref_price(r[3], r[4], r[7]) for r in h] if h else []
        fair_value = int(statistics.median(hist_refs)) if hist_refs else 0

        daily_sold = calc_daily_sold(h, v2_valid_ids, v2_hours, v1_valid_ids, v1_hours) if h else 0.0
        avg_qty = max(1.0, statistics.mean(r[6] for r in h)) if h else (cur_row[5] if cur_row else 1.0)
        daily_turnover = min(1.0, daily_sold / avg_qty) if daily_sold > 0 else 0.0

        out_of_stock = cur_row is None
        if cur_row:
            cur_min, cur_p10, cur_p25, _, cur_qty, cur_cnt, cur_bottom_qty, _ = cur_row[1:]
            ref_now = calc_ref_price(cur_p10, cur_p25, cur_cnt)
            sell_est = cur_min if (cur_bottom_qty >= 3 or cur_cnt < 3) else min(ref_now, max(cur_min, fair_value or ref_now))
            if len(h) >= 6 and fair_value > 0:
                sell_est = min(sell_est, int(fair_value * 1.15))
        else:
            cur_min, ref_now, cur_qty, cur_cnt, cur_bottom_qty = 0, fair_value, 0, 0, 0
            sell_est = fair_value
            if sell_est <= 0 or daily_sold < 0.3:
                continue

        if fair_value <= 0:
            fair_value = ref_now or sell_est

        vendor_sell_val = sell_price if sell_price > 0 else max(1, vendor_cost // 4)
        expected_relists = min(4.0, max(0.25, (1.0 / max(daily_turnover, 0.10)) - 1.0)) if daily_turnover > 0 else 1.0
        est_deposit = int(vendor_sell_val * 0.30 * expected_relists)

        net_profit = int(sell_est * (1.0 - AH_CUT) - vendor_cost - est_deposit)
        net_roi = (net_profit / vendor_cost) * 100.0
        est_daily_qty = max(1, min(200, int(round(daily_sold * 0.35)))) if daily_sold >= 1.0 else 1
        est_daily_profit = net_profit * est_daily_qty

        slot_prices = defaultdict(list)
        for r in h:
            _, wd, hr, *_ = snap_meta[r[0]]
            slot_prices[(wd, (hr // 4) * 4)].append(calc_ref_price(r[3], r[4], r[7]))
        slot_medians = {k: int(statistics.median(v)) for k, v in slot_prices.items()}
        if slot_medians:
            best_sell_key = max(slot_medians, key=slot_medians.get)
            best_sell_win = f"{WEEKDAYS_DE[best_sell_key[0]]} {best_sell_key[1]:02d}-{best_sell_key[1]+4:02d}h"
        else:
            best_sell_win = "-"

        default_city = cities_dict.get("sw") or next(iter(cities_dict.values()))
        tiers = order_books.get(item_id, [])[:8]
        history_export = [
            [snap_meta[r[0]][0], r[2], calc_ref_price(r[3], r[4], r[7]), r[5], r[6]]
            for r in h
        ]
        heatmap = {f"{wd}_{blk}": price for (wd, blk), price in slot_medians.items()}

        results.append(
            {
                "mode": "vendor",
                "item_id": item_id,
                "name": name,
                "quality": quality,
                "item_class": item_class,
                "icon_url": clean_icon,
                "ref_label": ref_label,
                "vendor_cost": vendor_cost,
                "buy_now": vendor_cost,
                "vendor_zone": default_city["zone"],
                "vendor_npc": default_city["npc"],
                "cities": cities_dict,
                "out_of_stock": out_of_stock,
                "cur_min": cur_min,
                "ref_now": ref_now,
                "fair_value": fair_value,
                "target_sell": sell_est,
                "est_deposit": est_deposit,
                "net_profit": net_profit,
                "net_roi_pct": round(net_roi, 1),
                "daily_sold_est": round(daily_sold, 1),
                "flip_rate_pct": round(daily_turnover * 100.0, 1),
                "est_daily_qty": est_daily_qty,
                "rec_qty": est_daily_qty,
                "base_rec_qty": est_daily_qty,
                "est_daily_profit": est_daily_profit,
                "cur_qty": cur_qty,
                "bottom_qty": cur_bottom_qty,
                "listing_count": cur_cnt,
                "book": tiers,
                "best_buy_window": "Jederzeit (NPC)",
                "best_sell_window": best_sell_win,
                "flags": ["LEER_AH"] if out_of_stock else [],
                "history": history_export,
                "heatmap": heatmap,
            }
        )

    results.sort(key=lambda x: (x["est_daily_profit"], x["net_profit"]), reverse=True)
    return results


def load_vendor_map(cur: sqlite3.Cursor) -> dict:
    return {
        row[0]: (row[1], row[2], row[3], row[4] or "", row[5] or "", row[6] or 0, row[7] or 1)
        for row in cur.execute(
            "SELECT item_id, name, sell_price, quality, item_class, icon_url, "
            "COALESCE(purchase_price, 0), COALESCE(purchase_quantity, 1) FROM item_meta"
        )
    }


def build_export(conn: sqlite3.Connection, token: str, max_total: int = 240) -> None:
    cur = conn.cursor()
    latest_row = cur.execute(
        "SELECT id, ts_utc, total_listings FROM snapshots ORDER BY ts_utc DESC LIMIT 1"
    ).fetchone()
    if not latest_row:
        return

    latest_id, latest_ts, latest_listings = latest_row
    min_window_ts = latest_ts - (KEEP_DAYS * 86400)

    snaps = cur.execute(
        """
        SELECT id, ts_utc, weekday, hour, total_listings,
               COALESCE(sales_version, 1), COALESCE(sales_gap_ok, 1), COALESCE(delta_sec, 0)
        FROM snapshots
        WHERE ts_utc >= ?
        ORDER BY ts_utc DESC
        """,
        (min_window_ts,),
    ).fetchall()

    snap_meta = {s[0]: (s[1], s[2], s[3], s[5], s[6], s[7]) for s in snaps}
    snap_ids = list(snap_meta.keys())
    hours_span = max(1.0, (snaps[0][1] - snaps[-1][1]) / 3600.0) if len(snaps) > 1 else 0.0

    cutoff_48h = latest_ts - (48 * 3600)
    cutoff_72h = latest_ts - (72 * 3600)
    snaps_in_48h = sum(1 for s in snaps if s[1] >= cutoff_48h)

    v2_valid_ids = {s[0] for s in snaps if s[5] >= 2 and s[6] == 1 and s[7] > 0}
    v2_hours = sum(s[7] for s in snaps if s[0] in v2_valid_ids) / 3600.0
    v1_snaps = [s for s in snaps if s[5] < 2]
    v1_valid_ids = {s[0] for s in v1_snaps}
    v1_hours = max(1.0, (v1_snaps[0][1] - v1_snaps[-1][1]) / 3600.0) if len(v1_snaps) >= 2 else 0.0

    order_books = load_live_order_books(cur)

    all_latest_rows = cur.execute(
        """
        SELECT item_id, min_unit, p10_unit, COALESCE(p25_unit, 0), median_unit,
               total_qty, listing_count, COALESCE(bottom_qty, 0), COALESCE(has_random_suffix, 0)
        FROM item_stats WHERE snapshot_id = ?
        """,
        (latest_id,),
    ).fetchall()
    latest_map = {r[0]: r for r in all_latest_rows}
    all_latest_ids = [r[0] for r in sorted(all_latest_rows, key=lambda x: x[6], reverse=True)]
    latest_rows = [r for r in all_latest_rows if r[5] >= 4]

    placeholders = ",".join("?" * len(snap_ids))
    hist_rows = cur.execute(
        f"""
        SELECT snapshot_id, item_id, min_unit, p10_unit, COALESCE(p25_unit, 0),
               median_unit, total_qty, listing_count, est_sold_since_prev,
               COALESCE(has_random_suffix, 0), COALESCE(bottom_qty, 0)
        FROM item_stats WHERE snapshot_id IN ({placeholders})
        ORDER BY snapshot_id ASC
        """,
        snap_ids,
    ).fetchall()

    hist_by_item = defaultdict(list)
    total_market_sold = 0
    for r in hist_rows:
        hist_by_item[r[1]].append(r)
        total_market_sold += r[8]

    vendor_map = load_vendor_map(cur)
    is_collecting = len(snaps) < 2 or total_market_sold == 0
    candidates = []

    for (
        item_id, cur_min, cur_p10, cur_p25, cur_med,
        cur_qty, cur_cnt, cur_bottom_qty, cur_suffix,
    ) in latest_rows:
        h = hist_by_item.get(item_id, [])
        if not h:
            continue
        h.sort(key=lambda r: snap_meta[r[0]][0])

        flags = []
        is_bait = cur_min < cur_p10 * 0.65 and cur_cnt >= 4
        if is_bait:
            flags.append("BAIT")
        min_tier_price = int(cur_p10 * 0.65) if is_bait else 1

        has_suffix = cur_suffix == 1 or any(r[9] == 1 for r in h)
        if has_suffix:
            flags.append("SUFFIX_GEAR")

        vm = vendor_map.get(item_id, (f"Item #{item_id}", 0, "COMMON", "", "", 0, 1))
        name, vendor_price, quality, item_class, icon_url = vm[0], vm[1], vm[2], vm[3], vm[4]
        clean_icon = "" if icon_url == "NONE" else icon_url

        tiers = order_books.get(item_id) or [[cur_p10 if is_bait else cur_min, max(1, cur_bottom_qty)]]
        h_72h = [r for r in h if snap_meta[r[0]][0] >= cutoff_72h]
        history_export = [
            [snap_meta[r[0]][0], r[2], calc_ref_price(r[3], r[4], r[7]), r[5], r[6]]
            for r in h
        ]

        if is_collecting:
            ref_now = cur_p25 if cur_p25 > 0 else cur_p10
            if cur_cnt < 5 or ref_now <= 0:
                continue
            target_sell = ref_now
            est_deposit = int(vendor_price * 0.30 * 0.5)
            net_proceeds = target_sell * (1.0 - AH_CUT) - est_deposit
            max_roi_buy = int(net_proceeds / (1.0 + MIN_LIVE_TIER_ROI))
            if max_roi_buy <= 0:
                continue

            max_qty_target = max(1, min(10, cur_qty // 4))
            base_qty, _, _, _, avail_qty, book_tiers = walk_order_book(
                tiers, max_roi_buy, max_qty_target, 10**12, min_unit_price=min_tier_price
            )
            rec_qty, avg_buy, max_buy, _, _, _ = walk_order_book(
                tiers, max_roi_buy, max_qty_target, DEFAULT_MAX_INVEST_COPPER, min_unit_price=min_tier_price
            )
            if rec_qty <= 0 or avg_buy <= 0:
                continue
            net_profit = int(net_proceeds - avg_buy)
            if net_profit <= 0:
                continue
            net_roi = (net_profit / avg_buy) * 100.0
            if net_roi < 8.0:
                continue
            total_profit_g = (net_profit * rec_qty) / 10000.0
            penalty = (25.0 if has_suffix else 0.0) + (20.0 if is_bait else 0.0)
            raw_score = 20.0 * sat(total_profit_g, 3.0) + 30.0 * sat(net_roi, 20.0) + 15.0 * sat(cur_cnt, 12.0)
            score = max(1.0, min(65.0, raw_score - penalty))
            candidates.append(
                {
                    "mode": "live", "item_id": item_id, "name": name, "quality": quality,
                    "item_class": item_class, "icon_url": clean_icon,
                    "ref_label": "P25" if cur_p25 > 0 else "P10", "score": round(score, 1),
                    "buy_now": avg_buy, "max_buy": max_buy, "cur_min": cur_min,
                    "fair_value": ref_now, "target_sell": target_sell,
                    "est_deposit": est_deposit, "net_profit": net_profit,
                    "net_roi_pct": round(net_roi, 1), "daily_sold_est": 0.0,
                    "flip_rate_pct": 0.0, "cur_qty": cur_qty, "bottom_qty": avail_qty,
                    "base_rec_qty": max(1, base_qty), "rec_qty": rec_qty,
                    "book": book_tiers, "entry_pct": 50.0, "hist_min_p30": max_roi_buy,
                    "best_buy_window": "Sammelt Daten...", "best_sell_window": "Sammelt Daten...",
                    "flags": flags, "history": history_export, "heatmap": {},
                }
            )
            continue

        if len(h) < 2:
            continue

        avg_cnt = statistics.mean(r[7] for r in h)
        avg_qty = max(1.0, statistics.mean(r[6] for r in h))
        is_bulk = avg_qty >= 10.0
        ref_label = "P10" if avg_cnt >= 10 else "P25"
        hist_refs = [calc_ref_price(r[3], r[4], r[7]) for r in h]
        fair_value = int(statistics.median(hist_refs))
        if fair_value <= 0:
            continue

        daily_sold = calc_daily_sold(h, v2_valid_ids, v2_hours, v1_valid_ids, v1_hours)
        if daily_sold < 1.5:
            continue
        daily_turnover = min(1.0, daily_sold / avg_qty)

        if cur_qty > avg_qty * 2.0 and cur_qty >= 20:
            flags.append("SELL_WALL")
        if daily_sold < 5.0:
            flags.append("LOW_LIQ")

        refs_48h = [calc_ref_price(r[3], r[4], r[7]) for r in h if snap_meta[r[0]][0] >= cutoff_48h]
        refs_old = [calc_ref_price(r[3], r[4], r[7]) for r in h if snap_meta[r[0]][0] < cutoff_48h]
        med_48h = int(statistics.median(refs_48h)) if refs_48h else fair_value
        if hours_span >= 48.0 and snaps_in_48h >= 20 and len(refs_48h) >= 8 and len(refs_old) >= 8:
            med_old = statistics.median(refs_old)
            if med_old > 0 and med_48h < med_old * 0.85:
                flags.append("DOWNTREND")
                fair_value = min(fair_value, med_48h)

        slot_prices = defaultdict(list)
        for r in h:
            _, wd, hr, *_ = snap_meta[r[0]]
            slot_prices[(wd, (hr // 4) * 4)].append(calc_ref_price(r[3], r[4], r[7]))
        slot_medians = {k: int(statistics.median(v)) for k, v in slot_prices.items()}
        best_buy_key = min(slot_medians, key=slot_medians.get)
        best_sell_key = max(slot_medians, key=slot_medians.get)
        target_sell = int(min(fair_value * 1.05, slot_medians[best_sell_key]))

        refs_72h_sorted = sorted(calc_ref_price(r[3], r[4], r[7]) for r in h_72h)
        if len(refs_72h_sorted) >= 4:
            target_sell = min(target_sell, percentile_sorted(refs_72h_sorted, 0.85))
        if "DOWNTREND" in flags:
            target_sell = min(target_sell, int(med_48h * 1.02))

        if hours_span >= 24.0 and len(h_72h) >= 6 and target_sell > 0:
            rebound_thr = target_sell * 0.95
            touched_blocks = set()
            touched_48h = False
            for r in h_72h:
                ts_r, _, hr_r, *_ = snap_meta[r[0]]
                if calc_ref_price(r[3], r[4], r[7]) >= rebound_thr:
                    touched_blocks.add((datetime.fromtimestamp(ts_r).date(), (hr_r // 4) * 4))
                    if ts_r >= cutoff_48h:
                        touched_48h = True
            if len(touched_blocks) < 2 or (hours_span >= 48.0 and not touched_48h):
                flags.append("NO_REBOUND")
                target_sell = min(target_sell, percentile_sorted(refs_72h_sorted, 0.65))

        expected_relists = min(5.0, max(0.25, (1.0 / max(daily_turnover, 0.05)) - 1.0))
        est_deposit = int(vendor_price * 0.30 * expected_relists)
        net_proceeds = target_sell * (1.0 - AH_CUT) - est_deposit
        if net_proceeds <= 0:
            continue

        max_roi_buy = int(net_proceeds / (1.0 + MIN_LIVE_TIER_ROI))
        hist_band_vals = sorted(fill_buy_row(r, is_bulk) for r in h)
        hist_p30 = percentile_sorted(hist_band_vals, ENTRY_BAND_PCT)
        max_tier_price = min(max_roi_buy, hist_p30) if (len(h) >= 12 and hist_p30 > 0) else max_roi_buy
        if max_tier_price <= 0:
            continue

        max_qty_target = max(1, int(min(cur_qty * 0.25, max(1.0, daily_sold * 0.35))))
        base_qty, _, _, _, avail_qty, book_tiers = walk_order_book(
            tiers, max_tier_price, max_qty_target, 10**12, min_unit_price=min_tier_price
        )
        rec_qty, avg_buy, max_buy, _, _, _ = walk_order_book(
            tiers, max_tier_price, max_qty_target, DEFAULT_MAX_INVEST_COPPER, min_unit_price=min_tier_price
        )
        if rec_qty <= 0 or avg_buy <= 0:
            continue

        net_profit = int(net_proceeds - avg_buy)
        if net_profit <= 0:
            continue

        total_profit_copper = net_profit * rec_qty
        if cur_qty >= 20 and cur_cnt >= 5 and rec_qty < 3 and total_profit_copper < 20000:
            continue

        if est_deposit > net_profit * 0.25:
            flags.append("HIGH_DEPOSIT")

        net_roi = (net_profit / avg_buy) * 100.0
        discount_pct = ((fair_value - avg_buy) / fair_value) * 100.0
        if net_roi < 8.0:
            continue

        cheaper_cnt = sum(1 for v in hist_band_vals if v < avg_buy)
        entry_pct = round((cheaper_cnt / len(hist_band_vals)) * 100.0, 1) if hist_band_vals else 50.0

        total_profit_g = total_profit_copper / 10000.0
        raw_score = (
            15.0 * sat(total_profit_g, 3.0)
            + 25.0 * sat(daily_turnover, 0.20)
            + 25.0 * sat(net_roi, 20.0)
            + 20.0 * sat(max(0.0, discount_pct), 15.0)
            + 15.0 * sat(daily_sold, 12.0)
        )
        penalty = (
            (12.0 if "SELL_WALL" in flags else 0.0)
            + (15.0 if "HIGH_DEPOSIT" in flags else 0.0)
            + (10.0 if "LOW_LIQ" in flags else 0.0)
            + (18.0 if "DOWNTREND" in flags else 0.0)
            + (12.0 if "NO_REBOUND" in flags else 0.0)
            + (20.0 if "BAIT" in flags else 0.0)
            + (25.0 if "SUFFIX_GEAR" in flags else 0.0)
        )
        score = max(1.0, min(99.0, raw_score - penalty))
        heatmap = {f"{wd}_{blk}": price for (wd, blk), price in slot_medians.items()}

        candidates.append(
            {
                "mode": "live", "item_id": item_id, "name": name, "quality": quality,
                "item_class": item_class, "icon_url": clean_icon, "ref_label": ref_label,
                "score": round(score, 1), "buy_now": avg_buy, "max_buy": max_buy,
                "cur_min": cur_min, "fair_value": fair_value, "target_sell": target_sell,
                "est_deposit": est_deposit, "net_profit": net_profit,
                "net_roi_pct": round(net_roi, 1), "daily_sold_est": round(daily_sold, 1),
                "flip_rate_pct": round(daily_turnover * 100.0, 1), "cur_qty": cur_qty,
                "bottom_qty": avail_qty, "base_rec_qty": max(1, base_qty), "rec_qty": rec_qty,
                "book": book_tiers, "entry_pct": entry_pct, "hist_min_p30": hist_p30,
                "best_buy_window": f"{WEEKDAYS_DE[best_buy_key[0]]} {best_buy_key[1]:02d}-{best_buy_key[1]+4:02d}h",
                "best_sell_window": f"{WEEKDAYS_DE[best_sell_key[0]]} {best_sell_key[1]:02d}-{best_sell_key[1]+4:02d}h",
                "flags": flags, "history": history_export, "heatmap": heatmap,
            }
        )

    top = select_diversified_pool(candidates, max_total=max_total)
    cyclic_top = (
        []
        if is_collecting
        else build_cycle_watchlist(
            hist_by_item, snap_meta, vendor_map, order_books, latest_ts, hours_span,
            snaps_in_48h, v2_valid_ids, v2_hours, v1_valid_ids, v1_hours, max_total=150,
        )
    )

    # Metadaten inkl. exakter API-Kaufpreise VOR dem NPC-Export nachladen
    priority_ids = [c["item_id"] for c in top] + [c["item_id"] for c in cyclic_top]
    fetch_missing_item_meta(
        conn, token,
        priority_ids=priority_ids,
        catalog_ids=all_latest_ids,
        vendor_ids=set(VENDOR_CATALOG.keys()),
    )

    vendor_map = load_vendor_map(cur)
    for bucket in (top, cyclic_top):
        for c in bucket:
            vm = vendor_map.get(c["item_id"])
            if vm:
                c["name"] = vm[0]
                c["quality"] = vm[2]
                c["item_class"] = vm[3] or ""
                c["icon_url"] = "" if vm[4] == "NONE" else (vm[4] or "")

    vendor_flips = build_vendor_flips(
        latest_map, hist_by_item, snap_meta, vendor_map, order_books,
        v2_valid_ids, v2_hours, v1_valid_ids, v1_hours,
    )

    named_items_cnt = cur.execute(
        "SELECT COUNT(*) FROM item_meta WHERE name NOT LIKE 'Item #%'"
    ).fetchone()[0]

    export_payload = {
        "market": "EU / Normal (PvE) / Allianz",
        "ruleset_id": RULESET_ID,
        "house_id": HOUSE_ID,
        "status": "collecting" if is_collecting else "ready",
        "updated_utc": latest_ts,
        "snapshots": len(snaps),
        "hours_span": round(hours_span, 1),
        "total_listings": latest_listings,
        "total_items_tracked": len(all_latest_ids),
        "named_items_count": named_items_cnt,
        "flips": top,
        "cyclic_flips": cyclic_top,
        "vendor_flips": vendor_flips,
    }

    with open(EXPORT_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(export_payload, f, ensure_ascii=False, separators=(",", ":"))
    print(
        f"[EXPORT OK] {len(top)} Live-Flips (VWAP), {len(cyclic_top)} Zyklus-Watchlist, "
        f"{len(vendor_flips)} NPC-Items, {len(all_latest_ids)} aktive Items ({named_items_cnt} benannt)."
    )


def main() -> None:
    conn = sqlite3.connect(DB_PATH)
    init_db(conn)
    token = get_oauth_token()
    sync_and_prune(conn, token)
    build_export(conn, token)


if __name__ == "__main__":
    main()
