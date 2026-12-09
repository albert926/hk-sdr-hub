import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import {
  Bell,
  Check,
  Copy,
  Crosshair,
  ExternalLink,
  History,
  List,
  LocateFixed,
  Navigation,
  Plane,
  Play,
  Radio,
  Satellite,
  X,
} from 'lucide-react';
import { api } from '../api';
import { mountBaseMapLayer } from '../mapLayerHelper';
import { MAP_STYLES, MapStyleId, getMapStyle } from '../mapStyles';
import {
  AdsbSnapshot,
  AircraftEnrichment,
  AircraftRecord,
  HardwareStatus,
  MapTimelineDetail,
  RecordedTrackDetail,
  RecordedTrackSummary,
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

interface AdsbViewProps {
  status: HardwareStatus | null;
  snapshot: AdsbSnapshot;
  trackerAlertTick: number;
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

function makePlaneIcon(
  track: number | null,
  altFt: number | null,
  selected: boolean,
  stale = false
): L.DivIcon {
  const angle = track ?? 0;
  const fill = altColor(altFt, selected);
  const size = selected ? 26 : 22;
  const ring = selected
    ? `<circle cx="12" cy="12" r="10.5" fill="none" stroke="#38a3b8" stroke-width="1.3" stroke-dasharray="3 2"/>`
    : stale
      ? `<circle cx="12" cy="12" r="10" fill="none" stroke="#85858b" stroke-width="1" stroke-dasharray="2 2"/>`
      : '';
  const opacity = stale ? 'opacity:0.55;' : '';
  const html = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" style="transform: rotate(${angle}deg); display:block; ${opacity}">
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
  trackerAlertTick,
  onStartAdsb,
  onLocateDevice,
  onLocateV4lGps,
  gpsBusy,
  gpsNotice,
  coachNode,
}) => {
  const mapElRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const aircraftLayerRef = useRef<L.LayerGroup | null>(null);
  const trailLayerRef = useRef<L.LayerGroup | null>(null);
  const refLayerRef = useRef<L.LayerGroup | null>(null);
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
  const [mapSpeed, setMapSpeed] = useState(30);
  const [activeReplayCount, setActiveReplayCount] = useState(0);
  const [lastKnownTracks, setLastKnownTracks] = useState<RecordedTrackSummary[]>([]);
  const [showLastKnown, setShowLastKnown] = useState(true);

  const [selectedHex, setSelectedHex] = useState<string | null>(null);
  const [enrichment, setEnrichment] = useState<AircraftEnrichment | null>(null);
  const [enrichLoading, setEnrichLoading] = useState(false);
  const [copiedCoords, setCopiedCoords] = useState(false);

  const [filterQuery, setFilterQuery] = useState('');
  const [mapStyleId, setMapStyleId] = useState<MapStyleId>(() => {
    const saved = localStorage.getItem('hk_sdr_map_style') as MapStyleId | null;
    return saved && MAP_STYLES.some((s) => s.id === saved) ? saved : 'ofm_dark';
  });
  const [mapFallbackNotice, setMapFallbackNotice] = useState<string | null>(null);
  const [showRings, setShowRings] = useState(true);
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

    refLayerRef.current = L.layerGroup().addTo(map);
    trailLayerRef.current = L.layerGroup().addTo(map);
    playbackLayerRef.current = L.layerGroup().addTo(map);
    aircraftLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    const mapEl = mapElRef.current;
    let lastDragEnd = 0;
    let didDrag = false;
    let downPt: { x: number; y: number } | null = null;

    const clearSelection = () => {
      setSelectedHex(null);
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

  // Swap OpenFreeMap vector / raster base layer dynamically with OSM raster fallback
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

    const coordKey = `${userLat.toFixed(5)},${userLon.toFixed(5)}`;
    if (prevUserCoordRef.current && prevUserCoordRef.current !== coordKey) {
      mapRef.current?.panTo(center, { animate: true });
    }
    prevUserCoordRef.current = coordKey;
  }, [userLat, userLon, showRings]);

  useEffect(() => {
    const acLayer = aircraftLayerRef.current;
    const trLayer = trailLayerRef.current;
    if (!acLayer || !trLayer) return;

    acLayer.clearLayers();
    trLayer.clearLayers();

    if (mapTimeline) return;

    const liveHex = new Set<string>();
    snapshot.aircraft.forEach((ac) => {
      liveHex.add(ac.hex.toUpperCase());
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
          icon: makePlaneIcon(ac.track_deg, ac.alt_ft, isSelected, ac.seen_s > 45),
        });
        const label = ac.callsign || ac.hex;
        const altStr = ac.alt_ft !== null ? `${ac.alt_ft.toLocaleString()} ft` : 'Alt —';
        const updStr = formatLastUpdatedFromAge(ac.seen_s, snapshot.now);
        marker.bindTooltip(`${label} · ${altStr} · ${updStr}`, {
          direction: 'top',
          offset: [0, -10],
          className: 'hk-marker-tooltip',
        });
        marker.on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          setSelectedHex(ac.hex);
        });
        marker.addTo(acLayer);
      }
    });

    if (showLastKnown) {
      lastKnownTracks.forEach((tr) => {
        if (liveHex.has(tr.target_id.toUpperCase())) return;
        if (tr.last_lat === null || tr.last_lon === null) return;
        const marker = L.marker([tr.last_lat, tr.last_lon], {
          icon: makePlaneIcon(tr.last_heading, tr.last_alt_ft, false, true),
        });
        const altStr = tr.last_alt_ft !== null ? `${Math.round(tr.last_alt_ft).toLocaleString()} ft` : 'Last known';
        marker.bindTooltip(
          `${tr.name} · ${altStr} · Last updated ${formatLastUpdatedFromEpoch(tr.last_seen)}`,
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
        marker.addTo(acLayer);
      });
    }
  }, [snapshot.aircraft, snapshot.now, selectedHex, showTrails, mapTimeline, showLastKnown, lastKnownTracks]);

  useEffect(() => {
    let alive = true;
    const pullLastKnown = () => {
      api
        .getRecordedTracks('adsb', false, 6, 80)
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
      .getTrackerAlerts('adsb', 50)
      .then((res) => {
        setUnreadAlerts((res.alerts || []).filter((a) => !a.acknowledged).length);
      })
      .catch(() => {});
  }, [trackerAlertTick, drawerTab]);

  // Render recorded route polyline + animated aircraft marker (single-target or whole-map)
  useEffect(() => {
    const pbLayer = playbackLayerRef.current;
    if (!pbLayer) return;
    pbLayer.clearLayers();

    if (mapTimeline && mapTimeline.targets.length > 0) {
      let visible = 0;
      mapTimeline.targets.forEach((t) => {
        const st = interpolateTimelineTarget(t, timelineTs, 180, 600);
        if (!st) return;
        visible += 1;

        if (st.trailCoords.length >= 2) {
          L.polyline(st.trailCoords, {
            color: t.watched ? '#4cc38a' : '#d99b26',
            weight: t.watched ? 2.2 : 1.4,
            opacity: st.isStale ? 0.35 : 0.72,
          }).addTo(pbLayer);
        }

        L.marker([st.lat, st.lon], {
          icon: makePlaneIcon(st.headingDeg, st.altFt, t.watched, st.isStale),
        })
          .bindTooltip(
            `${t.name} · ${st.altFt !== null ? `${Math.round(st.altFt).toLocaleString()} ft` : '— ft'} · ${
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

    const startPt = coords[0];
    L.circleMarker(startPt, {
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
    L.marker([cur.lat, cur.lon], {
      icon: makePlaneIcon(cur.heading_deg, cur.alt_ft, true),
    })
      .bindTooltip(
        `${playbackTrack.name} · ${cur.alt_ft !== null ? `${Math.round(cur.alt_ft).toLocaleString()} ft` : '—'} · ${new Date(cur.ts * 1000).toLocaleTimeString()}`,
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
      const detail = await api.getTrackPoints('adsb', targetId, sinceHours);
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
        mapRef.current.setView([detail.points[0].lat, detail.points[0].lon], Math.max(mapRef.current.getZoom(), 11));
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
      const tl = await api.getMapTimeline('adsb', sinceHours, watchedOnly, 80);
      if (!tl.targets.length || tl.end_ts <= 0) {
        setPlaybackMsg('No saved aircraft routes in this time window yet.');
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
          mapRef.current.fitBounds(L.latLngBounds(pts), { padding: [48, 48], maxZoom: 11 });
        } else if (pts.length === 1) {
          mapRef.current.setView(pts[0], 11);
        }
      }
    } catch {
      setPlaybackMsg('Failed to load whole-map aircraft history.');
      window.setTimeout(() => setPlaybackMsg(null), 4000);
    }
  };

  const handleWatchAircraft = (ac: AircraftRecord) => {
    setWatchPrefill({
      target_id: ac.hex,
      label: ac.callsign || ac.hex,
      nonce: Date.now(),
    });
    setDrawerTab('watch');
  };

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
            <Plane className="w-3.5 h-3.5" />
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
          title="Collapse aircraft drawer"
          aria-label="Collapse aircraft drawer"
        >
          <X className="w-4 h-4 stroke-[1.5]" />
        </button>
      </div>

      {drawerTab !== 'live' ? (
        <>
          <TrackerDrawerSection
            kind="adsb"
            tab={drawerTab}
            prefill={watchPrefill}
            alertRefreshTick={trackerAlertTick}
            activePlaybackId={playbackTrack?.target_id ?? null}
            wholeMapActive={mapTimeline !== null}
            onPlayTrack={(tid, hrs) => void handlePlayTrack(tid, hrs)}
            onPlayWholeMap={(hrs, wOnly) => void handlePlayWholeMap(hrs, wOnly)}
            onSelectTarget={(tid) => {
              const found = snapshot.aircraft.find(
                (a) => a.hex.toUpperCase() === tid.toUpperCase() || a.callsign?.toUpperCase() === tid.toUpperCase()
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
                <div className="text-[11px] text-[#85858b]">Last updated location</div>
                <div className="text-[12px] font-mono-num text-[#ededed] truncate">
                  {selectedAircraft.lat.toFixed(5)}, {selectedAircraft.lon.toFixed(5)}
                </div>
                <div className="text-[11px] font-mono-num text-[#38a3b8] truncate mt-0.5">
                  Updated {formatLastUpdatedFromAge(selectedAircraft.seen_s, snapshot.now)}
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

          <div className="grid grid-cols-2 gap-2 pt-1">
            <button
              type="button"
              onClick={() => handleWatchAircraft(selectedAircraft)}
              className="h-7 px-2.5 rounded-[7px] bg-[#232325] hover:bg-[#2c2c30] border border-[#ededed]/[0.1] text-[12px] text-[#ededed] flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Bell className="w-3.5 h-3.5 text-[#38a3b8]" />
              <span>Watch alerts</span>
            </button>
            <button
              type="button"
              onClick={() => void handlePlayTrack(selectedAircraft.hex, 24)}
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
          placeholder="Filter callsign or ICAO"
          className="flex-1 min-w-0 h-8 px-3 rounded-xl bg-[var(--hk-surface)] border border-[var(--hk-border)] text-[13px] text-[var(--hk-text)] placeholder-[var(--hk-text-muted)] focus:outline-none focus:border-[var(--hk-accent)]"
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
                    {` · ${formatAgeShort(ac.seen_s)}`}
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

        {/* Quiet floating glass telemetry pill */}
        <div className="absolute top-3 left-3 md:left-14 z-[500] flex items-center gap-2 md:gap-3 px-3 py-1.5 rounded-full hk-glass-pill max-w-[calc(100%-24px)] md:max-w-[calc(100%-70px)]">
          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`w-2 h-2 rounded-full ${isRunning ? 'bg-[#4cc38a]' : 'bg-[#85858b]'}`}
            />
            <span className="text-[12px] font-medium text-[var(--hk-text)]">
              {isRunning ? '1090 ADS-B' : 'Standby'}
            </span>
          </div>
          <span className="text-[12px] font-mono-num text-[var(--hk-text-secondary)] border-l border-[var(--hk-border)] pl-2.5 truncate">
            {snapshot.aircraft_count} ({snapshot.with_pos_count} plotted)
          </span>
          <span className="hidden sm:inline text-[12px] font-mono-num text-[var(--hk-text-muted)] border-l border-[var(--hk-border)] pl-2.5 shrink-0">
            {snapshot.msg_rate.toFixed(1)} msg/s
          </span>
        </div>

        {/* Bottom-left floating map actions: Center, Map style popup, Locate me */}
        <div className="absolute bottom-3 left-3 z-[500] flex items-center gap-1.5 md:gap-2">
          <button
            type="button"
            onClick={() => mapRef.current?.setView([userLat, userLon], 10)}
            className="h-8 px-2.5 sm:px-3 rounded-full hk-glass-pill flex items-center gap-1.5 text-[12px] text-[var(--hk-text)] cursor-pointer hover:opacity-95"
            aria-label="Center map"
          >
            <Crosshair className="w-3.5 h-3.5 text-[var(--hk-text-secondary)] stroke-[1.6]" />
            <span className="hidden sm:inline">Center</span>
          </button>

          <MapStylePicker
            styleId={mapStyleId}
            onChangeStyle={setMapStyleId}
            showRings={showRings}
            onToggleRings={() => setShowRings((r) => !r)}
            showTrails={showTrails}
            onToggleTrails={() => setShowTrails((t) => !t)}
          />

          <button
            type="button"
            onClick={() => setShowLastKnown((v) => !v)}
            className={`h-8 px-2.5 rounded-full hk-glass-pill text-[12px] cursor-pointer hidden sm:flex items-center gap-1.5 ${
              showLastKnown ? 'text-[#38a3b8]' : 'text-[var(--hk-text-secondary)]'
            }`}
            title="Show last-known locations of recently seen aircraft"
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
                    <div className="text-[11px] text-[var(--hk-text-muted)]">Instant, keeps ADS-B running</div>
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
                    <div className="font-medium">Pause ADS-B & scan V4L L1</div>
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
            <span>Aircraft ({snapshot.aircraft_count})</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => setMobileDrawerOpen(true)}
          className="md:hidden absolute bottom-3 right-3 z-[500] h-8 px-3 rounded-full hk-glass-pill flex items-center gap-1.5 text-[12px] font-medium text-[var(--hk-text)] cursor-pointer"
        >
          <List className="w-3.5 h-3.5 text-[var(--hk-accent)] stroke-[1.6]" />
          <span>{snapshot.aircraft_count}</span>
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
                <Plane className="w-4 h-4 text-[var(--hk-accent)] stroke-[1.5]" />
                <span>Start 1090 MHz ADS-B radar</span>
              </div>
              <p className="text-[13px] leading-[19px] text-[var(--hk-text-secondary)]">
                Collapse both telescopic dipole legs to 6.5–6.9 cm vertically, then start
                readsb at 2.4 MS/s to plot aircraft approaching Chek Lap Kok (VHHH).
              </p>
              <button
                type="button"
                onClick={onStartAdsb}
                className="h-9 px-4 rounded-xl text-[13px] font-semibold bg-[var(--hk-accent)] text-[var(--hk-accent-fg)] cursor-pointer"
              >
                Start ADS-B receiver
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
