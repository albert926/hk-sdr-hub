import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import { Crosshair, Navigation, Plane, Radio } from 'lucide-react';
import { AdsbSnapshot, AircraftRecord, HardwareStatus } from '../types';

interface AdsbViewProps {
  status: HardwareStatus | null;
  snapshot: AdsbSnapshot;
  onStartAdsb: () => void;
  coachNode: React.ReactNode;
}

const HK_CENTER: [number, number] = [22.3193, 114.1694];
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

export const AdsbView: React.FC<AdsbViewProps> = ({ status, snapshot, onStartAdsb, coachNode }) => {
  const mapElRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const aircraftLayerRef = useRef<L.LayerGroup | null>(null);
  const trailLayerRef = useRef<L.LayerGroup | null>(null);

  const [selectedHex, setSelectedHex] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState('');

  const isRunning = status?.mode === 'adsb' && snapshot.running;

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

  useEffect(() => {
    if (!mapElRef.current || mapRef.current) return;

    const map = L.map(mapElRef.current, {
      center: HK_CENTER,
      zoom: 10,
      zoomControl: true,
      attributionControl: true,
    });

    L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      attribution: '&copy; OpenStreetMap &copy; CARTO',
      subdomains: 'abcd',
      maxZoom: 18,
    }).addTo(map);

    // Range rings around HK center
    RANGE_RINGS_NM.forEach((nm) => {
      const meters = nm * 1852;
      L.circle(HK_CENTER, {
        radius: meters,
        color: 'rgba(237, 237, 237, 0.14)',
        weight: 1,
        dashArray: '4 4',
        fill: false,
        interactive: false,
      }).addTo(map);

      const labelLat = HK_CENTER[0] + meters / 111320;
      L.marker([labelLat, HK_CENTER[1]], {
        interactive: false,
        icon: L.divIcon({
          className: 'hk-ring-label',
          html: `<span>${nm} nm</span>`,
          iconSize: [44, 16],
          iconAnchor: [22, 8],
        }),
      }).addTo(map);
    });

    // VHHH Chek Lap Kok marker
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
      .addTo(map);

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
    };
  }, []);

  useEffect(() => {
    const acLayer = aircraftLayerRef.current;
    const trLayer = trailLayerRef.current;
    if (!acLayer || !trLayer) return;

    acLayer.clearLayers();
    trLayer.clearLayers();

    snapshot.aircraft.forEach((ac) => {
      const isSelected = ac.hex === selectedHex;
      if (ac.trail.length >= 2 && (isSelected || ac.lat !== null)) {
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
  }, [snapshot.aircraft, selectedHex]);

  const handleSelectRow = (ac: AircraftRecord) => {
    setSelectedHex(ac.hex);
    if (ac.lat !== null && ac.lon !== null && mapRef.current) {
      mapRef.current.panTo([ac.lat, ac.lon], { animate: true });
    }
  };

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden">
      {/* Map canvas */}
      <div className="flex-1 min-w-0 relative bg-[#0c0d0f]">
        <div ref={mapElRef} className="w-full h-full" />

        {/* Quiet telemetry overlay */}
        <div className="absolute top-3 left-14 z-[500] flex items-center gap-3 px-3 py-1.5 rounded-[8px] bg-[#141415]/90 border border-[#ededed]/[0.1]">
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                isRunning ? 'bg-[#4cc38a]' : 'bg-[#85858b]'
              }`}
            />
            <span className="text-[12px] font-medium text-[#ededed]">
              {isRunning ? '1090 MHz ADS-B active' : 'ADS-B standby'}
            </span>
          </div>
          <span className="text-[12px] font-mono-num text-[#a1a1a6] border-l border-[#ededed]/[0.08] pl-3">
            {snapshot.aircraft_count} tracked ({snapshot.with_pos_count} plotted)
          </span>
          <span className="text-[12px] font-mono-num text-[#85858b] border-l border-[#ededed]/[0.08] pl-3">
            {snapshot.msg_rate.toFixed(1)} msg/s
          </span>
        </div>

        {/* Center HK button */}
        <button
          type="button"
          onClick={() => mapRef.current?.setView(HK_CENTER, 10)}
          className="absolute bottom-4 left-3 z-[500] h-8 px-2.5 rounded-[8px] bg-[#141415]/90 hover:bg-[#19191b] border border-[#ededed]/[0.1] flex items-center gap-1.5 text-[12px] text-[#ededed] cursor-pointer"
          title="Recenter map on Hong Kong"
        >
          <Crosshair className="w-3.5 h-3.5 text-[#a1a1a6] stroke-[1.5]" />
          <span>Center HK</span>
        </button>

        {/* Empty / standby prompt overlay when not active */}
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

      {/* Right sidebar: Selected Aircraft + Live Aircraft Table */}
      <aside className="w-[340px] shrink-0 bg-[#141415] border-l border-[#ededed]/[0.08] flex flex-col min-h-0">
        {selectedAircraft && (
          <div className="p-4 border-b border-[#ededed]/[0.08] bg-[#19191b] shrink-0 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-[15px] font-medium text-[#ededed] font-mono-num">
                  {selectedAircraft.callsign || selectedAircraft.hex}
                </div>
                <div className="text-[12px] font-mono-num text-[#85858b]">
                  ICAO {selectedAircraft.hex}
                  {selectedAircraft.squawk ? ` · Squawk ${selectedAircraft.squawk}` : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedHex(null)}
                className="text-[12px] text-[#a1a1a6] hover:text-[#ededed] px-2 py-1 rounded-[6px] bg-[#232325] cursor-pointer"
              >
                Clear
              </button>
            </div>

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
                <div className="text-[11px] text-[#85858b]">Signal</div>
                <div className="font-mono-num text-[#ededed] mt-0.5">
                  {selectedAircraft.rssi_dbfs !== null ? `${selectedAircraft.rssi_dbfs} dBFS` : '—'}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Filter bar */}
        <div className="p-3 border-b border-[#ededed]/[0.08] shrink-0 flex items-center justify-between gap-2">
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="Filter callsign or ICAO"
            className="w-full h-8 px-2.5 rounded-[8px] bg-[#19191b] border border-[#ededed]/[0.08] text-[13px] text-[#ededed] placeholder-[#85858b] focus:outline-none focus:border-[#38a3b8]"
          />
        </div>

        {/* Aircraft list */}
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
      </aside>
    </div>
  );
};
