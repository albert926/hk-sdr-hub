"""Free open-source aircraft & vessel metadata and photo enrichment with offline fallback."""

from __future__ import annotations

import asyncio
import json
import os
import re
from collections import OrderedDict
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import unquote

import httpx

USER_AGENT = "HK-SDR-Hub/2.1 (+https://github.com/albert926/hk-sdr-hub)"
MAX_CACHE_ITEMS = 500

_aircraft_cache: OrderedDict[str, Dict[str, Any]] = OrderedDict()
_vessel_cache: OrderedDict[str, Dict[str, Any]] = OrderedDict()

# ICAO 24-bit hex prefix blocks (Asia-Pacific & major international carriers)
_ICAO_BLOCKS: Tuple[Tuple[int, int, str], ...] = (
    (0x780000, 0x7BFFFF, "China / Hong Kong / Macao"),
    (0x899000, 0x8993FF, "Taiwan"),
    (0x840000, 0x87FFFF, "Japan"),
    (0x718000, 0x71FFFF, "South Korea"),
    (0x768000, 0x76FFFF, "Singapore"),
    (0x750000, 0x757FFF, "Malaysia"),
    (0x880000, 0x887FFF, "Thailand"),
    (0x888000, 0x88FFFF, "Vietnam"),
    (0x758000, 0x75FFFF, "Philippines"),
    (0x8A0000, 0x8A7FFF, "Indonesia"),
    (0x800000, 0x83FFFF, "India"),
    (0x7C0000, 0x7FFFFF, "Australia"),
    (0xC80000, 0xC87FFF, "New Zealand"),
    (0x896000, 0x896FFF, "United Arab Emirates"),
    (0x06A000, 0x06A3FF, "Qatar"),
    (0x400000, 0x43FFFF, "United Kingdom"),
    (0x3C0000, 0x3FFFFF, "Germany"),
    (0x380000, 0x3BFFFF, "France"),
    (0x480000, 0x487FFF, "Netherlands"),
    (0xA00000, 0xAFFFFF, "United States"),
    (0xC00000, 0xC3FFFF, "Canada"),
    (0x140000, 0x15FFFF, "Russia"),
)

# ITU Maritime Identification Digits (MID -> flag state)
_MID_FLAGS: Dict[str, str] = {
    "477": "Hong Kong SAR",
    "412": "China",
    "413": "China",
    "414": "China",
    "453": "Macao SAR",
    "416": "Taiwan",
    "563": "Singapore",
    "564": "Singapore",
    "565": "Singapore",
    "566": "Singapore",
    "431": "Japan",
    "432": "Japan",
    "440": "South Korea",
    "441": "South Korea",
    "533": "Malaysia",
    "567": "Thailand",
    "574": "Vietnam",
    "548": "Philippines",
    "525": "Indonesia",
    "419": "India",
    "503": "Australia",
    "351": "Panama",
    "352": "Panama",
    "353": "Panama",
    "354": "Panama",
    "355": "Panama",
    "356": "Panama",
    "357": "Panama",
    "370": "Panama",
    "371": "Panama",
    "372": "Panama",
    "373": "Panama",
    "374": "Panama",
    "636": "Liberia",
    "637": "Liberia",
    "538": "Marshall Islands",
    "308": "Bahamas",
    "309": "Bahamas",
    "311": "Bahamas",
    "248": "Malta",
    "249": "Malta",
    "215": "Malta",
    "229": "Malta",
    "256": "Malta",
    "209": "Cyprus",
    "210": "Cyprus",
    "212": "Cyprus",
    "232": "United Kingdom",
    "233": "United Kingdom",
    "234": "United Kingdom",
    "235": "United Kingdom",
    "310": "Bermuda",
    "319": "Cayman Islands",
    "244": "Netherlands",
    "245": "Netherlands",
    "246": "Netherlands",
    "257": "Norway",
    "258": "Norway",
    "259": "Norway",
    "219": "Denmark",
    "220": "Denmark",
    "211": "Germany",
    "218": "Germany",
    "226": "France",
    "227": "France",
    "228": "France",
    "247": "Italy",
    "237": "Greece",
    "239": "Greece",
    "240": "Greece",
    "241": "Greece",
    "366": "United States",
    "367": "United States",
    "368": "United States",
    "369": "United States",
    "338": "United States",
    "316": "Canada",
    "273": "Russia",
}


def decode_icao_country(icao_hex: str) -> str:
    try:
        val = int(icao_hex.strip(), 16)
    except ValueError:
        return "Unknown"
    for lo, hi, country in _ICAO_BLOCKS:
        if lo <= val <= hi:
            return country
    return "International"


def decode_mmsi_info(mmsi: str) -> Tuple[str, str]:
    """Return (flag_country, station_type) from a 9-digit MMSI."""
    s = mmsi.strip()
    if s.startswith("00"):
        mid = s[2:5]
        return _MID_FLAGS.get(mid, "Coastal"), "Coast / VTS Base Station"
    if s.startswith("99"):
        mid = s[2:5]
        return _MID_FLAGS.get(mid, "Navigation Aid"), "Aid to Navigation (AtoN)"
    if s.startswith("111"):
        mid = s[3:6]
        return _MID_FLAGS.get(mid, "SAR"), "SAR Aircraft"
    mid = s[:3]
    return _MID_FLAGS.get(mid, "International"), "Vessel"


def _put_cache(cache: OrderedDict[str, Dict[str, Any]], key: str, value: Dict[str, Any]) -> None:
    cache[key] = value
    cache.move_to_end(key)
    while len(cache) > MAX_CACHE_ITEMS:
        cache.popitem(last=False)


async def _fetch_json(client: httpx.AsyncClient, url: str, params: Optional[Dict[str, Any]] = None) -> Optional[dict]:
    try:
        resp = await client.get(url, params=params, headers={"User-Agent": USER_AGENT})
        if resp.status_code == 200:
            return resp.json()
    except Exception:
        pass
    return None


async def enrich_aircraft(icao_hex: str, callsign: Optional[str] = None) -> Dict[str, Any]:
    hex_u = icao_hex.strip().upper()
    cs_u = (callsign or "").strip().upper()
    cache_key = f"{hex_u}:{cs_u}"
    if cache_key in _aircraft_cache:
        _aircraft_cache.move_to_end(cache_key)
        return _aircraft_cache[cache_key]

    result: Dict[str, Any] = {
        "hex": hex_u,
        "country": decode_icao_country(hex_u),
        "registration": None,
        "manufacturer": None,
        "aircraft_type": None,
        "icao_type": None,
        "operator": None,
        "route": None,
        "photo_url": None,
        "photo_credit": None,
        "photo_link": None,
        "source": "offline",
    }

    async with httpx.AsyncClient(timeout=4.0, follow_redirects=True) as client:
        tasks = [
            _fetch_json(client, f"https://api.adsbdb.com/v0/aircraft/{hex_u}"),
            _fetch_json(client, f"https://api.planespotters.net/pub/photos/hex/{hex_u}"),
        ]
        if cs_u:
            tasks.append(_fetch_json(client, f"https://api.adsbdb.com/v0/callsign/{cs_u}"))

        responses = await asyncio.gather(*tasks, return_exceptions=True)
        ac_data = responses[0] if isinstance(responses[0], dict) else None
        photo_data = responses[1] if isinstance(responses[1], dict) else None
        cs_data = responses[2] if len(responses) > 2 and isinstance(responses[2], dict) else None

        if ac_data and isinstance(ac_data.get("response"), dict):
            ac = ac_data["response"].get("aircraft") or {}
            if isinstance(ac, dict):
                result["registration"] = ac.get("registration") or None
                result["manufacturer"] = ac.get("manufacturer") or None
                result["aircraft_type"] = ac.get("type") or None
                result["icao_type"] = ac.get("icao_type") or None
                result["operator"] = ac.get("registered_owner") or None
                if ac.get("registered_owner_country_name"):
                    result["country"] = ac["registered_owner_country_name"]
                result["source"] = "adsbdb"

        # Fallback to hexdb.io if adsbdb had no registration
        if not result["registration"]:
            hexdb = await _fetch_json(client, f"https://hexdb.io/api/v1/aircraft/{hex_u}")
            if isinstance(hexdb, dict) and (hexdb.get("Registration") or hexdb.get("Type")):
                result["registration"] = hexdb.get("Registration") or None
                result["manufacturer"] = result["manufacturer"] or hexdb.get("Manufacturer") or None
                result["aircraft_type"] = result["aircraft_type"] or hexdb.get("Type") or None
                result["icao_type"] = result["icao_type"] or hexdb.get("ICAOTypeCode") or None
                result["operator"] = result["operator"] or hexdb.get("RegisteredOwners") or None
                result["source"] = "hexdb"

        if cs_data and isinstance(cs_data.get("response"), dict):
            fr = cs_data["response"].get("flightroute") or {}
            if isinstance(fr, dict):
                airline = fr.get("airline") or {}
                if isinstance(airline, dict) and airline.get("name"):
                    result["operator"] = result["operator"] or airline["name"]
                orig = fr.get("origin") or {}
                dest = fr.get("destination") or {}
                if isinstance(orig, dict) and isinstance(dest, dict) and (orig.get("iata_code") or dest.get("iata_code")):
                    result["route"] = {
                        "origin_iata": orig.get("iata_code") or orig.get("icao_code"),
                        "origin_name": orig.get("name"),
                        "origin_city": orig.get("municipality"),
                        "dest_iata": dest.get("iata_code") or dest.get("icao_code"),
                        "dest_name": dest.get("name"),
                        "dest_city": dest.get("municipality"),
                    }

        if photo_data and isinstance(photo_data.get("photos"), list) and photo_data["photos"]:
            p0 = photo_data["photos"][0]
            if isinstance(p0, dict):
                thumb_lg = p0.get("thumbnail_large") or {}
                thumb_sm = p0.get("thumbnail") or {}
                result["photo_url"] = thumb_lg.get("src") or thumb_sm.get("src")
                result["photo_credit"] = p0.get("photographer")
                result["photo_link"] = p0.get("link")

    _put_cache(_aircraft_cache, cache_key, result)
    return result


_NON_PHOTO_HINTS = (
    "logo",
    "flag",
    "icon",
    "map",
    "diagram",
    "plan",
    "crest",
    "coat of arms",
    "badge",
    "emblem",
    "stamp",
    "chart",
    "silhouette",
    "route",
    "schema",
    "blueprint",
)

_MARITIME_HINTS = (
    "ship",
    "vessel",
    "ferry",
    "tug",
    "boat",
    "yacht",
    "catamaran",
    "tanker",
    "cargo",
    "container",
    "bulk",
    "barge",
    "cutter",
    "launch",
    "trawler",
    "cruise",
    "harbour",
    "harbor",
    "port",
    "marine",
    "maritime",
    "imo",
    "mmsi",
    "star ferry",
    "turbojet",
    "sun ferry",
)


def _clean_html(text: str) -> str:
    return re.sub(r"<[^>]+>", "", text or "").strip()


def _pick_best_commons_image(
    pages: Any,
    required_token: Optional[str] = None,
    require_maritime_context: bool = False,
) -> Optional[Dict[str, str]]:
    """Select the best ship photograph from Wikimedia Commons API pages."""
    if not isinstance(pages, dict):
        return None

    best: Optional[Tuple[int, Dict[str, str]]] = None
    req_low = required_token.lower().strip() if required_token else ""

    for page in pages.values():
        if not isinstance(page, dict):
            continue
        title = str(page.get("title") or "")
        title_low = title.lower()
        if any(bad in title_low for bad in _NON_PHOTO_HINTS):
            continue

        infos = page.get("imageinfo") or []
        if not infos or not isinstance(infos[0], dict):
            continue
        info = infos[0]
        mime = str(info.get("mime", "")).lower()
        if mime not in ("image/jpeg", "image/png", "image/webp"):
            continue

        photo_url = info.get("thumburl") or info.get("url")
        if not photo_url:
            continue

        ext = info.get("extmetadata") or {}
        desc = _clean_html((ext.get("ImageDescription") or {}).get("value") or "")
        cats = _clean_html((ext.get("Categories") or {}).get("value") or "")
        haystack = f"{title_low} {desc.lower()} {cats.lower()}"

        if req_low and req_low not in haystack:
            continue
        if require_maritime_context and not any(h in haystack for h in _MARITIME_HINTS):
            continue

        width = int(info.get("width") or 0)
        height = int(info.get("height") or 0)
        score = 0
        if mime == "image/jpeg":
            score += 30
        if width >= 400 and height >= 250:
            score += 25
        if width >= height:
            score += 20
        if req_low and req_low in title_low:
            score += 25
        if any(h in title_low for h in _MARITIME_HINTS):
            score += 10

        artist = _clean_html((ext.get("Artist") or {}).get("value") or "") or "Wikimedia Commons"
        candidate = {
            "photo_url": str(photo_url),
            "photo_credit": artist[:60],
            "photo_link": str(info.get("descriptionurl") or ""),
        }
        if best is None or score > best[0]:
            best = (score, candidate)

    return best[1] if best else None


async def _fetch_marinesia_profile(
    client: httpx.AsyncClient, mmsi_s: str
) -> Optional[Dict[str, Any]]:
    """Optional free-tier Marinesia MMSI profile lookup when MARINESIA_API_KEY is configured."""
    api_key = os.getenv("MARINESIA_API_KEY", "").strip()
    if not api_key or not mmsi_s.isdigit():
        return None
    data = await _fetch_json(
        client,
        f"https://api.marinesia.com/api/v1/vessel/{int(mmsi_s)}/profile",
        params={"key": api_key},
    )
    if not isinstance(data, dict) or data.get("error"):
        return None
    payload = data.get("data")
    return payload if isinstance(payload, dict) else None


async def _query_wikidata_vessel(
    client: httpx.AsyncClient, mmsi_s: str, imo: Optional[int]
) -> Dict[str, Optional[str]]:
    """Query Wikidata SPARQL by MMSI (P587) and/or IMO (P458) for image (P18), Commons category (P373), and IMO."""
    clauses: List[str] = []
    if mmsi_s.isdigit():
        clauses.append(f'{{ ?ship wdt:P587 "{mmsi_s}". }}')
        trimmed = mmsi_s.lstrip("0")
        if trimmed and trimmed != mmsi_s:
            clauses.append(f'{{ ?ship wdt:P587 "{trimmed}". }}')
    if imo and imo > 0:
        clauses.append(f'{{ ?ship wdt:P458 "{imo}". }}')
    if not clauses:
        return {}

    union_block = " UNION ".join(clauses)
    sparql = (
        "SELECT ?ship ?image ?commonsCat ?imoVal WHERE { "
        f"{union_block} "
        "OPTIONAL { ?ship wdt:P18 ?image. } "
        "OPTIONAL { ?ship wdt:P373 ?commonsCat. } "
        "OPTIONAL { ?ship wdt:P458 ?imoVal. } "
        "} LIMIT 5"
    )
    try:
        resp = await client.get(
            "https://query.wikidata.org/sparql",
            params={"query": sparql, "format": "json"},
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/sparql-results+json",
            },
        )
        if resp.status_code != 200:
            return {}
        bindings = (resp.json().get("results") or {}).get("bindings") or []
    except Exception:
        return {}

    out: Dict[str, Optional[str]] = {
        "image_file": None,
        "commons_cat": None,
        "imo": None,
        "entity_url": None,
    }
    for row in bindings:
        if not isinstance(row, dict):
            continue
        if not out["entity_url"] and row.get("ship", {}).get("value"):
            out["entity_url"] = str(row["ship"]["value"])
        if not out["imo"] and row.get("imoVal", {}).get("value"):
            raw_imo = str(row["imoVal"]["value"]).strip()
            if raw_imo.isdigit():
                out["imo"] = raw_imo
        if not out["commons_cat"] and row.get("commonsCat", {}).get("value"):
            out["commons_cat"] = str(row["commonsCat"]["value"]).strip()
        if not out["image_file"] and row.get("image", {}).get("value"):
            img_url = str(row["image"]["value"])
            if "/Special:FilePath/" in img_url:
                out["image_file"] = unquote(img_url.split("/Special:FilePath/", 1)[1])
            elif img_url.startswith("http"):
                out["image_file"] = img_url
    return out


async def _fetch_commons_file(
    client: httpx.AsyncClient, filename: str
) -> Optional[Dict[str, str]]:
    """Resolve a Wikimedia Commons filename to a 640px thumbnail + attribution."""
    if not filename:
        return None
    if filename.startswith("http"):
        return {
            "photo_url": filename,
            "photo_credit": "Wikimedia Commons",
            "photo_link": filename,
        }
    title = filename if filename.startswith("File:") else f"File:{filename}"
    data = await _fetch_json(
        client,
        "https://commons.wikimedia.org/w/api.php",
        params={
            "action": "query",
            "titles": title,
            "prop": "imageinfo",
            "iiprop": "url|mime|size|extmetadata",
            "iiurlwidth": "640",
            "format": "json",
        },
    )
    return _pick_best_commons_image((data or {}).get("query", {}).get("pages"))


async def _fetch_commons_category_photo(
    client: httpx.AsyncClient, category_name: str
) -> Optional[Dict[str, str]]:
    """Fetch the best vessel photograph from a Wikimedia Commons category (e.g. 'IMO 9417141')."""
    if not category_name:
        return None
    cat_title = category_name if category_name.startswith("Category:") else f"Category:{category_name}"
    data = await _fetch_json(
        client,
        "https://commons.wikimedia.org/w/api.php",
        params={
            "action": "query",
            "generator": "categorymembers",
            "gcmtitle": cat_title,
            "gcmtype": "file",
            "gcmlimit": "8",
            "prop": "imageinfo",
            "iiprop": "url|mime|size|extmetadata",
            "iiurlwidth": "640",
            "format": "json",
        },
    )
    return _pick_best_commons_image((data or {}).get("query", {}).get("pages"))


async def _fetch_flickr_public_photo(
    client: httpx.AsyncClient, tag: str
) -> Optional[Dict[str, str]]:
    """Query Flickr's free unauthenticated public tag feed (e.g. tags=imo9417141 or mmsi477123456)."""
    if not tag:
        return None
    try:
        resp = await client.get(
            "https://www.flickr.com/services/feeds/photos_public.gne",
            params={"tags": tag, "format": "json", "nojsoncallback": "1"},
            headers={"User-Agent": USER_AGENT},
        )
        if resp.status_code != 200:
            return None
        # Flickr public JSON feed occasionally emits invalid \' escapes
        raw = resp.text.replace("\\'", "'")
        data = json.loads(raw)
    except Exception:
        return None

    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, list) or not items:
        return None

    for item in items[:5]:
        if not isinstance(item, dict):
            continue
        media = item.get("media") or {}
        img_url = str(media.get("m") or "").strip()
        if not img_url:
            continue
        # Upgrade _m.jpg (240px) to _z.jpg (640px) for crisp card display
        if img_url.endswith("_m.jpg"):
            img_url = img_url[:-6] + "_z.jpg"
        author_raw = str(item.get("author") or "").strip()
        m_auth = re.search(r'\("([^"]+)"\)', author_raw)
        author = (m_auth.group(1) if m_auth else author_raw) or "Flickr"
        return {
            "photo_url": img_url,
            "photo_credit": author[:60],
            "photo_link": str(item.get("link") or ""),
        }
    return None


async def enrich_vessel(
    mmsi: str,
    shipname: Optional[str] = None,
    imo: Optional[int] = None,
) -> Dict[str, Any]:
    mmsi_s = mmsi.strip().zfill(9)
    name_clean = re.sub(r"[^A-Za-z0-9 \-]", "", (shipname or "")).strip()
    cache_key = f"{mmsi_s}:{imo or ''}:{name_clean.upper()}"
    if cache_key in _vessel_cache:
        _vessel_cache.move_to_end(cache_key)
        return _vessel_cache[cache_key]

    flag_country, station_type = decode_mmsi_info(mmsi_s)
    resolved_imo: Optional[int] = imo if (imo and imo > 0) else None
    result: Dict[str, Any] = {
        "mmsi": mmsi_s,
        "imo": resolved_imo,
        "flag_country": flag_country,
        "station_type": station_type,
        "photo_url": None,
        "photo_credit": None,
        "photo_link": None,
        "source": "itu_mid",
    }

    def _apply_photo(photo: Dict[str, str], source: str) -> None:
        result["photo_url"] = photo["photo_url"]
        result["photo_credit"] = photo.get("photo_credit")
        result["photo_link"] = photo.get("photo_link") or None
        result["source"] = source

    async with httpx.AsyncClient(timeout=5.0, follow_redirects=True) as client:
        # Stage 0: Optional free-tier Marinesia profile (MMSI -> IMO + image) if key is configured
        marinesia = await _fetch_marinesia_profile(client, mmsi_s)
        if marinesia:
            if not resolved_imo and str(marinesia.get("imo") or "").isdigit():
                m_imo = int(marinesia["imo"])
                if m_imo > 0:
                    resolved_imo = m_imo
                    result["imo"] = resolved_imo
            if not name_clean and marinesia.get("name"):
                name_clean = re.sub(r"[^A-Za-z0-9 \-]", "", str(marinesia["name"])).strip()
            m_img = str(marinesia.get("image") or "").strip()
            if m_img.startswith(("http://", "https://")):
                _apply_photo(
                    {
                        "photo_url": m_img,
                        "photo_credit": "Marinesia",
                        "photo_link": f"https://www.vesselfinder.com/vessels?name={mmsi_s}",
                    },
                    "marinesia",
                )

        # Stage 1: Wikidata SPARQL lookup by MMSI (P587) / IMO (P458)
        wd_commons_cat: Optional[str] = None
        if not result["photo_url"]:
            wd = await _query_wikidata_vessel(client, mmsi_s, resolved_imo)
            if not resolved_imo and wd.get("imo") and wd["imo"].isdigit():
                resolved_imo = int(wd["imo"])
                result["imo"] = resolved_imo
            wd_commons_cat = wd.get("commons_cat")
            if wd.get("image_file"):
                photo = await _fetch_commons_file(client, wd["image_file"])
                if photo:
                    _apply_photo(photo, "wikidata")

        # Stage 2: Wikimedia Commons direct category lookup (Category:IMO <imo> & Wikidata P373)
        if not result["photo_url"]:
            categories: List[str] = []
            if resolved_imo and resolved_imo > 0:
                categories.append(f"IMO {resolved_imo}")
            if wd_commons_cat and wd_commons_cat not in categories:
                categories.append(wd_commons_cat)
            for cat in categories:
                photo = await _fetch_commons_category_photo(client, cat)
                if photo:
                    _apply_photo(photo, "wikimedia_category")
                    break

        # Stage 3: Flickr free public tag feed by imo<num> / mmsi<num>
        if not result["photo_url"]:
            flickr_tags: List[str] = []
            if resolved_imo and resolved_imo > 0:
                flickr_tags.append(f"imo{resolved_imo}")
            if mmsi_s.isdigit():
                flickr_tags.append(f"mmsi{mmsi_s}")
            for tag in flickr_tags:
                photo = await _fetch_flickr_public_photo(client, tag)
                if photo:
                    _apply_photo(photo, "flickr")
                    break

        # Stage 4: Wikimedia Commons search (MMSI, unquoted IMO, and maritime-filtered vessel name)
        if not result["photo_url"]:
            search_specs: List[Tuple[str, Optional[str], bool]] = []
            if mmsi_s.isdigit():
                search_specs.append((f"MMSI {mmsi_s}", mmsi_s, False))
            if resolved_imo and resolved_imo > 0:
                search_specs.append((f"IMO {resolved_imo}", str(resolved_imo), False))
            if len(name_clean) >= 4 and not name_clean.isdigit():
                search_specs.append(
                    (
                        f'"{name_clean}" (ship OR ferry OR vessel OR tug OR boat OR catamaran)',
                        name_clean,
                        True,
                    )
                )

            for query, req_token, req_maritime in search_specs:
                data = await _fetch_json(
                    client,
                    "https://commons.wikimedia.org/w/api.php",
                    params={
                        "action": "query",
                        "generator": "search",
                        "gsrsearch": query,
                        "gsrnamespace": "6",
                        "gsrlimit": "6",
                        "prop": "imageinfo",
                        "iiprop": "url|mime|size|extmetadata",
                        "iiurlwidth": "640",
                        "format": "json",
                    },
                )
                photo = _pick_best_commons_image(
                    (data or {}).get("query", {}).get("pages"),
                    required_token=req_token,
                    require_maritime_context=req_maritime,
                )
                if photo:
                    _apply_photo(photo, "wikimedia")
                    break

    _put_cache(_vessel_cache, cache_key, result)
    return result


def _is_public_ip(ip_str: Optional[str]) -> bool:
    if not ip_str:
        return False
    import ipaddress

    try:
        addr = ipaddress.ip_address(ip_str.strip())
        return addr.is_global
    except ValueError:
        return False


async def lookup_ip_location(client_ip: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Best-effort approximate location lookup via public IP when browser GPS is unavailable."""
    ip_arg = client_ip.strip() if _is_public_ip(client_ip) else ""
    providers = [
        ("ipinfo", f"https://ipinfo.io/{ip_arg}/json" if ip_arg else "https://ipinfo.io/json", {}),
        (
            "cloudflare",
            "https://speed.cloudflare.com/meta",
            {"Referer": "https://speed.cloudflare.com/"},
        ),
        ("ipwho", f"https://ipwho.is/{ip_arg}" if ip_arg else "https://ipwho.is/", {}),
    ]
    async with httpx.AsyncClient(
        timeout=httpx.Timeout(4.5),
        headers={"User-Agent": USER_AGENT},
        follow_redirects=True,
    ) as client:
        for kind, url, extra_headers in providers:
            try:
                resp = await client.get(url, headers=extra_headers)
                if resp.status_code != 200:
                    continue
                data = resp.json()
                if not isinstance(data, dict) or not data:
                    continue
                if data.get("success") is False or data.get("error"):
                    continue

                lat_f: Optional[float] = None
                lon_f: Optional[float] = None
                if kind == "ipinfo" and isinstance(data.get("loc"), str) and "," in data["loc"]:
                    parts = data["loc"].split(",", 1)
                    lat_f = float(parts[0].strip())
                    lon_f = float(parts[1].strip())
                elif data.get("latitude") is not None and data.get("longitude") is not None:
                    lat_f = float(data["latitude"])
                    lon_f = float(data["longitude"])

                if lat_f is None or lon_f is None:
                    continue
                if not (-90.0 <= lat_f <= 90.0 and -180.0 <= lon_f <= 180.0):
                    continue

                city = str(data.get("city") or "").strip()
                region = str(data.get("region") or "").strip()
                country = str(data.get("country") or data.get("country_name") or "").strip()
                label = ", ".join(p for p in (city, region, country) if p) or "Approximate IP location"
                return {
                    "lat": round(lat_f, 5),
                    "lon": round(lon_f, 5),
                    "source": "ip_geo",
                    "accuracy_m": 5000,
                    "label": label,
                }
            except Exception:
                continue
    return None
