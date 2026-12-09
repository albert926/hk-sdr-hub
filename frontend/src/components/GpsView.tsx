import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import {
  Compass,
  Crosshair,
  LocateFixed,
  MapPin,
  RefreshCw,
  Satellite,
  Search,
} from 'lucide-react';
import { mountBaseMapLayer } from '../mapLayerHelper';
import { MAP_STYLES, MapStyleId, getMapStyle } from '../mapStyles';
import { GpsSnapshot, HardwareStatus } from '../types';
import { MapStylePicker } from './MapStylePicker';

interface GpsViewProps {
  status: HardwareStatus | null;
  gps: GpsSnapshot;
  scanning: boolean;
  gpsNotice: string | null;
  locationAccuracyM: number | null;
  onStartGpsScan: () => void;
  onUseBrowserLocation: () => void;
  onSetManualLocation: (lat: number, lon: number) => void;
  coachNode: React.ReactNode;
}

function formatLocationSource(source: string | undefined): string {
  switch (source) {
    case 'device_gps':
      return 'Device GPS';
    case 'ip_geo':
      return 'IP approximate';
    case 'manual_map':
      return 'Manual pin';
    case 'saved_local':
      return 'Saved location';
    case 'default_hk':
    default:
      return 'Default (HK center)';
  }
}

function makeReceiverPinIcon(): L.DivIcon {
  const html = `<div style="position:relative;width:28px;height:28px;display:flex;align-items:center;justify-content:center;">
    <span style="position:absolute;inset:2px;border-radius:9999px;background:rgba(56,163,184,0.22);border:1.5px solid rgba(56,163,184,0.85);"></span>
    <span style="position:relative;width:10px;height:10px;border-radius:9999px;background:#4cc38a;border:2px solid #0f0f10;box-shadow:0 0 8px rgba(76,195,138,0.8);"></span>
  </div>`;
  return L.divIcon({
    html,
    className: 'hk-gps-pin-icon',
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

export const GpsView: React.FC<GpsViewProps> = ({
  status,
  gps,
  scanning,
  gpsNotice,
  locationAccuracyM,
  onStartGpsScan,
  onUseBrowserLocation,
  onSetManualLocation,
  coachNode,
}) => {
  const mapElRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markerLayerRef = useRef<L.LayerGroup | null>(null);
  const prevCoordRef = useRef<string>('');
  const onSetManualRef = useRef(onSetManualLocation);
  onSetManualRef.current = onSetManualLocation;

  const userLat = status?.user_lat ?? 22.3193;
  const userLon = status?.user_lon ?? 114.1694;
  const locationSource = status?.location_source ?? 'default_hk';
  const isGpsMode = status?.mode === 'gps';
  const sortedSats = gps.satellites || [];

  const [mapStyleId, setMapStyleId] = useState<MapStyleId>(() => {
    const saved = localStorage.getItem('hk_sdr_map_style') as MapStyleId | null;
    return saved && MAP_STYLES.some((s) => s.id === saved) ? saved : 'ofm_dark';
  });
  const [mapFallbackNotice, setMapFallbackNotice] = useState<string | null>(null);
  const [latInput, setLatInput] = useState<string>(userLat.toFixed(5));
  const [lonInput, setLonInput] = useState<string>(userLon.toFixed(5));
  const [coordError, setCoordError] = useState<string | null>(null);
  const [placeQuery, setPlaceQuery] = useState<string>('');
  const [placeSearching, setPlaceSearching] = useState<boolean>(false);
  const [placeFeedback, setPlaceFeedback] = useState<string | null>(null);

  useEffect(() => {
    setLatInput(userLat.toFixed(5));
    setLonInput(userLon.toFixed(5));
  }, [userLat, userLon]);

  useEffect(() => {
    const onThemeChange = (e: Event) => {
      const nextTheme = (e as CustomEvent<string>).detail;
      setMapStyleId(nextTheme === 'daylight' ? 'ofm_liberty' : 'ofm_dark');
    };
    window.addEventListener('hk-theme-change', onThemeChange);
    return () => window.removeEventListener('hk-theme-change', onThemeChange);
  }, []);

  // Initialize Leaflet map once
  useEffect(() => {
    if (!mapElRef.current || mapRef.current) return;

    const map = L.map(mapElRef.current, {
      center: [userLat, userLon],
      zoom: locationSource === 'default_hk' ? 12 : 14,
      zoomControl: true,
      attributionControl: true,
    });

    markerLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    map.on('click', (ev: L.LeafletMouseEvent) => {
      onSetManualRef.current(ev.latlng.lat, ev.latlng.lng);
    });

    const ro = new ResizeObserver(() => {
      map.invalidateSize();
    });
    ro.observe(mapElRef.current);

    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      markerLayerRef.current = null;
    };
  }, []);

  // Mount or swap base map style with automatic OSM raster fallback
  useEffect(() => {
    localStorage.setItem('hk_sdr_map_style', mapStyleId);
    const map = mapRef.current;
    if (!map) return;
    setMapFallbackNotice(null);
    const spec = getMapStyle(mapStyleId);
    return mountBaseMapLayer(map, spec, (reason) => {
      setMapFallbackNotice(reason);
      window.setTimeout(() => setMapFallbackNotice(null), 5000);
    });
  }, [mapStyleId]);

  // Plot receiver pin + accuracy circle and pan whenever coordinates update
  useEffect(() => {
    const map = mapRef.current;
    const layer = markerLayerRef.current;
    if (!map || !layer) return;

    layer.clearLayers();
    const pos: [number, number] = [userLat, userLon];

    const ringRadius =
      locationAccuracyM && locationAccuracyM > 0
        ? Math.min(Math.max(locationAccuracyM, 25), 15000)
        : 200;

    L.circle(pos, {
      radius: ringRadius,
      color: '#38a3b8',
      weight: 1.5,
      dashArray: locationAccuracyM ? undefined : '4 4',
      fillColor: '#38a3b8',
      fillOpacity: 0.12,
      interactive: false,
    }).addTo(layer);

    const marker = L.marker(pos, {
      icon: makeReceiverPinIcon(),
      draggable: true,
      title: 'Drag to adjust receiver position',
    })
      .bindTooltip(
        `Receiver · ${userLat.toFixed(5)}, ${userLon.toFixed(5)} (${formatLocationSource(locationSource)})`,
        {
          direction: 'top',
          offset: [0, -14],
          className: 'hk-marker-tooltip',
        }
      )
      .addTo(layer);

    marker.on('dragend', () => {
      const next = marker.getLatLng();
      onSetManualRef.current(next.lat, next.lng);
    });

    const coordKey = `${userLat.toFixed(5)},${userLon.toFixed(5)}`;
    if (prevCoordRef.current && prevCoordRef.current !== coordKey) {
      const targetZoom =
        locationAccuracyM && locationAccuracyM > 2000
          ? Math.max(map.getZoom(), 12)
          : Math.max(map.getZoom(), 14);
      map.flyTo(pos, targetZoom, { duration: 0.7 });
    }
    prevCoordRef.current = coordKey;
  }, [userLat, userLon, locationSource, locationAccuracyM]);

  const handleRecenter = () => {
    mapRef.current?.flyTo([userLat, userLon], Math.max(mapRef.current.getZoom(), 14), {
      duration: 0.5,
    });
  };

  const handleApplyCoords = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedLat = Number(latInput.trim());
    const parsedLon = Number(lonInput.trim());
    if (
      !Number.isFinite(parsedLat) ||
      !Number.isFinite(parsedLon) ||
      parsedLat < -90 ||
      parsedLat > 90 ||
      parsedLon < -180 ||
      parsedLon > 180
    ) {
      setCoordError('Enter valid coordinates (lat -90..90, lon -180..180).');
      return;
    }
    setCoordError(null);
    onSetManualLocation(parsedLat, parsedLon);
  };

  const handleSearchPlace = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = placeQuery.trim();
    if (!q) return;
    setPlaceSearching(true);
    setPlaceFeedback(null);
    try {
      const resp = await fetch(
        `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=1`
      );
      if (!resp.ok) throw new Error('Search unavailable');
      const items = (await resp.json()) as Array<{ lat: string; lon: string; display_name?: string }>;
      if (!items.length) {
        setPlaceFeedback('No matching place found.');
        return;
      }
      const lat = Number(items[0].lat);
      const lon = Number(items[0].lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        setPlaceFeedback('Invalid coordinates returned.');
        return;
      }
      onSetManualLocation(lat, lon);
      const shortName = (items[0].display_name || q).split(',').slice(0, 2).join(', ');
      setPlaceFeedback(`Pinned: ${shortName}`);
    } catch {
      setPlaceFeedback('Place search failed — click the map directly to pin.');
    } finally {
      setPlaceSearching(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
      {/* Main GPS Map + L1 PRN Acquisition Surface */}
      <div className="flex-1 min-w-0 flex flex-col overflow-y-auto bg-[#0f0f10] p-4 md:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-[16px] font-medium text-[#ededed]">
              GPS L1 C/A receiver &amp; location plot (1575.42 MHz)
            </h1>
            <p className="text-[12px] text-[#a1a1a6] mt-0.5">
              Plot your receiver position on the map, sync via device GPS, or scan PRN 1–32 on RTL-SDR V4L
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onUseBrowserLocation}
              className="h-8 px-3 rounded-[8px] text-[12px] font-medium bg-[#19191b] hover:bg-[#232325] text-[#ededed] border border-[#ededed]/[0.1] flex items-center gap-2 cursor-pointer"
            >
              <LocateFixed className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
              <span>Use device GPS</span>
            </button>

            <button
              type="button"
              onClick={onStartGpsScan}
              disabled={scanning}
              className="h-8 px-3 rounded-[8px] text-[12px] font-medium bg-[#ededed] hover:bg-white text-[#0f0f10] flex items-center gap-2 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-4 h-4 stroke-[1.5] ${scanning ? 'animate-spin' : ''}`} />
              <span>{scanning ? 'Scanning L1...' : isGpsMode ? 'Rescan L1' : 'Start L1 scan'}</span>
            </button>
          </div>
        </div>

        {/* Live notice banner (device GPS / IP fallback / manual pin / scan status) */}
        {gpsNotice && (
          <div className="px-3.5 py-2.5 rounded-[10px] bg-[#38a3b8]/12 border border-[#38a3b8]/35 text-[12px] text-[#ededed] flex items-center gap-2">
            <MapPin className="w-4 h-4 text-[#38a3b8] shrink-0" />
            <span>{gpsNotice}</span>
          </div>
        )}

        {/* Interactive Receiver Location Map */}
        <div className="relative h-[300px] md:h-[360px] w-full rounded-[12px] overflow-hidden border border-[#ededed]/[0.1] bg-[#141415] shrink-0">
          <div ref={mapElRef} className="w-full h-full" />

          {/* Top-left coordinate & source badge */}
          <div className="pointer-events-none absolute top-3 left-12 z-[400] flex flex-wrap items-center gap-2">
            <div className="px-2.5 py-1 rounded-[8px] bg-[#0f0f10]/85 backdrop-blur-md border border-[#ededed]/[0.12] text-[11px] font-mono-num text-[#ededed] flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#4cc38a]" />
              <span>
                {userLat.toFixed(5)}, {userLon.toFixed(5)}
              </span>
              <span className="text-[#85858b]">·</span>
              <span className="text-[#38a3b8]">{formatLocationSource(locationSource)}</span>
              {locationAccuracyM !== null && (
                <>
                  <span className="text-[#85858b]">·</span>
                  <span className="text-[#a1a1a6]">
                    ±{locationAccuracyM >= 1000 ? `${(locationAccuracyM / 1000).toFixed(1)} km` : `${locationAccuracyM} m`}
                  </span>
                </>
              )}
            </div>
          </div>

          {/* Top-right map controls: style picker + recenter */}
          <div className="absolute top-3 right-3 z-[400] flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleRecenter}
              title="Recenter on receiver"
              className="h-8 px-2.5 rounded-[8px] bg-[#0f0f10]/85 hover:bg-[#19191b] backdrop-blur-md border border-[#ededed]/[0.12] text-[#ededed] text-[11px] flex items-center gap-1.5 cursor-pointer"
            >
              <Crosshair className="w-3.5 h-3.5 text-[#38a3b8]" />
              <span className="hidden sm:inline">Center</span>
            </button>
            <MapStylePicker styleId={mapStyleId} onChangeStyle={setMapStyleId} />
          </div>

          {/* Bottom-left hint */}
          <div className="pointer-events-none absolute bottom-3 left-3 z-[400] px-2.5 py-1 rounded-[8px] bg-[#0f0f10]/80 backdrop-blur-md border border-[#ededed]/[0.1] text-[11px] text-[#a1a1a6]">
            Click anywhere on the map or drag the pin to set receiver location
          </div>

          {mapFallbackNotice && (
            <div className="pointer-events-none absolute bottom-3 right-3 z-[400] px-2.5 py-1 rounded-[8px] bg-[#0f0f10]/90 border border-[#d99b26]/40 text-[11px] text-[#d99b26]">
              {mapFallbackNotice}
            </div>
          )}
        </div>

        {/* Status summary cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08]">
            <div className="text-[12px] text-[#85858b]">Acquisition status</div>
            <div className="text-[14px] font-medium text-[#ededed] mt-1 truncate">
              {gps.fix_status}
            </div>
          </div>

          <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08]">
            <div className="text-[12px] text-[#85858b]">Detected SVs</div>
            <div className="text-[20px] font-mono-num font-medium text-[#ededed] mt-0.5">
              {gps.detected_count} / 32
            </div>
          </div>

          <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08]">
            <div className="text-[12px] text-[#85858b]">Map receiver position</div>
            <div className="text-[13px] font-mono-num text-[#ededed] mt-1">
              {`${userLat.toFixed(4)}, ${userLon.toFixed(4)}`}
            </div>
          </div>

          <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08]">
            <div className="text-[12px] text-[#85858b]">Bias-T (+4.5 V)</div>
            <div className="text-[14px] font-medium mt-1">
              <span className={status?.bias_t ? 'text-[#d99b26]' : 'text-[#a1a1a6]'}>
                {status?.bias_t ? 'Armed for active patch' : 'Off (passive mode)'}
              </span>
            </div>
          </div>
        </div>

        {/* Honest hardware guidance banner */}
        <div className="p-3.5 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08] flex items-start gap-3 text-[13px] text-[#a1a1a6]">
          <Satellite className="w-4 h-4 text-[#38a3b8] stroke-[1.5] shrink-0 mt-0.5" />
          <p className="leading-[19px]">{gps.note}</p>
        </div>

        {/* PRN 1..32 SNR bar chart */}
        <div className="p-4 rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] space-y-3">
          <div className="flex items-center justify-between text-[12px]">
            <span className="font-medium text-[#ededed]">PRN 1–32 code-phase correlation peak/mean ratio</span>
            <span className="font-mono-num text-[#85858b]">Threshold: 3.8x + 1.55x peak/2nd</span>
          </div>

          <div className="h-36 px-2 py-2 rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] flex items-end gap-1">
            {Array.from({ length: 32 }, (_, idx) => {
              const prn = idx + 1;
              const sat = sortedSats.find((s) => s.prn === prn);
              const ratio = sat?.snr_ratio ?? 0;
              const pct = Math.max(4, Math.min(100, Math.round((ratio / 8.0) * 100)));
              return (
                <div key={prn} className="flex-1 h-full flex flex-col justify-end items-center gap-1" title={`PRN ${prn}: ${ratio.toFixed(2)}x`}>
                  <div
                    className="w-full rounded-[2px]"
                    style={{
                      height: `${pct}%`,
                      backgroundColor: sat?.detected ? '#4cc38a' : ratio > 2.5 ? '#38a3b8' : 'rgba(237,237,237,0.22)',
                    }}
                  />
                </div>
              );
            })}
          </div>
          <div className="flex justify-between text-[11px] font-mono-num text-[#85858b]">
            <span>PRN 1</span>
            <span>PRN 16</span>
            <span>PRN 32</span>
          </div>
        </div>

        {/* Top PRN correlation table */}
        <div className="rounded-[12px] border border-[#ededed]/[0.08] bg-[#141415] overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#ededed]/[0.08] flex items-center justify-between text-[12px]">
            <span className="font-medium text-[#ededed]">Top PRN candidates</span>
            <span className="font-mono-num text-[#85858b]">1575.420 MHz · 2.048 MS/s</span>
          </div>
          <div className="divide-y divide-[#ededed]/[0.06] max-h-64 overflow-y-auto">
            {sortedSats.length === 0 ? (
              <div className="p-4 text-[13px] text-[#85858b]">
                Click Start L1 scan to sample 1575.42 MHz and run PRN 1–32 acquisition.
              </div>
            ) : (
              sortedSats.slice(0, 12).map((sat) => (
                <div
                  key={sat.prn}
                  className="px-4 py-2 flex items-center justify-between text-[12px] font-mono-num"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        sat.detected ? 'bg-[#4cc38a]' : 'bg-[#85858b]/40'
                      }`}
                    />
                    <span className="text-[#ededed]">PRN {sat.prn.toString().padStart(2, '0')}</span>
                  </div>
                  <span className="text-[#a1a1a6]">Doppler {sat.doppler_hz > 0 ? `+${sat.doppler_hz}` : sat.doppler_hz} Hz</span>
                  <span className="text-[#85858b]">Phase {sat.code_phase}</span>
                  <span className={sat.detected ? 'text-[#4cc38a]' : 'text-[#a1a1a6]'}>
                    {sat.snr_ratio.toFixed(2)}x
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Right Sidebar: Location summary + manual coordinate pin + Docked Antenna Coach */}
      <aside className="hidden md:flex w-[340px] shrink-0 bg-[#141415] border-l border-[#ededed]/[0.08] flex-col min-h-0">
        <div className="flex-1 p-4 space-y-3 overflow-y-auto">
          <div className="flex items-center gap-2 text-[14px] font-medium text-[#ededed]">
            <Compass className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
            <span>Receiver reference</span>
          </div>
          <p className="text-[12px] leading-[18px] text-[#a1a1a6]">
            Your active coordinates power ADS-B distance rings, Marine AIS range calculations, and
            estimated signal ranking for all Hong Kong FM transmitter sites.
          </p>
          <div className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-1.5 text-[12px] font-mono-num">
            <div className="flex justify-between">
              <span className="text-[#85858b]">Latitude</span>
              <span className="text-[#ededed]">{userLat.toFixed(5)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#85858b]">Longitude</span>
              <span className="text-[#ededed]">{userLon.toFixed(5)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#85858b]">Source</span>
              <span className="text-[#38a3b8]">{formatLocationSource(locationSource)}</span>
            </div>
          </div>

          {/* Search place / district via OpenStreetMap Nominatim */}
          <form onSubmit={(e) => void handleSearchPlace(e)} className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-2">
            <div className="text-[12px] font-medium text-[#ededed]">Search place or district</div>
            <div className="flex gap-1.5">
              <input
                type="text"
                placeholder="e.g. Aberdeen, Central, Sha Tin"
                value={placeQuery}
                onChange={(e) => setPlaceQuery(e.target.value)}
                className="flex-1 min-w-0 h-8 px-2.5 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] text-[12px] text-[#ededed] placeholder:text-[#6e6e73] focus:outline-none focus:border-[#38a3b8]"
              />
              <button
                type="submit"
                disabled={placeSearching}
                className="h-8 px-2.5 rounded-[6px] bg-[#232325] hover:bg-[#2c2c30] border border-[#ededed]/[0.1] text-[#ededed] flex items-center justify-center cursor-pointer disabled:opacity-60"
                title="Search place"
              >
                <Search className="w-3.5 h-3.5 text-[#38a3b8]" />
              </button>
            </div>
            {placeFeedback && <div className="text-[11px] text-[#a1a1a6] truncate">{placeFeedback}</div>}
          </form>

          {/* Manual coordinate entry */}
          <form onSubmit={handleApplyCoords} className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-2">
            <div className="text-[12px] font-medium text-[#ededed]">Set exact coordinates</div>
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-[11px] text-[#85858b]">Lat</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={latInput}
                  onChange={(e) => setLatInput(e.target.value)}
                  className="w-full h-8 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] text-[12px] font-mono-num text-[#ededed] focus:outline-none focus:border-[#38a3b8]"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#85858b]">Lon</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={lonInput}
                  onChange={(e) => setLonInput(e.target.value)}
                  className="w-full h-8 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] text-[12px] font-mono-num text-[#ededed] focus:outline-none focus:border-[#38a3b8]"
                />
              </label>
            </div>
            {coordError && <div className="text-[11px] text-[#e05d5d]">{coordError}</div>}
            <button
              type="submit"
              className="w-full h-8 rounded-[7px] bg-[#232325] hover:bg-[#2c2c30] border border-[#ededed]/[0.1] text-[12px] font-medium text-[#ededed] cursor-pointer"
            >
              Plot &amp; save pin
            </button>
          </form>
        </div>
        {coachNode}
      </aside>
    </div>
  );
};
