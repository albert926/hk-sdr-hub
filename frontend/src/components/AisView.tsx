import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import { Anchor, Crosshair, Ship } from 'lucide-react';
import { AisSnapshot, HardwareStatus, VesselRecord } from '../types';

interface AisViewProps {
  status: HardwareStatus | null;
  snapshot: AisSnapshot;
  onStartAis: () => void;
  coachNode: React.ReactNode;
}

const HARBOUR_CENTER: [number, number] = [22.29, 114.17];

function vesselColor(vClass: VesselRecord['vessel_class'], selected: boolean): string {
  if (selected) return '#38a3b8';
  switch (vClass) {
    case 'passenger':
    case 'hsc':
      return '#4cc38a';
    case 'cargo':
      return '#ededed';
    case 'tanker':
      return '#d99b26';
    case 'tug_pilot':
      return '#7cc4d3';
    default:
      return '#a1a1a6';
  }
}

function makeShipIcon(v: VesselRecord, selected: boolean): L.DivIcon {
  const angle = v.heading_deg ?? v.cog_deg ?? 0;
  const fill = vesselColor(v.vessel_class, selected);
  const size = selected ? 24 : 20;
  const ring = selected
    ? `<circle cx="12" cy="12" r="10.5" fill="none" stroke="#38a3b8" stroke-width="1.3" stroke-dasharray="3 2"/>`
    : '';
  const html = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" style="transform: rotate(${angle}deg); display:block;">
    ${ring}
    <path d="M12 3L17 19L12 16.2L7 19L12 3Z" fill="${fill}" stroke="#0f0f10" stroke-width="1"/>
  </svg>`;
  return L.divIcon({
    html,
    className: 'hk-ship-icon',
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

export const AisView: React.FC<AisViewProps> = ({ status, snapshot, onStartAis, coachNode }) => {
  const mapElRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const vesselLayerRef = useRef<L.LayerGroup | null>(null);
  const trackLayerRef = useRef<L.LayerGroup | null>(null);

  const [selectedMmsi, setSelectedMmsi] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState('');

  const isRunning = status?.mode === 'ais' && snapshot.running;

  const filteredVessels = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return snapshot.vessels;
    return snapshot.vessels.filter(
      (v) =>
        v.mmsi.includes(q) ||
        (v.shipname && v.shipname.toLowerCase().includes(q)) ||
        (v.destination && v.destination.toLowerCase().includes(q)) ||
        (v.shiptype_text && v.shiptype_text.toLowerCase().includes(q))
    );
  }, [snapshot.vessels, filterQuery]);

  const selectedVessel: VesselRecord | null = useMemo(() => {
    if (!selectedMmsi) return null;
    return snapshot.vessels.find((v) => v.mmsi === selectedMmsi) || null;
  }, [snapshot.vessels, selectedMmsi]);

  useEffect(() => {
    if (!mapElRef.current || mapRef.current) return;

    const map = L.map(mapElRef.current, {
      center: HARBOUR_CENTER,
      zoom: 12,
      zoomControl: true,
      attributionControl: true,
    });

    L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      attribution: '&copy; OpenStreetMap &copy; CARTO',
      subdomains: 'abcd',
      maxZoom: 18,
    }).addTo(map);

    trackLayerRef.current = L.layerGroup().addTo(map);
    vesselLayerRef.current = L.layerGroup().addTo(map);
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
    const vLayer = vesselLayerRef.current;
    const tLayer = trackLayerRef.current;
    if (!vLayer || !tLayer) return;

    vLayer.clearLayers();
    tLayer.clearLayers();

    snapshot.vessels.forEach((v) => {
      const isSelected = v.mmsi === selectedMmsi;
      if (v.trail.length >= 2 && isSelected) {
        L.polyline(v.trail, {
          color: '#38a3b8',
          weight: 2,
          opacity: 0.85,
        }).addTo(tLayer);
      }

      if (v.lat !== null && v.lon !== null) {
        const marker = L.marker([v.lat, v.lon], {
          icon: makeShipIcon(v, isSelected),
        });
        const label = v.shipname || `MMSI ${v.mmsi}`;
        const spdStr = v.sog_kt !== null ? `${v.sog_kt} kt` : 'SOG —';
        marker.bindTooltip(`${label} · ${spdStr}`, {
          direction: 'top',
          offset: [0, -10],
          className: 'hk-marker-tooltip',
        });
        marker.on('click', () => setSelectedMmsi(v.mmsi));
        marker.addTo(vLayer);
      }
    });
  }, [snapshot.vessels, selectedMmsi]);

  const handleSelectRow = (v: VesselRecord) => {
    setSelectedMmsi(v.mmsi);
    if (v.lat !== null && v.lon !== null && mapRef.current) {
      mapRef.current.panTo([v.lat, v.lon], { animate: true });
    }
  };

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden">
      {/* Map canvas */}
      <div className="flex-1 min-w-0 relative bg-[#0c0d0f]">
        <div ref={mapElRef} className="w-full h-full" />

        <div className="absolute top-3 left-14 z-[500] flex items-center gap-3 px-3 py-1.5 rounded-[8px] bg-[#141415]/90 border border-[#ededed]/[0.1]">
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                isRunning ? 'bg-[#4cc38a]' : 'bg-[#85858b]'
              }`}
            />
            <span className="text-[12px] font-medium text-[#ededed]">
              {isRunning ? 'AIS Ch 87B & 88B active' : 'Marine AIS standby'}
            </span>
          </div>
          <span className="text-[12px] font-mono-num text-[#a1a1a6] border-l border-[#ededed]/[0.08] pl-3">
            {snapshot.vessel_count} vessels ({snapshot.with_pos_count} plotted)
          </span>
          <span className="text-[12px] font-mono-num text-[#85858b] border-l border-[#ededed]/[0.08] pl-3">
            {snapshot.messages} bursts
          </span>
        </div>

        <button
          type="button"
          onClick={() => mapRef.current?.setView(HARBOUR_CENTER, 12)}
          className="absolute bottom-4 left-3 z-[500] h-8 px-2.5 rounded-[8px] bg-[#141415]/90 hover:bg-[#19191b] border border-[#ededed]/[0.1] flex items-center gap-1.5 text-[12px] text-[#ededed] cursor-pointer"
        >
          <Crosshair className="w-3.5 h-3.5 text-[#a1a1a6] stroke-[1.5]" />
          <span>Center harbour</span>
        </button>

        {!isRunning && (
          <div className="absolute inset-0 z-[450] bg-[#0f0f10]/55 flex items-center justify-center p-6 pointer-events-none">
            <div className="pointer-events-auto max-w-sm p-5 rounded-[12px] bg-[#141415] border border-[#ededed]/[0.12] space-y-3">
              <div className="flex items-center gap-2 text-[14px] font-medium text-[#ededed]">
                <Ship className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
                <span>Start Victoria Harbour AIS</span>
              </div>
              <p className="text-[13px] leading-[19px] text-[#a1a1a6]">
                Set both telescopic dipole legs to 44–46 cm vertically. AIS-catcher decodes
                161.975 MHz and 162.025 MHz simultaneously in one 2.4 MS/s slice.
              </p>
              <button
                type="button"
                onClick={onStartAis}
                className="h-9 px-4 rounded-[8px] text-[13px] font-medium bg-[#ededed] hover:bg-white text-[#0f0f10] cursor-pointer"
              >
                Start AIS receiver
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Right sidebar: Selected Vessel + Vessel Table */}
      <aside className="w-[340px] shrink-0 bg-[#141415] border-l border-[#ededed]/[0.08] flex flex-col min-h-0">
        {selectedVessel && (
          <div className="p-4 border-b border-[#ededed]/[0.08] bg-[#19191b] shrink-0 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-[#ededed] truncate">
                  {selectedVessel.shipname || `MMSI ${selectedVessel.mmsi}`}
                </div>
                <div className="text-[12px] font-mono-num text-[#85858b] truncate">
                  MMSI {selectedVessel.mmsi}
                  {selectedVessel.channel ? ` · Ch ${selectedVessel.channel}` : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedMmsi(null)}
                className="text-[12px] text-[#a1a1a6] hover:text-[#ededed] px-2 py-1 rounded-[6px] bg-[#232325] cursor-pointer shrink-0"
              >
                Clear
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 text-[12px]">
              <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
                <div className="text-[11px] text-[#85858b]">SOG</div>
                <div className="font-mono-num text-[#ededed] mt-0.5">
                  {selectedVessel.sog_kt !== null ? `${selectedVessel.sog_kt} kt` : '—'}
                </div>
              </div>
              <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
                <div className="text-[11px] text-[#85858b]">COG</div>
                <div className="font-mono-num text-[#ededed] mt-0.5">
                  {selectedVessel.cog_deg !== null ? `${selectedVessel.cog_deg}°` : '—'}
                </div>
              </div>
              <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
                <div className="text-[11px] text-[#85858b]">Distance</div>
                <div className="font-mono-num text-[#ededed] mt-0.5">
                  {selectedVessel.dist_nm !== null ? `${selectedVessel.dist_nm} nm` : '—'}
                </div>
              </div>
            </div>

            <div className="text-[12px] space-y-1 text-[#a1a1a6]">
              <div className="flex justify-between gap-2">
                <span className="text-[#85858b]">Type</span>
                <span className="text-[#ededed] truncate">
                  {selectedVessel.shiptype_text || 'Unspecified'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#85858b]">Destination</span>
                <span className="font-mono-num text-[#ededed] truncate">
                  {selectedVessel.destination || '—'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#85858b]">Status</span>
                <span className="text-[#ededed] truncate">
                  {selectedVessel.status_text || '—'}
                </span>
              </div>
            </div>
          </div>
        )}

        <div className="p-3 border-b border-[#ededed]/[0.08] shrink-0">
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="Filter vessel, MMSI, or destination"
            className="w-full h-8 px-2.5 rounded-[8px] bg-[#19191b] border border-[#ededed]/[0.08] text-[13px] text-[#ededed] placeholder-[#85858b] focus:outline-none focus:border-[#38a3b8]"
          />
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-[#ededed]/[0.06]">
          {filteredVessels.length === 0 ? (
            <div className="p-5 text-[13px] leading-[19px] text-[#a1a1a6] space-y-2">
              <div className="flex items-center gap-2 text-[#ededed] font-medium">
                <Anchor className="w-4 h-4 text-[#85858b] stroke-[1.5]" />
                <span>Waiting for AIS bursts</span>
              </div>
              <p>
                {isRunning
                  ? 'Listening on 161.975 and 162.025 MHz. Keep the 45 cm dipole vertical near a window facing the harbour.'
                  : 'Click Start AIS receiver to track ferries, tugs, and vessels around Hong Kong.'}
              </p>
            </div>
          ) : (
            filteredVessels.map((v) => {
              const active = v.mmsi === selectedMmsi;
              return (
                <button
                  key={v.mmsi}
                  type="button"
                  onClick={() => handleSelectRow(v)}
                  className={`w-full px-4 py-2.5 text-left flex items-center justify-between gap-2 transition-colors duration-150 cursor-pointer ${
                    active ? 'bg-[#232325]' : 'hover:bg-[#19191b]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[#ededed] truncate">
                      {v.shipname || `MMSI ${v.mmsi}`}
                    </div>
                    <div className="text-[11px] font-mono-num text-[#85858b] truncate">
                      {v.shiptype_text || v.mmsi}
                      {v.destination ? ` · ${v.destination}` : ''}
                    </div>
                  </div>
                  <div className="text-right shrink-0 font-mono-num">
                    <div className="text-[12px] text-[#ededed]">
                      {v.sog_kt !== null ? `${v.sog_kt} kt` : '—'}
                    </div>
                    <div className="text-[11px] text-[#85858b]">
                      {v.channel ? `Ch ${v.channel}` : `${v.age_s}s`}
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
