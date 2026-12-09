"""Free open-source aircraft & vessel metadata and photo enrichment with offline fallback."""

from __future__ import annotations

import asyncio
import re
from collections import OrderedDict
from typing import Any, Dict, Optional, Tuple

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
    result: Dict[str, Any] = {
        "mmsi": mmsi_s,
        "imo": imo if (imo and imo > 0) else None,
        "flag_country": flag_country,
        "station_type": station_type,
        "photo_url": None,
        "photo_credit": None,
        "photo_link": None,
        "source": "itu_mid",
    }

    search_terms = []
    if imo and imo > 0:
        search_terms.append(f'"IMO {imo}"')
    if len(name_clean) >= 3 and not name_clean.isdigit():
        search_terms.append(f'"{name_clean}" ship')

    if search_terms:
        async with httpx.AsyncClient(timeout=4.0, follow_redirects=True) as client:
            for query in search_terms:
                data = await _fetch_json(
                    client,
                    "https://commons.wikimedia.org/w/api.php",
                    params={
                        "action": "query",
                        "generator": "search",
                        "gsrsearch": query,
                        "gsrnamespace": "6",
                        "gsrlimit": "4",
                        "prop": "imageinfo",
                        "iiprop": "url|mime|extmetadata",
                        "iiurlwidth": "640",
                        "format": "json",
                    },
                )
                pages = (data or {}).get("query", {}).get("pages")
                if not isinstance(pages, dict):
                    continue
                for page in pages.values():
                    infos = page.get("imageinfo") or []
                    if not infos:
                        continue
                    info = infos[0]
                    mime = str(info.get("mime", "")).lower()
                    if mime not in ("image/jpeg", "image/png", "image/webp"):
                        continue
                    photo_url = info.get("thumburl") or info.get("url")
                    if not photo_url:
                        continue
                    ext = info.get("extmetadata") or {}
                    artist_html = (ext.get("Artist") or {}).get("value") or ""
                    artist = re.sub(r"<[^>]+>", "", artist_html).strip() or "Wikimedia Commons"
                    result["photo_url"] = photo_url
                    result["photo_credit"] = artist[:60]
                    result["photo_link"] = info.get("descriptionurl")
                    result["source"] = "wikimedia"
                    break
                if result["photo_url"]:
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
