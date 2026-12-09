import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import {
  Anchor,
  Bell,
  Check,
  Copy,
  Crosshair,
  ExternalLink,
  History,
  List,
  LocateFixed,
  Play,
  Satellite,
  Ship,
  X,
} from 'lucide-react';
import { api } from '../api';
import { mountBaseMapLayer } from '../mapLayerHelper';
import { MAP_STYLES, MapStyleId, SEAMARK_TILE_URL, getMapStyle } from '../mapStyles';
import {
  AisSnapshot,
  HardwareStatus,
  MapTimelineDetail,
  RecordedTrackDetail,
  RecordedTrackSummary,
  VesselEnrichment,
  VesselRecord,
} from '../types';
import {
  formatAgeShort,
  formatLastUpdatedFromAge,
  formatLastUpdatedFromEpoch,
  interpolateTimelineTarget,
} from '../trackerUtils';
import { MapStylePicker } from './MapStylePicker';
import { RoutePlaybackBar } from './RoutePlaybackBar';
import { TrackerDrawerSection, WatchDraftPrefill } from './TrackerDrawerSection';

interface AisViewProps {
  status: HardwareStatus | null;
  snapshot: AisSnapshot;
  trackerAlertTick: number;
  onStartAis: () => void;
  onLocateDevice: () => void;
  onLocateV4lGps: () => void;
  gpsBusy: boolean;
  gpsNotice: string | null;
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

function makeShipIcon(v: VesselRecord, selected: boolean, stale = false): L.DivIcon {
  const angle = v.heading_deg ?? v.cog_deg ?? 0;
  const fill = vesselColor(v.vessel_class, selected);
  const size = selected ? 24 : 20;
  const ring = selected
    ? `<circle cx="12" cy="12" r="10.5" fill="none" stroke="#38a3b8" stroke-width="1.3" stroke-dasharray="3 2"/>`
    : stale
      ? `<circle cx="12" cy="12" r="10" fill="none" stroke="#85858b" stroke-width="1" stroke-dasharray="2 2"/>`
      : '';
  const opacity = stale ? 'opacity:0.58;' : '';
  const html = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" style="transform: rotate(${angle}deg); display:block; ${opacity}">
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

export const AisView: React.FC<AisViewProps> = ({
  status,
  snapshot,
  trackerAlertTick,
  onStartAis,
  onLocateDevice,
  onLocateV4lGps,
  gpsBusy,
  gpsNotice,
  coachNode,
}) => {
  const mapElRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const seamarkLayerRef = useRef<L.TileLayer | null>(null);
  const vesselLayerRef = useRef<L.LayerGroup | null>(null);
  const trackLayerRef = useRef<L.LayerGroup | null>(null);
  const homeLayerRef = useRef<L.LayerGroup | null>(null);
  const playbackLayerRef = useRef<L.LayerGroup | null>(null);
  const prevUserCoordRef = useRef<string>('');

  const [drawerTab, setDrawerTab] = useState<'live' | 'watch' | 'history'>('live');
  const [watchPrefill, setWatchPrefill] = useState<WatchDraftPrefill | null>(null);
  const [unreadAlerts, setUnreadAlerts] = useState(0);
  const [playbackTrack, setPlaybackTrack] = useState<RecordedTrackDetail | null>(null);
  const [playbackIdx, setPlaybackIdx] = useState(0);
  const [playbackPlaying, setPlaybackPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(15);
  const [playbackFollow, setPlaybackFollow] = useState(true);
  const [playbackMsg, setPlaybackMsg] = useState<string | null>(null);
  const [mapTimeline, setMapTimeline] = useState<MapTimelineDetail | null>(null);
  const [timelineTs, setTimelineTs] = useState(0);
  const [mapPlaying, setMapPlaying] = useState(false);
  const [mapSpeed, setMapSpeed] = useState(60);
  const [activeReplayCount, setActiveReplayCount] = useState(0);
  const [lastKnownTracks, setLastKnownTracks] = useState<RecordedTrackSummary[]>([]);
  const [showLastKnown, setShowLastKnown] = useState(true);

  const [selectedMmsi, setSelectedMmsi] = useState<string | null>(null);
  const [enrichment, setEnrichment] = useState<VesselEnrichment | null>(null);
  const [enrichLoading, setEnrichLoading] = useState(false);
  const [copiedCoords, setCopiedCoords] = useState(false);

  const [filterQuery, setFilterQuery] = useState('');
  const [mapStyleId, setMapStyleId] = useState<MapStyleId>(() => {
    const saved = localStorage.getItem('hk_sdr_map_style') as MapStyleId | null;
    return saved && MAP_STYLES.some((s) => s.id === saved) ? saved : 'ofm_dark';
  });
  const [mapFallbackNotice, setMapFallbackNotice] = useState<string | null>(null);
  const [showSeamarks, setShowSeamarks] = useState(true);
  const [showTrails, setShowTrails] = useState(true);
  const [locateMenuOpen, setLocateMenuOpen] = useState(false);
  const [desktopDrawerOpen, setDesktopDrawerOpen] = useState(true);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  useEffect(() => {
    const onThemeChange = (e: Event) => {
      const nextTheme = (e as CustomEvent<string>).detail;
      setMapStyleId(nextTheme === 'daylight' ? 'ofm_liberty' : 'ofm_dark');
    };
    window.addEventListener('hk-theme-change', onThemeChange);
    return () => window.removeEventListener('hk-theme-change', onThemeChange);
  }, []);

  const userLat = status?.user_lat ?? 22.3193;
  const userLon = status?.user_lon ?? 114.1694;
  const isRunning = status?.mode === 'ais' && snapshot.running;
  const activeStyle = getMapStyle(mapStyleId);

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

  // Fetch free ITU MID flag & Wikimedia Commons ship photo when selected
  useEffect(() => {
    if (!selectedMmsi) {
      setEnrichment(null);
      return;
    }
    let cancelled = false;
    setEnrichLoading(true);
    api
      .enrichVessel(selectedMmsi, selectedVessel?.shipname, selectedVessel?.imo)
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
  }, [selectedMmsi, selectedVessel?.shipname, selectedVessel?.imo]);

  useEffect(() => {
    if (!mapElRef.current || mapRef.current) return;

    const map = L.map(mapElRef.current, {
      center: HARBOUR_CENTER,
      zoom: 12,
      zoomControl: true,
      attributionControl: true,
    });

    seamarkLayerRef.current = L.tileLayer(SEAMARK_TILE_URL, {
      maxZoom: 18,
      className: 'hk-seamark-layer',
      opacity: 0.9,
      zIndex: 250,
    }).addTo(map);

    homeLayerRef.current = L.layerGroup().addTo(map);
    trackLayerRef.current = L.layerGroup().addTo(map);
    playbackLayerRef.current = L.layerGroup().addTo(map);
    vesselLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    const mapEl = mapElRef.current;
    let lastDragEnd = 0;
    let didDrag = false;
    let downPt: { x: number; y: number } | null = null;

    const clearSelection = () => {
      setSelectedMmsi(null);
      setPlaybackPlaying(false);
      setPlaybackTrack(null);
    };

    map.on('dragstart', () => {
      didDrag = true;
    });
    map.on('dragend', () => {
      lastDragEnd = Date.now();
    });
    map.on('click', () => {
      if (Date.now() - lastDragEnd < 150) return;
      clearSelection();
    });

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) {
        downPt = null;
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest('.leaflet-marker-icon, .leaflet-control, .leaflet-popup, button, a')) {
        downPt = null;
        return;
      }
      didDrag = false;
      downPt = { x: e.clientX, y: e.clientY };
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!downPt || e.button !== 0) {
        downPt = null;
        return;
      }
      const dist = Math.hypot(e.clientX - downPt.x, e.clientY - downPt.y);
      downPt = null;
      if (didDrag || dist > 6 || Date.now() - lastDragEnd < 150) return;
      clearSelection();
    };

    mapEl.addEventListener('pointerdown', onPointerDown);
    mapEl.addEventListener('pointerup', onPointerUp);

    const ro = new ResizeObserver(() => {
      map.invalidateSize();
    });
    ro.observe(mapEl);

    return () => {
      mapEl.removeEventListener('pointerdown', onPointerDown);
      mapEl.removeEventListener('pointerup', onPointerUp);
      ro.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, []);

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

  useEffect(() => {
    const map = mapRef.current;
    const seamarks = seamarkLayerRef.current;
    if (!map || !seamarks) return;
    if (showSeamarks && !map.hasLayer(seamarks)) {
      seamarks.addTo(map);
    } else if (!showSeamarks && map.hasLayer(seamarks)) {
      map.removeLayer(seamarks);
    }
  }, [showSeamarks]);

  useEffect(() => {
    const homeLayer = homeLayerRef.current;
    if (!homeLayer) return;
    homeLayer.clearLayers();
    L.circleMarker([userLat, userLon], {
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
      .addTo(homeLayer);

    const coordKey = `${userLat.toFixed(5)},${userLon.toFixed(5)}`;
    if (prevUserCoordRef.current && prevUserCoordRef.current !== coordKey) {
      mapRef.current?.panTo([userLat, userLon], { animate: true });
    }
    prevUserCoordRef.current = coordKey;
  }, [userLat, userLon]);

  useEffect(() => {
    const vLayer = vesselLayerRef.current;
    const tLayer = trackLayerRef.current;
    if (!vLayer || !tLayer) return;

    vLayer.clearLayers();
    tLayer.clearLayers();

    // Hide live vessels while replaying whole-map or single-target history
    if (mapTimeline) return;

    const liveMmsi = new Set<string>();
    snapshot.vessels.forEach((v) => {
      liveMmsi.add(v.mmsi);
      const isSelected = v.mmsi === selectedMmsi;
      if (showTrails && v.trail.length >= 2 && isSelected) {
        L.polyline(v.trail, {
          color: '#38a3b8',
          weight: 2,
          opacity: 0.85,
        }).addTo(tLayer);
      }

      if (v.lat !== null && v.lon !== null) {
        const marker = L.marker([v.lat, v.lon], {
          icon: makeShipIcon(v, isSelected, v.age_s > 180),
        });
        const label = v.shipname || `MMSI ${v.mmsi}`;
        const spdStr = v.sog_kt !== null ? `${v.sog_kt} kt` : 'SOG —';
        const updStr = formatLastUpdatedFromAge(v.age_s, snapshot.now);
        marker.bindTooltip(`${label} · ${spdStr} · ${updStr}`, {
          direction: 'top',
          offset: [0, -10],
          className: 'hk-marker-tooltip',
        });
        marker.on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          setSelectedMmsi(v.mmsi);
        });
        marker.addTo(vLayer);
      }
    });

    // Plot last-known locations from SQLite for vessels that dropped out of live snapshot
    if (showLastKnown) {
      lastKnownTracks.forEach((tr) => {
        if (liveMmsi.has(tr.target_id)) return;
        if (tr.last_lat === null || tr.last_lon === null) return;
        const isSelected = tr.target_id === selectedMmsi;
        const ghost: VesselRecord = {
          mmsi: tr.target_id,
          shipname: tr.name,
          callsign: null,
          shiptype: null,
          shiptype_text: null,
          vessel_class: 'other',
          destination: null,
          status_text: tr.last_status,
          lat: tr.last_lat,
          lon: tr.last_lon,
          sog_kt: tr.last_speed_kt,
          cog_deg: tr.last_heading,
          heading_deg: tr.last_heading,
          channel: null,
          signal_db: null,
          dist_nm: null,
          msg_count: tr.point_count,
          age_s: Math.max(0, Date.now() / 1000 - tr.last_seen),
          trail: [],
        };
        const marker = L.marker([tr.last_lat, tr.last_lon], {
          icon: makeShipIcon(ghost, isSelected, true),
        });
        const spdStr = tr.last_speed_kt !== null ? `${tr.last_speed_kt.toFixed(1)} kt` : 'Last known';
        marker.bindTooltip(
          `${tr.name} · ${spdStr} · Last updated ${formatLastUpdatedFromEpoch(tr.last_seen)}`,
          {
            direction: 'top',
            offset: [0, -10],
            className: 'hk-marker-tooltip',
          }
        );
        marker.on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          void handlePlayTrack(tr.target_id, 24);
        });
        marker.addTo(vLayer);
      });
    }
  }, [snapshot.vessels, snapshot.now, selectedMmsi, showTrails, mapTimeline, showLastKnown, lastKnownTracks]);

  // Periodically refresh SQLite last-known vessels for map persistence
  useEffect(() => {
    let alive = true;
    const pullLastKnown = () => {
      api
        .getRecordedTracks('ais', false, 24, 100)
        .then((res) => {
          if (alive) setLastKnownTracks(res.tracks || []);
        })
        .catch(() => {});
    };
    pullLastKnown();
    const id = window.setInterval(pullLastKnown, 20000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [trackerAlertTick]);

  useEffect(() => {
    api
      .getTrackerAlerts('ais', 50)
      .then((res) => {
        setUnreadAlerts((res.alerts || []).filter((a) => !a.acknowledged).length);
      })
      .catch(() => {});
  }, [trackerAlertTick, drawerTab]);

  // Render recorded vessel route polyline + animated playback marker (single-target or whole-map)
  useEffect(() => {
    const pbLayer = playbackLayerRef.current;
    if (!pbLayer) return;
    pbLayer.clearLayers();

    if (mapTimeline && mapTimeline.targets.length > 0) {
      let visible = 0;
      mapTimeline.targets.forEach((t) => {
        const st = interpolateTimelineTarget(t, timelineTs, 900, 3600);
        if (!st) return;
        visible += 1;

        if (st.trailCoords.length >= 2) {
          L.polyline(st.trailCoords, {
            color: t.watched ? '#4cc38a' : '#d99b26',
            weight: t.watched ? 2.2 : 1.4,
            opacity: st.isStale ? 0.35 : 0.72,
          }).addTo(pbLayer);
        }

        const pseudoVessel: VesselRecord = {
          mmsi: t.target_id,
          shipname: t.name,
          callsign: null,
          shiptype: null,
          shiptype_text: null,
          vessel_class: t.watched ? 'passenger' : 'cargo',
          destination: null,
          status_text: st.statusText,
          lat: st.lat,
          lon: st.lon,
          sog_kt: st.speedKt,
          cog_deg: st.headingDeg,
          heading_deg: st.headingDeg,
          channel: null,
          signal_db: null,
          dist_nm: null,
          msg_count: t.points.length,
          age_s: Math.max(0, timelineTs - st.lastPtTs),
          trail: [],
        };

        L.marker([st.lat, st.lon], {
          icon: makeShipIcon(pseudoVessel, t.watched, st.isStale),
        })
          .bindTooltip(
            `${t.name} · ${st.speedKt !== null ? `${st.speedKt.toFixed(1)} kt` : '— kt'} · ${
              st.isStale
                ? `Last known ${formatAgeShort(timelineTs - st.lastPtTs)}`
                : new Date(st.lastPtTs * 1000).toLocaleTimeString()
            }`,
            { direction: 'top', offset: [0, -10], className: 'hk-marker-tooltip' }
          )
          .addTo(pbLayer);
      });
      setActiveReplayCount(visible);
      return;
    }

    if (!playbackTrack || playbackTrack.points.length === 0) return;

    const coords: [number, number][] = playbackTrack.points.map((p) => [p.lat, p.lon]);
    if (coords.length >= 2) {
      L.polyline(coords, {
        color: '#d99b26',
        weight: 2.5,
        opacity: 0.85,
        dashArray: '6 4',
      }).addTo(pbLayer);
    }

    L.circleMarker(coords[0], {
      radius: 4,
      color: '#4cc38a',
      weight: 2,
      fillColor: '#0f0f10',
      fillOpacity: 1,
    })
      .bindTooltip('Route start', { direction: 'top', className: 'hk-marker-tooltip' })
      .addTo(pbLayer);

    const idx = Math.max(0, Math.min(playbackTrack.points.length - 1, playbackIdx));
    const cur = playbackTrack.points[idx];
    const pseudoVessel: VesselRecord = {
      mmsi: playbackTrack.target_id,
      shipname: playbackTrack.name,
      callsign: null,
      shiptype: null,
      shiptype_text: null,
      vessel_class: 'passenger',
      destination: null,
      status_text: cur.status_text,
      lat: cur.lat,
      lon: cur.lon,
      sog_kt: cur.speed_kt,
      cog_deg: cur.heading_deg,
      heading_deg: cur.heading_deg,
      channel: null,
      signal_db: null,
      dist_nm: null,
      msg_count: 1,
      age_s: 0,
      trail: [],
    };
    L.marker([cur.lat, cur.lon], {
      icon: makeShipIcon(pseudoVessel, true),
    })
      .bindTooltip(
        `${playbackTrack.name} · ${cur.speed_kt !== null ? `${cur.speed_kt.toFixed(1)} kt` : '— kt'} · ${new Date(cur.ts * 1000).toLocaleTimeString()}`,
        { direction: 'top', offset: [0, -10], className: 'hk-marker-tooltip' }
      )
      .addTo(pbLayer);

    if (playbackFollow && mapRef.current) {
      mapRef.current.panTo([cur.lat, cur.lon], { animate: false });
    }
  }, [playbackTrack, playbackIdx, playbackFollow, mapTimeline, timelineTs]);

  const handlePlayTrack = async (targetId: string, sinceHours = 24) => {
    setPlaybackMsg(null);
    setMapTimeline(null);
    setMapPlaying(false);
    try {
      const detail = await api.getTrackPoints('ais', targetId, sinceHours);
      if (!detail.points.length) {
        setPlaybackMsg(`No recorded points yet for ${targetId}`);
        window.setTimeout(() => setPlaybackMsg(null), 4000);
        return;
      }
      setPlaybackTrack(detail);
      setPlaybackIdx(0);
      setPlaybackPlaying(detail.points.length > 1);
      setMobileDrawerOpen(false);
      if (mapRef.current) {
        mapRef.current.setView([detail.points[0].lat, detail.points[0].lon], Math.max(mapRef.current.getZoom(), 13));
      }
    } catch {
      setPlaybackMsg(`Failed to load recorded route for ${targetId}`);
      window.setTimeout(() => setPlaybackMsg(null), 4000);
    }
  };

  const handlePlayWholeMap = async (sinceHours: number, watchedOnly: boolean) => {
    setPlaybackMsg(null);
    setPlaybackTrack(null);
    setPlaybackPlaying(false);
    try {
      const tl = await api.getMapTimeline('ais', sinceHours, watchedOnly, 80);
      if (!tl.targets.length || tl.end_ts <= 0) {
        setPlaybackMsg('No saved vessel routes in this time window yet.');
        window.setTimeout(() => setPlaybackMsg(null), 4000);
        return;
      }
      setMapTimeline(tl);
      setTimelineTs(tl.start_ts);
      setMapPlaying(tl.end_ts > tl.start_ts);
      setMobileDrawerOpen(false);
      if (mapRef.current) {
        const pts: [number, number][] = [];
        tl.targets.forEach((t) => {
          if (t.points.length) pts.push([t.points[0].lat, t.points[0].lon]);
        });
        if (pts.length >= 2) {
          mapRef.current.fitBounds(L.latLngBounds(pts), { padding: [48, 48], maxZoom: 13 });
        } else if (pts.length === 1) {
          mapRef.current.setView(pts[0], 13);
        }
      }
    } catch {
      setPlaybackMsg('Failed to load whole-map vessel history.');
      window.setTimeout(() => setPlaybackMsg(null), 4000);
    }
  };

  const handleWatchVessel = (v: VesselRecord) => {
    setWatchPrefill({
      target_id: v.mmsi,
      label: v.shipname || `MMSI ${v.mmsi}`,
      nonce: Date.now(),
    });
    setDrawerTab('watch');
  };

  const handleSelectRow = (v: VesselRecord) => {
    setSelectedMmsi(v.mmsi);
    setMobileDrawerOpen(false);
    if (v.lat !== null && v.lon !== null && mapRef.current) {
      mapRef.current.panTo([v.lat, v.lon], { animate: true });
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
      {/* Drawer mode tabs: Live / Watch / History */}
      <div className="px-3 pt-2.5 pb-2 border-b border-[var(--hk-border)] shrink-0 flex items-center gap-1.5">
        <div className="flex-1 grid grid-cols-3 gap-1 p-0.5 rounded-xl bg-[var(--hk-surface)] border border-[var(--hk-border)]">
          <button
            type="button"
            onClick={() => setDrawerTab('live')}
            className={`h-7 rounded-[8px] text-[12px] font-medium flex items-center justify-center gap-1 cursor-pointer ${
              drawerTab === 'live'
                ? 'bg-[var(--hk-surface-raised)] text-[var(--hk-text)]'
                : 'text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)]'
            }`}
          >
            <Ship className="w-3.5 h-3.5" />
            <span>Live</span>
          </button>
          <button
            type="button"
            onClick={() => setDrawerTab('watch')}
            className={`relative h-7 rounded-[8px] text-[12px] font-medium flex items-center justify-center gap-1 cursor-pointer ${
              drawerTab === 'watch'
                ? 'bg-[var(--hk-surface-raised)] text-[var(--hk-text)]'
                : 'text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)]'
            }`}
          >
            <Bell className="w-3.5 h-3.5" />
            <span>Watch</span>
            {unreadAlerts > 0 && (
              <span className="px-1 min-w-[16px] h-4 rounded-full bg-[#38a3b8] text-[#0f0f10] text-[10px] font-bold flex items-center justify-center">
                {unreadAlerts}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setDrawerTab('history')}
            className={`h-7 rounded-[8px] text-[12px] font-medium flex items-center justify-center gap-1 cursor-pointer ${
              drawerTab === 'history'
                ? 'bg-[var(--hk-surface-raised)] text-[var(--hk-text)]'
                : 'text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)]'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>History</span>
          </button>
        </div>

        <button
          type="button"
          onClick={() => setDesktopDrawerOpen(false)}
          className="hidden md:flex w-8 h-8 rounded-xl bg-[var(--hk-surface)] hover:bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] items-center justify-center text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] cursor-pointer shrink-0"
          title="Collapse vessels drawer"
          aria-label="Collapse vessels drawer"
        >
          <X className="w-4 h-4 stroke-[1.5]" />
        </button>
      </div>

      {drawerTab !== 'live' ? (
        <>
          <TrackerDrawerSection
            kind="ais"
            tab={drawerTab}
            prefill={watchPrefill}
            alertRefreshTick={trackerAlertTick}
            activePlaybackId={playbackTrack?.target_id ?? null}
            wholeMapActive={mapTimeline !== null}
            onPlayTrack={(tid, hrs) => void handlePlayTrack(tid, hrs)}
            onPlayWholeMap={(hrs, wOnly) => void handlePlayWholeMap(hrs, wOnly)}
            onSelectTarget={(tid) => {
              const found = snapshot.vessels.find(
                (v) => v.mmsi === tid || v.shipname?.toUpperCase() === tid.toUpperCase()
              );
              if (found) {
                setDrawerTab('live');
                handleSelectRow(found);
              }
            }}
          />
          {coachNode}
        </>
      ) : (
        <>
      {selectedVessel && (
        <div className="p-4 border-b border-[#ededed]/[0.08] bg-[#19191b] shrink-0 space-y-3 max-h-[55%] overflow-y-auto">
          {/* Vessel Photo Header */}
          <div className="relative h-32 rounded-[10px] overflow-hidden bg-[#0f0f10] border border-[#ededed]/[0.08] flex items-center justify-center">
            {enrichment?.photo_url ? (
              <>
                <img
                  src={enrichment.photo_url}
                  alt={selectedVessel.shipname || selectedVessel.mmsi}
                  className="w-full h-full object-cover"
                />
                {enrichment.photo_credit && (
                  <a
                    href={enrichment.photo_link || '#'}
                    target="_blank"
                    rel="noreferrer"
                    className="absolute bottom-1.5 right-1.5 px-2 py-0.5 rounded-[4px] bg-[#0f0f10]/80 text-[11px] text-[#a1a1a6] hover:text-[#ededed] flex items-center gap-1 max-w-[85%] truncate"
                  >
                    <span className="truncate">© {enrichment.photo_credit}</span>
                    <ExternalLink className="w-3 h-3 stroke-[1.5] shrink-0" />
                  </a>
                )}
              </>
            ) : (
              <div className="flex flex-col items-center gap-1.5 text-[#85858b] px-3 text-center">
                <Ship className="w-6 h-6 stroke-[1.5]" />
                <span className="text-[11px]">
                  {enrichLoading ? 'Looking up vessel photo...' : 'No free photo indexed'}
                </span>
                {!enrichLoading && (
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <a
                      href={
                        selectedVessel.imo || enrichment?.imo
                          ? `https://www.vesselfinder.com/vessels/details/${selectedVessel.imo || enrichment?.imo}`
                          : `https://www.vesselfinder.com/vessels?name=${encodeURIComponent(selectedVessel.mmsi)}`
                      }
                      target="_blank"
                      rel="noreferrer"
                      className="px-2 py-0.5 rounded-[4px] bg-[#1b1b1e] hover:bg-[#27272b] border border-[#ededed]/[0.08] text-[10px] text-[#a1a1a6] hover:text-[#ededed] flex items-center gap-1"
                    >
                      <span>VesselFinder</span>
                      <ExternalLink className="w-2.5 h-2.5 stroke-[1.5]" />
                    </a>
                    <a
                      href={`https://www.marinetraffic.com/en/ais/details/ships/mmsi:${encodeURIComponent(selectedVessel.mmsi)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="px-2 py-0.5 rounded-[4px] bg-[#1b1b1e] hover:bg-[#27272b] border border-[#ededed]/[0.08] text-[10px] text-[#a1a1a6] hover:text-[#ededed] flex items-center gap-1"
                    >
                      <span>MarineTraffic</span>
                      <ExternalLink className="w-2.5 h-2.5 stroke-[1.5]" />
                    </a>
                    <a
                      href={
                        selectedVessel.imo || enrichment?.imo
                          ? `https://www.shipspotting.com/photos/gallery?imo=${selectedVessel.imo || enrichment?.imo}`
                          : `https://www.shipspotting.com/photos/gallery?mmsi=${encodeURIComponent(selectedVessel.mmsi)}`
                      }
                      target="_blank"
                      rel="noreferrer"
                      className="px-2 py-0.5 rounded-[4px] bg-[#1b1b1e] hover:bg-[#27272b] border border-[#ededed]/[0.08] text-[10px] text-[#a1a1a6] hover:text-[#ededed] flex items-center gap-1"
                    >
                      <span>ShipSpotting</span>
                      <ExternalLink className="w-2.5 h-2.5 stroke-[1.5]" />
                    </a>
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => setSelectedMmsi(null)}
              className="absolute top-2 right-2 w-7 h-7 rounded-[6px] bg-[#0f0f10]/80 hover:bg-[#232325] text-[#ededed] flex items-center justify-center cursor-pointer"
              aria-label="Close vessel inspector"
            >
              <X className="w-4 h-4 stroke-[1.5]" />
            </button>
          </div>

          {/* Identity & Flag State */}
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="text-[15px] font-medium text-[#ededed] truncate">
                {selectedVessel.shipname || `MMSI ${selectedVessel.mmsi}`}
              </div>
              {enrichment?.flag_country && (
                <span className="px-2 py-0.5 rounded-[4px] bg-[#232325] border border-[#ededed]/[0.1] text-[11px] text-[#38a3b8] shrink-0">
                  {enrichment.flag_country}
                </span>
              )}
            </div>
            <div className="text-[12px] font-mono-num text-[#85858b] mt-0.5 truncate">
              MMSI {selectedVessel.mmsi}
              {selectedVessel.imo || enrichment?.imo
                ? ` · IMO ${selectedVessel.imo || enrichment?.imo}`
                : ''}
              {selectedVessel.channel ? ` · Ch ${selectedVessel.channel}` : ''}
            </div>
            {(selectedVessel.length_m || selectedVessel.draught_m) && (
              <div className="text-[12px] font-mono-num text-[#a1a1a6] mt-0.5">
                {selectedVessel.length_m && selectedVessel.beam_m
                  ? `${selectedVessel.length_m}m × ${selectedVessel.beam_m}m`
                  : ''}
                {selectedVessel.draught_m ? ` · Draught ${selectedVessel.draught_m}m` : ''}
              </div>
            )}
          </div>

          {/* Target GPS Location */}
          {selectedVessel.lat !== null && selectedVessel.lon !== null && (
            <div className="px-2.5 py-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06] flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[11px] text-[#85858b]">Last updated location</div>
                <div className="text-[12px] font-mono-num text-[#ededed] truncate">
                  {selectedVessel.lat.toFixed(5)}, {selectedVessel.lon.toFixed(5)}
                </div>
                <div className="text-[11px] font-mono-num text-[#38a3b8] truncate mt-0.5">
                  Updated {formatLastUpdatedFromAge(selectedVessel.age_s, snapshot.now)}
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => handleCopyTargetGps(selectedVessel.lat!, selectedVessel.lon!)}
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
                  href={`https://www.openstreetmap.org/?mlat=${selectedVessel.lat}&mlon=${selectedVessel.lon}#map=14/${selectedVessel.lat}/${selectedVessel.lon}`}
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
              <div className="text-[11px] text-[#85858b]">SOG</div>
              <div className="font-mono-num text-[#ededed] mt-0.5">
                {selectedVessel.sog_kt !== null ? `${selectedVessel.sog_kt} kt` : '—'}
              </div>
            </div>
            <div className="p-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06]">
              <div className="text-[11px] text-[#85858b]">COG / HDG</div>
              <div className="font-mono-num text-[#ededed] mt-0.5">
                {selectedVessel.cog_deg !== null ? `${selectedVessel.cog_deg}°` : '—'}
                {selectedVessel.heading_deg !== null ? ` / ${selectedVessel.heading_deg}°` : ''}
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
                {selectedVessel.shiptype_text || enrichment?.station_type || 'Unspecified'}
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

          <div className="grid grid-cols-2 gap-2 pt-1">
            <button
              type="button"
              onClick={() => handleWatchVessel(selectedVessel)}
              className="h-7 px-2.5 rounded-[7px] bg-[#232325] hover:bg-[#2c2c30] border border-[#ededed]/[0.1] text-[12px] text-[#ededed] flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Bell className="w-3.5 h-3.5 text-[#38a3b8]" />
              <span>Watch alerts</span>
            </button>
            <button
              type="button"
              onClick={() => void handlePlayTrack(selectedVessel.mmsi, 24)}
              className="h-7 px-2.5 rounded-[7px] bg-[#232325] hover:bg-[#2c2c30] border border-[#ededed]/[0.1] text-[12px] text-[#ededed] flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5 text-[#4cc38a]" />
              <span>Play route</span>
            </button>
          </div>
        </div>
      )}

      <div className="px-3.5 py-2.5 border-b border-[var(--hk-border)] shrink-0 flex items-center gap-2">
        <input
          type="text"
          value={filterQuery}
          onChange={(e) => setFilterQuery(e.target.value)}
          placeholder="Filter vessel, MMSI, or destination"
          className="flex-1 min-w-0 h-8 px-3 rounded-xl bg-[var(--hk-surface)] border border-[var(--hk-border)] text-[13px] text-[var(--hk-text)] placeholder-[var(--hk-text-muted)] focus:outline-none focus:border-[var(--hk-accent)]"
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
                    {v.channel ? `Ch ${v.channel} · ` : ''}
                    {formatAgeShort(v.age_s)}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
      {coachNode}
        </>
      )}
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

        <div className="absolute top-3 left-3 md:left-14 z-[500] flex items-center gap-2 md:gap-3 px-3 py-1.5 rounded-full hk-glass-pill max-w-[calc(100%-24px)] md:max-w-[calc(100%-70px)]">
          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`w-2 h-2 rounded-full ${isRunning ? 'bg-[#4cc38a]' : 'bg-[#85858b]'}`}
            />
            <span className="text-[12px] font-medium text-[var(--hk-text)]">
              {isRunning ? 'AIS 87B/88B' : 'Standby'}
            </span>
          </div>
          <span className="text-[12px] font-mono-num text-[var(--hk-text-secondary)] border-l border-[var(--hk-border)] pl-2.5 truncate">
            {snapshot.vessel_count} vessels ({snapshot.with_pos_count} plotted)
          </span>
          <span className="hidden sm:inline text-[12px] font-mono-num text-[var(--hk-text-muted)] border-l border-[var(--hk-border)] pl-2.5 shrink-0">
            {snapshot.messages} bursts
          </span>
        </div>

        {/* Bottom-left floating map actions */}
        <div className="absolute bottom-3 left-3 z-[500] flex items-center gap-1.5 md:gap-2">
          <button
            type="button"
            onClick={() => mapRef.current?.setView(HARBOUR_CENTER, 12)}
            className="h-8 px-2.5 sm:px-3 rounded-full hk-glass-pill flex items-center gap-1.5 text-[12px] text-[var(--hk-text)] cursor-pointer hover:opacity-95"
            aria-label="Center harbour"
          >
            <Crosshair className="w-3.5 h-3.5 text-[var(--hk-text-secondary)] stroke-[1.6]" />
            <span className="hidden sm:inline">Harbour</span>
          </button>

          <MapStylePicker
            styleId={mapStyleId}
            onChangeStyle={setMapStyleId}
            showSeamarks={showSeamarks}
            onToggleSeamarks={() => setShowSeamarks((s) => !s)}
            showTrails={showTrails}
            onToggleTrails={() => setShowTrails((t) => !t)}
          />

          <button
            type="button"
            onClick={() => setShowLastKnown((v) => !v)}
            className={`h-8 px-2.5 rounded-full hk-glass-pill text-[12px] cursor-pointer hidden sm:flex items-center gap-1.5 ${
              showLastKnown ? 'text-[#38a3b8]' : 'text-[var(--hk-text-secondary)]'
            }`}
            title="Show last-known locations of recently seen vessels"
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${showLastKnown ? 'bg-[#38a3b8]' : 'bg-[#85858b]'}`}
            />
            <span>Last known</span>
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setLocateMenuOpen((o) => !o)}
              disabled={gpsBusy}
              className="h-8 px-3 rounded-full hk-glass-pill flex items-center gap-1.5 text-[12px] text-[var(--hk-text)] cursor-pointer hover:opacity-95"
            >
              <LocateFixed className="w-3.5 h-3.5 text-[var(--hk-accent)] stroke-[1.6]" />
              <span className="hidden sm:inline">{gpsBusy ? 'Scanning GPS...' : 'Locate me'}</span>
            </button>

            {locateMenuOpen && (
              <div className="absolute bottom-10 left-0 w-64 p-2 rounded-2xl hk-glass-panel space-y-1 z-50">
                <button
                  type="button"
                  onClick={() => {
                    setLocateMenuOpen(false);
                    onLocateDevice();
                  }}
                  className="w-full px-3 py-2 rounded-xl text-left text-[12px] text-[var(--hk-text)] hover:bg-[var(--hk-surface-raised)] flex items-center gap-2 cursor-pointer"
                >
                  <LocateFixed className="w-4 h-4 text-[#4cc38a] stroke-[1.5]" />
                  <div>
                    <div className="font-medium">Use device / phone GPS</div>
                    <div className="text-[11px] text-[var(--hk-text-muted)]">Instant, keeps AIS running</div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLocateMenuOpen(false);
                    onLocateV4lGps();
                  }}
                  className="w-full px-3 py-2 rounded-xl text-left text-[12px] text-[var(--hk-text)] hover:bg-[var(--hk-surface-raised)] flex items-center gap-2 cursor-pointer"
                >
                  <Satellite className="w-4 h-4 text-[var(--hk-accent)] stroke-[1.5]" />
                  <div>
                    <div className="font-medium">Pause AIS & scan V4L L1</div>
                    <div className="text-[11px] text-[var(--hk-text-muted)]">Scans 1575.42 MHz, then resumes</div>
                  </div>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Desktop collapsed reopen pill */}
        {!desktopDrawerOpen && (
          <button
            type="button"
            onClick={() => setDesktopDrawerOpen(true)}
            className="hidden md:flex absolute top-3 right-3 z-[500] h-8 px-3.5 rounded-full hk-glass-pill items-center gap-1.5 text-[12px] font-medium text-[var(--hk-text)] cursor-pointer"
          >
            <List className="w-3.5 h-3.5 text-[var(--hk-accent)] stroke-[1.6]" />
            <span>Vessels ({snapshot.vessel_count})</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => setMobileDrawerOpen(true)}
          className="md:hidden absolute bottom-3 right-3 z-[500] h-8 px-3 rounded-full hk-glass-pill flex items-center gap-1.5 text-[12px] font-medium text-[var(--hk-text)] cursor-pointer"
        >
          <List className="w-3.5 h-3.5 text-[var(--hk-accent)] stroke-[1.6]" />
          <span>{snapshot.vessel_count}</span>
        </button>

        {(gpsNotice || mapFallbackNotice || playbackMsg) && (
          <div className="absolute top-14 left-14 z-[500] max-w-sm px-3.5 py-2 rounded-xl hk-glass-panel text-[12px] text-[var(--hk-text)]">
            {gpsNotice || mapFallbackNotice || playbackMsg}
          </div>
        )}

        {mapTimeline ? (
          <RoutePlaybackBar
            mode="map"
            timeline={mapTimeline}
            currentTs={timelineTs}
            activeCount={activeReplayCount}
            playing={mapPlaying}
            speedMult={mapSpeed}
            onTogglePlay={() => setMapPlaying((p) => !p)}
            onSeekTs={setTimelineTs}
            onChangeSpeed={setMapSpeed}
            onClose={() => {
              setMapPlaying(false);
              setMapTimeline(null);
            }}
          />
        ) : (
          playbackTrack && (
            <RoutePlaybackBar
              mode="single"
              track={playbackTrack}
              cursorIndex={playbackIdx}
              playing={playbackPlaying}
              speedMult={playbackSpeed}
              follow={playbackFollow}
              onTogglePlay={() => setPlaybackPlaying((p) => !p)}
              onSeek={setPlaybackIdx}
              onChangeSpeed={setPlaybackSpeed}
              onToggleFollow={() => setPlaybackFollow((f) => !f)}
              onClose={() => {
                setPlaybackPlaying(false);
                setPlaybackTrack(null);
              }}
            />
          )
        )}

        {!isRunning && !playbackTrack && !mapTimeline && (
          <div className="absolute inset-0 z-[450] bg-[#0f0f10]/35 flex items-center justify-center p-6 pointer-events-none">
            <div className="pointer-events-auto max-w-sm p-5 rounded-2xl hk-glass-panel space-y-3">
              <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--hk-text)]">
                <Ship className="w-4 h-4 text-[var(--hk-accent)] stroke-[1.5]" />
                <span>Start Victoria Harbour AIS</span>
              </div>
              <p className="text-[13px] leading-[19px] text-[var(--hk-text-secondary)]">
                Set both telescopic dipole legs to 44–46 cm vertically. AIS-catcher decodes
                161.975 MHz and 162.025 MHz simultaneously in one 2.4 MS/s slice.
              </p>
              <button
                type="button"
                onClick={onStartAis}
                className="h-9 px-4 rounded-xl text-[13px] font-semibold bg-[var(--hk-accent)] text-[var(--hk-accent-fg)] cursor-pointer"
              >
                Start AIS receiver
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Desktop floating glass drawer */}
      {desktopDrawerOpen && (
        <aside className="hidden md:flex absolute top-3 right-3 bottom-3 w-[340px] z-[500] rounded-2xl hk-glass-panel flex-col min-h-0 overflow-hidden hk-modal-in">
          {sidebarContent}
        </aside>
      )}

      {/* Mobile slide-over drawer */}
      {mobileDrawerOpen && (
        <div className="md:hidden fixed inset-0 z-[1000] bg-[#0f0f10]/80 flex justify-end">
          <aside className="w-full max-w-sm bg-[#141415] border-l border-[#ededed]/[0.1] flex flex-col h-full">
            <div className="h-12 px-4 border-b border-[#ededed]/[0.08] flex items-center justify-between">
              <span className="text-[14px] font-medium text-[#ededed]">Marine AIS Vessels & Coach</span>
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
