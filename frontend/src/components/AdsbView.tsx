import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import {
  Check,
  Copy,
  Crosshair,
  ExternalLink,
  List,
  LocateFixed,
  Navigation,
  Plane,
  Radio,
  Satellite,
  X,
} from 'lucide-react';
import { api } from '../api';
import { MAP_STYLES, MapStyleId, getMapStyle } from '../mapStyles';
import { AdsbSnapshot, AircraftEnrichment, AircraftRecord, HardwareStatus } from '../types';
import { MapStylePicker } from './MapStylePicker';

interface AdsbViewProps {
  status: HardwareStatus | null;
  snapshot: AdsbSnapshot;
  onStartAdsb: () => void;
  onLocateDevice: () => void;
  onLocateV4lGps: () => void;
  gpsBusy: boolean;
  gpsNotice: string | null;
  coachNode: React.ReactNode;
}

const VHHH_POS: [number, number] = [22.308, 113.9185];
const RANGE_RINGS_NM = [10, 25, 50, 100];

function altColor(altFt: number | null, selected: boolean): string {
  if (selected) return '#38a3b8';
  if (altFt === null) return '#a1a1a6';
  if (altFt < 5000) return '#4cc38a';
  if (altFt < 18000) return '#ededed';
  return '#7cc4d3';
}

function makePlaneIcon(track: number | null, altFt: number | null, selected: boolean): L.DivIcon {
  const angle = track ?? 0;
  const fill = altColor(altFt, selected);
  const size = selected ? 26 : 22;
  const ring = selected
    ? `<circle cx="12" cy="12" r="10.5" fill="none" stroke="#38a3b8" stroke-width="1.3" stroke-dasharray="3 2"/>`
    : '';
  const html = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" style="transform: rotate(${angle}deg); display:block;">
    ${ring}
    <path d="M12 2L14 9.2L20.5 13V15L14 13.2V18L16.5 19.8V21L12 19.8L7.5 21V19.8L10 18V13.2L3.5 15V13L10 9.2L12 2Z" fill="${fill}" stroke="#0f0f10" stroke-width="0.8"/>
  </svg>`;
  return L.divIcon({
    html,
    className: 'hk-plane-icon',
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

export const AdsbView: React.FC<AdsbViewProps> = ({
  status,
  snapshot,
  onStartAdsb,
  onLocateDevice,
  onLocateV4lGps,
  gpsBusy,
  gpsNotice,
  coachNode,
}) => {
  const mapElRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileLayerRef = useRef<L.TileLayer | null>(null);
  const aircraftLayerRef = useRef<L.LayerGroup | null>(null);
  const trailLayerRef = useRef<L.LayerGroup | null>(null);
  const refLayerRef = useRef<L.LayerGroup | null>(null);

  const [selectedHex, setSelectedHex] = useState<string | null>(null);
  const [enrichment, setEnrichment] = useState<AircraftEnrichment | null>(null);
  const [enrichLoading, setEnrichLoading] = useState(false);
  const [copiedCoords, setCopiedCoords] = useState(false);

  const [filterQuery, setFilterQuery] = useState('');
  const [mapStyleId, setMapStyleId] = useState<MapStyleId>(() => {
    const saved = localStorage.getItem('hk_sdr_map_style') as MapStyleId | null;
    return saved && MAP_STYLES.some((s) => s.id === saved) ? saved : 'dark_lowkey';
  });
  const [showRings, setShowRings] = useState(true);
  const [showTrails, setShowTrails] = useState(true);
  const [locateMenuOpen, setLocateMenuOpen] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  const userLat = status?.user_lat ?? 22.3193;
  const userLon = status?.user_lon ?? 114.1694;
  const isRunning = status?.mode === 'adsb' && snapshot.running;
  const activeStyle = getMapStyle(mapStyleId);

  const filteredAircraft = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return snapshot.aircraft;
    return snapshot.aircraft.filter(
      (a) =>
        a.hex.toLowerCase().includes(q) ||
        (a.callsign && a.callsign.toLowerCase().includes(q)) ||
        (a.squawk && a.squawk.includes(q))
    );
  }, [snapshot.aircraft, filterQuery]);

  const selectedAircraft: AircraftRecord | null = useMemo(() => {
    if (!selectedHex) return null;
    return snapshot.aircraft.find((a) => a.hex === selectedHex) || null;
  }, [snapshot.aircraft, selectedHex]);

  // Fetch free open-source metadata & Planespotters photo when an aircraft is selected
  useEffect(() => {
    if (!selectedHex) {
      setEnrichment(null);
      return;
    }
    let cancelled = false;
    setEnrichLoading(true);
    const callsign = selectedAircraft?.callsign ?? null;
    api
      .enrichAircraft(selectedHex, callsign)
      .then((res) => {
        if (!cancelled) setEnrichment(res);
      })
      .catch(() => {
        if (!cancelled) setEnrichment(null);
      })
      .finally(() => {
        if (!cancelled) setEnrichLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedHex, selectedAircraft?.callsign]);

  useEffect(() => {
    if (!mapElRef.current || mapRef.current) return;

    const map = L.map(mapElRef.current, {
      center: [userLat, userLon],
      zoom: 10,
      zoomControl: true,
      attributionControl: true,
    });

    const spec = getMapStyle(mapStyleId);
    tileLayerRef.current = L.tileLayer(spec.url, {
      attribution: spec.attribution,
      subdomains: spec.subdomains || 'abc',
      maxZoom: spec.maxZoom,
    }).addTo(map);

    refLayerRef.current = L.layerGroup().addTo(map);
    trailLayerRef.current = L.layerGroup().addTo(map);
    aircraftLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    const ro = new ResizeObserver(() => {
      map.invalidateSize();
    });
    ro.observe(mapElRef.current);

    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      tileLayerRef.current = null;
    };
  }, []);

  // Swap tile layer dynamically when user picks a map mode
  useEffect(() => {
    localStorage.setItem('hk_sdr_map_style', mapStyleId);
    const map = mapRef.current;
    if (!map) return;
    if (tileLayerRef.current) {
      map.removeLayer(tileLayerRef.current);
    }
    const spec = getMapStyle(mapStyleId);
    tileLayerRef.current = L.tileLayer(spec.url, {
      attribution: spec.attribution,
      subdomains: spec.subdomains || 'abc',
      maxZoom: spec.maxZoom,
    }).addTo(map);
    tileLayerRef.current.bringToBack();
  }, [mapStyleId]);

  useEffect(() => {
    const refLayer = refLayerRef.current;
    if (!refLayer) return;
    refLayer.clearLayers();

    const center: [number, number] = [userLat, userLon];
    if (showRings) {
      RANGE_RINGS_NM.forEach((nm) => {
        const meters = nm * 1852;
        L.circle(center, {
          radius: meters,
          color: 'rgba(56, 163, 184, 0.25)',
          weight: 1,
          dashArray: '4 4',
          fill: false,
          interactive: false,
        }).addTo(refLayer);

        const labelLat = userLat + meters / 111320;
        L.marker([labelLat, userLon], {
          interactive: false,
          icon: L.divIcon({
            className: 'hk-ring-label',
            html: `<span>${nm} nm</span>`,
            iconSize: [44, 16],
            iconAnchor: [22, 8],
          }),
        }).addTo(refLayer);
      });
    }

    L.circleMarker(center, {
      radius: 5,
      color: '#4cc38a',
      weight: 2,
      fillColor: '#141415',
      fillOpacity: 1,
    })
      .bindTooltip(`Receiver (${userLat.toFixed(4)}, ${userLon.toFixed(4)})`, {
        direction: 'top',
        className: 'hk-marker-tooltip',
      })
      .addTo(refLayer);

    L.circleMarker(VHHH_POS, {
      radius: 5,
      color: '#38a3b8',
      weight: 1.5,
      fillColor: '#141415',
      fillOpacity: 1,
    })
      .bindTooltip('VHHH Chek Lap Kok', {
        permanent: false,
        direction: 'top',
        className: 'hk-marker-tooltip',
      })
      .addTo(refLayer);
  }, [userLat, userLon, showRings]);

  useEffect(() => {
    const acLayer = aircraftLayerRef.current;
    const trLayer = trailLayerRef.current;
    if (!acLayer || !trLayer) return;

    acLayer.clearLayers();
    trLayer.clearLayers();

    snapshot.aircraft.forEach((ac) => {
      const isSelected = ac.hex === selectedHex;
      if (showTrails && ac.trail.length >= 2 && (isSelected || ac.lat !== null)) {
        L.polyline(ac.trail, {
          color: isSelected ? '#38a3b8' : 'rgba(237, 237, 237, 0.22)',
          weight: isSelected ? 2 : 1,
          opacity: isSelected ? 0.9 : 0.6,
        }).addTo(trLayer);
      }

      if (ac.lat !== null && ac.lon !== null) {
        const marker = L.marker([ac.lat, ac.lon], {
          icon: makePlaneIcon(ac.track_deg, ac.alt_ft, isSelected),
        });
        const label = ac.callsign || ac.hex;
        const altStr = ac.alt_ft !== null ? `${ac.alt_ft.toLocaleString()} ft` : 'Alt —';
        marker.bindTooltip(`${label} · ${altStr}`, {
          direction: 'top',
          offset: [0, -10],
          className: 'hk-marker-tooltip',
        });
        marker.on('click', () => setSelectedHex(ac.hex));
        marker.addTo(acLayer);
      }
    });
  }, [snapshot.aircraft, selectedHex, showTrails]);

  const handleSelectRow = (ac: AircraftRecord) => {
    setSelectedHex(ac.hex);
    setMobileDrawerOpen(false);
    if (ac.lat !== null && ac.lon !== null && mapRef.current) {
      mapRef.current.panTo([ac.lat, ac.lon], { animate: true });
    }
  };

  const handleCopyTargetGps = (lat: number, lon: number) => {
    const text = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedCoords(true);
    window.setTimeout(() => setCopiedCoords(false), 1800);
  };

  const sidebarContent = (
    <>
      {selectedAircraft && (
        <div className="p-4 border-b border-[#ededed]/[0.08] bg-[#19191b] shrink-0 space-y-3 max-h-[55%] overflow-y-auto">
          {/* Aircraft Photo Header */}
          <div className="relative h-32 rounded-[10px] overflow-hidden bg-[#0f0f10] border border-[#ededed]/[0.08] flex items-center justify-center">
            {enrichment?.photo_url ? (
              <>
                <img
                  src={enrichment.photo_url}
                  alt={enrichment.aircraft_type || selectedAircraft.callsign || selectedAircraft.hex}
                  className="w-full h-full object-cover"
                />
                {enrichment.photo_credit && (
                  <a
                    href={enrichment.photo_link || '#'}
                    target="_blank"
                    rel="noreferrer"
                    className="absolute bottom-1.5 right-1.5 px-2 py-0.5 rounded-[4px] bg-[#0f0f10]/80 text-[11px] text-[#a1a1a6] hover:text-[#ededed] flex items-center gap-1"
                  >
                    <span>© {enrichment.photo_credit}</span>
                    <ExternalLink className="w-3 h-3 stroke-[1.5]" />
                  </a>
                )}
              </>
            ) : (
              <div className="flex flex-col items-center gap-1.5 text-[#85858b]">
                <Plane className="w-6 h-6 stroke-[1.5]" />
                <span className="text-[11px]">
                  {enrichLoading ? 'Looking up airframe...' : 'No photo indexed'}
                </span>
              </div>
            )}

            <button
              type="button"
              onClick={() => setSelectedHex(null)}
              className="absolute top-2 right-2 w-7 h-7 rounded-[6px] bg-[#0f0f10]/80 hover:bg-[#232325] text-[#ededed] flex items-center justify-center cursor-pointer"
              aria-label="Close aircraft inspector"
            >
              <X className="w-4 h-4 stroke-[1.5]" />
            </button>
          </div>

          {/* Identity & Route */}
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="text-[15px] font-medium text-[#ededed] font-mono-num">
                {selectedAircraft.callsign || selectedAircraft.hex}
              </div>
              {enrichment?.registration && (
                <span className="px-2 py-0.5 rounded-[4px] bg-[#232325] border border-[#ededed]/[0.1] text-[12px] font-mono-num text-[#38a3b8]">
                  {enrichment.registration}
                </span>
              )}
            </div>

            <div className="text-[12px] text-[#a1a1a6] mt-0.5">
              {enrichment?.operator ? `${enrichment.operator} · ` : ''}
              {enrichment?.aircraft_type ||
                (enrichment?.icao_type ? `Type ${enrichment.icao_type}` : enrichment?.country || `ICAO ${selectedAircraft.hex}`)}
            </div>

            {enrichment?.route && (
              <div className="mt-2 px-2.5 py-1.5 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06] flex items-center justify-between text-[12px]">
                <span className="font-mono-num font-medium text-[#ededed]">
                  {enrichment.route.origin_iata || '—'}
                </span>
                <span className="text-[#85858b] truncate px-2">
                  {enrichment.route.origin_city || ''} → {enrichment.route.dest_city || ''}
                </span>
                <span className="font-mono-num font-medium text-[#ededed]">
                  {enrichment.route.dest_iata || '—'}
                </span>
              </div>
            )}
          </div>

          {/* Target GPS Location */}
          {selectedAircraft.lat !== null && selectedAircraft.lon !== null && (
            <div className="px-2.5 py-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06] flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[11px] text-[#85858b]">Target GPS location</div>
                <div className="text-[12px] font-mono-num text-[#ededed] truncate">
                  {selectedAircraft.lat.toFixed(5)}, {selectedAircraft.lon.toFixed(5)}
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => handleCopyTargetGps(selectedAircraft.lat!, selectedAircraft.lon!)}
                  className="h-7 px-2 rounded-[6px] bg-[#232325] hover:bg-[#2c2c2f] text-[11px] text-[#ededed] flex items-center gap-1 cursor-pointer"
                  title="Copy coordinates"
                >
                  {copiedCoords ? (
                    <Check className="w-3.5 h-3.5 text-[#4cc38a] stroke-[1.5]" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 stroke-[1.5]" />
                  )}
                  <span>{copiedCoords ? 'Copied' : 'Copy'}</span>
                </button>
                <a
                  href={`https://www.openstreetmap.org/?mlat=${selectedAircraft.lat}&mlon=${selectedAircraft.lon}#map=12/${selectedAircraft.lat}/${selectedAircraft.lon}`}
                  target="_blank"
                  rel="noreferrer"
                  className="h-7 px-2 rounded-[6px] bg-[#232325] hover:bg-[#2c2c2f] text-[11px] text-[#a1a1a6] hover:text-[#ededed] flex items-center"
                  title="Open target location on OpenStreetMap"
                >
                  <ExternalLink className="w-3.5 h-3.5 stroke-[1.5]" />
                </a>
              </div>
            </div>
          )}

          {/* Telemetry grid */}
          <div className="grid grid-cols-3 gap-2 text-[12px]">
            <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
              <div className="text-[11px] text-[#85858b]">Altitude</div>
              <div className="font-mono-num text-[#ededed] mt-0.5">
                {selectedAircraft.alt_ft !== null
                  ? `${selectedAircraft.alt_ft.toLocaleString()} ft`
                  : '—'}
              </div>
            </div>
            <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
              <div className="text-[11px] text-[#85858b]">Speed</div>
              <div className="font-mono-num text-[#ededed] mt-0.5">
                {selectedAircraft.gs_kt !== null ? `${selectedAircraft.gs_kt} kt` : '—'}
              </div>
            </div>
            <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
              <div className="text-[11px] text-[#85858b]">V/Rate</div>
              <div className="font-mono-num text-[#ededed] mt-0.5">
                {selectedAircraft.vrate_fpm !== null
                  ? `${selectedAircraft.vrate_fpm > 0 ? '+' : ''}${selectedAircraft.vrate_fpm}`
                  : '—'}
              </div>
            </div>
            <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
              <div className="text-[11px] text-[#85858b]">Heading</div>
              <div className="font-mono-num text-[#ededed] mt-0.5 flex items-center gap-1">
                <Navigation
                  className="w-3 h-3 text-[#38a3b8] stroke-[1.5]"
                  style={{
                    transform: `rotate(${selectedAircraft.track_deg ?? 0}deg)`,
                  }}
                />
                <span>
                  {selectedAircraft.track_deg !== null ? `${selectedAircraft.track_deg}°` : '—'}
                </span>
              </div>
            </div>
            <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
              <div className="text-[11px] text-[#85858b]">Distance</div>
              <div className="font-mono-num text-[#ededed] mt-0.5">
                {selectedAircraft.dist_nm !== null ? `${selectedAircraft.dist_nm} nm` : '—'}
              </div>
            </div>
            <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
              <div className="text-[11px] text-[#85858b]">Squawk / RSSI</div>
              <div className="font-mono-num text-[#ededed] mt-0.5 truncate">
                {selectedAircraft.squawk || '—'} ·{' '}
                {selectedAircraft.rssi_dbfs !== null ? `${selectedAircraft.rssi_dbfs}` : '—'}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between text-[11px] font-mono-num text-[#85858b]">
            <span>ICAO {selectedAircraft.hex}</span>
            <span>{enrichment?.country || 'Unknown'}</span>
          </div>
        </div>
      )}

      <div className="p-3 border-b border-[#ededed]/[0.08] shrink-0">
        <input
          type="text"
          value={filterQuery}
          onChange={(e) => setFilterQuery(e.target.value)}
          placeholder="Filter callsign or ICAO"
          className="w-full h-8 px-2.5 rounded-[8px] bg-[#19191b] border border-[#ededed]/[0.08] text-[13px] text-[#ededed] placeholder-[#85858b] focus:outline-none focus:border-[#38a3b8]"
        />
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-[#ededed]/[0.06]">
        {filteredAircraft.length === 0 ? (
          <div className="p-5 text-[13px] leading-[19px] text-[#a1a1a6] space-y-2">
            <div className="flex items-center gap-2 text-[#ededed] font-medium">
              <Radio className="w-4 h-4 text-[#85858b] stroke-[1.5]" />
              <span>Waiting for 1090ES frames</span>
            </div>
            <p>
              {isRunning
                ? 'Listening on 1090.0 MHz. Place the 6.7 cm vertical dipole near a window facing Lantau or Victoria Harbour.'
                : 'Click Start ADS-B receiver to begin decoding aircraft transponders.'}
            </p>
          </div>
        ) : (
          filteredAircraft.map((ac) => {
            const active = ac.hex === selectedHex;
            return (
              <button
                key={ac.hex}
                type="button"
                onClick={() => handleSelectRow(ac)}
                className={`w-full px-4 py-2.5 text-left flex items-center justify-between gap-2 transition-colors duration-150 cursor-pointer ${
                  active ? 'bg-[#232325]' : 'hover:bg-[#19191b]'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-medium font-mono-num text-[#ededed] truncate">
                    {ac.callsign || ac.hex}
                  </div>
                  <div className="text-[11px] font-mono-num text-[#85858b]">
                    {ac.hex}
                    {ac.dist_nm !== null ? ` · ${ac.dist_nm} nm` : ''}
                  </div>
                </div>
                <div className="text-right shrink-0 font-mono-num">
                  <div className="text-[12px] text-[#ededed]">
                    {ac.alt_ft !== null ? `${ac.alt_ft.toLocaleString()} ft` : '—'}
                  </div>
                  <div className="text-[11px] text-[#85858b]">
                    {ac.gs_kt !== null ? `${ac.gs_kt} kt` : '—'}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
      {coachNode}
    </>
  );

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden relative">
      {/* Map canvas */}
      <div
        className={`flex-1 min-w-0 relative bg-[#0c0d0f] ${
          activeStyle.darkCssFilter ? 'hk-osm-dark' : ''
        }`}
      >
        <div ref={mapElRef} className="w-full h-full" />

        {/* Quiet telemetry overlay */}
        <div className="absolute top-3 left-14 z-[500] flex items-center gap-2 md:gap-3 px-3 py-1.5 rounded-[8px] bg-[#141415]/92 border border-[#ededed]/[0.1] max-w-[calc(100%-70px)]">
          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`w-2 h-2 rounded-full ${isRunning ? 'bg-[#4cc38a]' : 'bg-[#85858b]'}`}
            />
            <span className="text-[12px] font-medium text-[#ededed]">
              {isRunning ? '1090 ADS-B' : 'Standby'}
            </span>
          </div>
          <span className="text-[12px] font-mono-num text-[#a1a1a6] border-l border-[#ededed]/[0.08] pl-2 truncate">
            {snapshot.aircraft_count} ({snapshot.with_pos_count} plotted)
          </span>
          <span className="hidden sm:inline text-[12px] font-mono-num text-[#85858b] border-l border-[#ededed]/[0.08] pl-2 shrink-0">
            {snapshot.msg_rate.toFixed(1)} msg/s
          </span>
        </div>

        {/* Bottom-left map actions: Center, Map style popup, Locate me */}
        <div className="absolute bottom-4 left-3 z-[500] flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => mapRef.current?.setView([userLat, userLon], 10)}
            className="h-8 px-2.5 rounded-[8px] bg-[#141415]/92 hover:bg-[#19191b] border border-[#ededed]/[0.1] flex items-center gap-1.5 text-[12px] text-[#ededed] cursor-pointer"
          >
            <Crosshair className="w-4 h-4 text-[#a1a1a6] stroke-[1.5]" />
            <span>Center</span>
          </button>

          <MapStylePicker
            styleId={mapStyleId}
            onChangeStyle={setMapStyleId}
            showRings={showRings}
            onToggleRings={() => setShowRings((r) => !r)}
            showTrails={showTrails}
            onToggleTrails={() => setShowTrails((t) => !t)}
          />

          <div className="relative">
            <button
              type="button"
              onClick={() => setLocateMenuOpen((o) => !o)}
              disabled={gpsBusy}
              className="h-8 px-2.5 rounded-[8px] bg-[#141415]/92 hover:bg-[#19191b] border border-[#ededed]/[0.1] flex items-center gap-1.5 text-[12px] text-[#ededed] cursor-pointer"
            >
              <LocateFixed className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
              <span>{gpsBusy ? 'Scanning GPS...' : 'Locate me'}</span>
            </button>

            {locateMenuOpen && (
              <div className="absolute bottom-10 left-0 w-64 p-2 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.14] shadow-xl space-y-1 z-50">
                <button
                  type="button"
                  onClick={() => {
                    setLocateMenuOpen(false);
                    onLocateDevice();
                  }}
                  className="w-full px-3 py-2 rounded-[8px] text-left text-[12px] text-[#ededed] hover:bg-[#232325] flex items-center gap-2 cursor-pointer"
                >
                  <LocateFixed className="w-4 h-4 text-[#4cc38a] stroke-[1.5]" />
                  <div>
                    <div className="font-medium">Use device / phone GPS</div>
                    <div className="text-[11px] text-[#85858b]">Instant, keeps ADS-B running</div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLocateMenuOpen(false);
                    onLocateV4lGps();
                  }}
                  className="w-full px-3 py-2 rounded-[8px] text-left text-[12px] text-[#ededed] hover:bg-[#232325] flex items-center gap-2 cursor-pointer"
                >
                  <Satellite className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
                  <div>
                    <div className="font-medium">Pause ADS-B & scan V4L L1</div>
                    <div className="text-[11px] text-[#85858b]">Scans 1575.42 MHz, then resumes</div>
                  </div>
                </button>
              </div>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setMobileDrawerOpen(true)}
          className="md:hidden absolute bottom-4 right-3 z-[500] h-8 px-3 rounded-[8px] bg-[#141415]/92 border border-[#ededed]/[0.12] flex items-center gap-1.5 text-[12px] text-[#ededed] cursor-pointer"
        >
          <List className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
          <span>Aircraft ({snapshot.aircraft_count})</span>
        </button>

        {gpsNotice && (
          <div className="absolute top-14 left-14 z-[500] max-w-sm px-3 py-2 rounded-[8px] bg-[#19191b] border border-[#38a3b8]/40 text-[12px] text-[#ededed]">
            {gpsNotice}
          </div>
        )}

        {!isRunning && (
          <div className="absolute inset-0 z-[450] bg-[#0f0f10]/55 flex items-center justify-center p-6 pointer-events-none">
            <div className="pointer-events-auto max-w-sm p-5 rounded-[12px] bg-[#141415] border border-[#ededed]/[0.12] space-y-3">
              <div className="flex items-center gap-2 text-[14px] font-medium text-[#ededed]">
                <Plane className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
                <span>Start 1090 MHz ADS-B radar</span>
              </div>
              <p className="text-[13px] leading-[19px] text-[#a1a1a6]">
                Collapse both telescopic dipole legs to 6.5–6.9 cm vertically, then start
                readsb at 2.4 MS/s to plot aircraft approaching Chek Lap Kok (VHHH).
              </p>
              <button
                type="button"
                onClick={onStartAdsb}
                className="h-9 px-4 rounded-[8px] text-[13px] font-medium bg-[#ededed] hover:bg-white text-[#0f0f10] cursor-pointer"
              >
                Start ADS-B receiver
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Desktop right sidebar */}
      <aside className="hidden md:flex w-[340px] shrink-0 bg-[#141415] border-l border-[#ededed]/[0.08] flex-col min-h-0">
        {sidebarContent}
      </aside>

      {/* Mobile slide-over drawer */}
      {mobileDrawerOpen && (
        <div className="md:hidden fixed inset-0 z-[1000] bg-[#0f0f10]/80 flex justify-end">
          <aside className="w-full max-w-sm bg-[#141415] border-l border-[#ededed]/[0.1] flex flex-col h-full">
            <div className="h-12 px-4 border-b border-[#ededed]/[0.08] flex items-center justify-between">
              <span className="text-[14px] font-medium text-[#ededed]">ADS-B Aircraft & Coach</span>
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(false)}
                className="w-8 h-8 rounded-[8px] bg-[#19191b] flex items-center justify-center text-[#ededed]"
              >
                <X className="w-4 h-4 stroke-[1.5]" />
              </button>
            </div>
            {sidebarContent}
          </aside>
        </div>
      )}
    </div>
  );
};
