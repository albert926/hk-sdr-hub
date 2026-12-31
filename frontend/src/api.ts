import {
  AircraftEnrichment,
  AlertEvent,
  FlipperChatSnapshot,
  FmNetwork,
  GpsSnapshot,
  HardwareStatus,
  MapTimelineDetail,
  PresetsPayload,
  RecordedTrackDetail,
  RecordedTrackSummary,
  SatellitePassesPayload,
  SatellitePhotoMeta,
  SatelliteSnapshot,
  ScannerSnapshot,
  SpaceWeatherSnapshot,
  TrackKind,
  VesselEnrichment,
  WatchRule,
} from './types';

let apiBaseUrl = '';

export function setApiBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!trimmed) {
    apiBaseUrl = '';
    return apiBaseUrl;
  }
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  apiBaseUrl = normalized;
  return apiBaseUrl;
}

export function getApiBaseUrl(): string {
  return apiBaseUrl;
}

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const isGet = !options?.method || options.method.toUpperCase() === 'GET';
  const targetUrl =
    isGet && url.startsWith('/api/')
      ? `${url}${url.includes('?') ? '&' : '?'}_t=${Date.now()}`
      : url;
  const res = await fetch(`${apiBaseUrl}${targetUrl}`, {
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.detail) detail = String(body.detail);
    } catch {
      // ignore parse failure
    }
    throw new Error(detail);
  }
  return res.json() as Promise<T>;
}

export const api = {
  getStatus: () => requestJson<HardwareStatus>('/api/status'),
  getPresets: () => requestJson<PresetsPayload>('/api/presets'),
  startAdsb: (gain_db?: number) =>
    requestJson<HardwareStatus>('/api/mode/adsb', {
      method: 'POST',
      body: JSON.stringify(gain_db !== undefined ? { gain_db } : {}),
    }),
  startAis: (gain_db?: number) =>
    requestJson<HardwareStatus>('/api/mode/ais', {
      method: 'POST',
      body: JSON.stringify(gain_db !== undefined ? { gain_db } : {}),
    }),
  startGps: (gain_db?: number) =>
    requestJson<{ status: HardwareStatus; gps: GpsSnapshot }>('/api/mode/gps', {
      method: 'POST',
      body: JSON.stringify(gain_db !== undefined ? { gain_db } : {}),
    }),
  startChat: (params: {
    frequency_hz?: number;
    gain_db?: number;
    long_range?: boolean;
    encryption_mode?: string;
    secret?: string;
  }) =>
    requestJson<{ status: HardwareStatus; chat: FlipperChatSnapshot }>('/api/mode/chat', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  updateChatConfig: (params: {
    long_range?: boolean;
    encryption_mode?: string;
    secret?: string;
  }) =>
    requestJson<{ chat: FlipperChatSnapshot }>('/api/chat/config', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  clearChat: () =>
    requestJson<{ chat: FlipperChatSnapshot }>('/api/chat/clear', {
      method: 'POST',
    }),
  getChatSnapshot: () => requestJson<FlipperChatSnapshot>('/api/chat/snapshot'),
  startSatellite: (params: {
    satellite_id?: string;
    frequency_hz?: number;
    protocol?: string;
    gain_db?: number;
    enhancement?: string;
    auto_doppler?: boolean;
  }) =>
    requestJson<{ status: HardwareStatus; satellite: SatelliteSnapshot }>('/api/mode/satellite', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  getSatelliteSnapshot: () => requestJson<SatelliteSnapshot>('/api/satellite/snapshot'),
  getSatellitePasses: (refresh = false) =>
    requestJson<SatellitePassesPayload>(`/api/satellite/passes${refresh ? '?refresh=true' : ''}`),
  setSatelliteEnhancement: (enhancement: string) =>
    requestJson<{ satellite: SatelliteSnapshot }>('/api/satellite/enhancement', {
      method: 'POST',
      body: JSON.stringify({ enhancement }),
    }),
  saveSatelliteCapture: () =>
    requestJson<{ photo: SatellitePhotoMeta; satellite: SatelliteSnapshot }>('/api/satellite/save', {
      method: 'POST',
    }),
  runSatelliteDemo: (protocol: 'apt' | 'sstv' = 'apt', enhancement?: string) =>
    requestJson<{ photo: SatellitePhotoMeta; satellite: SatelliteSnapshot }>('/api/satellite/demo', {
      method: 'POST',
      body: JSON.stringify({ protocol, enhancement }),
    }),
  decodeSatelliteWav: (params: {
    wav_b64: string;
    protocol: 'apt' | 'sstv';
    satellite_name?: string;
    enhancement?: string;
  }) =>
    requestJson<{ photo: SatellitePhotoMeta; satellite: SatelliteSnapshot }>(
      '/api/satellite/decode-wav',
      {
        method: 'POST',
        body: JSON.stringify(params),
      }
    ),
  deleteSatellitePhoto: (photoId: string) =>
    requestJson<{ deleted: boolean; satellite: SatelliteSnapshot }>(
      `/api/satellite/photos/${encodeURIComponent(photoId)}`,
      { method: 'DELETE' }
    ),
  startScanner: (params: {
    band_id?: string;
    start_hz?: number;
    end_hz?: number;
    threshold_db?: number;
    gain_db?: number;
  }) =>
    requestJson<{ status: HardwareStatus; scanner: ScannerSnapshot }>('/api/mode/scanner', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  getScannerSnapshot: () => requestJson<ScannerSnapshot>('/api/scanner/snapshot'),
  clearScannerHits: () =>
    requestJson<{ scanner: ScannerSnapshot }>('/api/scanner/clear', { method: 'POST' }),
  getSpaceWeather: (refresh = false) =>
    requestJson<SpaceWeatherSnapshot>(`/api/space-weather${refresh ? '?refresh=true' : ''}`),
  locateViaGps: () =>
    requestJson<{ gps: GpsSnapshot; resumed_mode: string; status: HardwareStatus }>('/api/gps/locate', {
      method: 'POST',
    }),
  setLocation: (lat: number, lon: number, source = 'browser') =>
    requestJson<{ status: HardwareStatus; fm_networks: FmNetwork[] }>('/api/location', {
      method: 'POST',
      body: JSON.stringify({ lat, lon, source }),
    }),
  getIpLocation: () =>
    requestJson<{ lat: number; lon: number; source: string; accuracy_m?: number; label?: string }>(
      '/api/location/ip'
    ),
  scanFmBand: () =>
    requestJson<{ scanned_count: number; fm_networks: FmNetwork[] }>('/api/radio/scan-fm', {
      method: 'POST',
    }),
  tuneRadio: (params: {
    frequency_hz: number;
    mode: string;
    bandwidth_hz: number;
    gain_db?: number;
    squelch_db?: number;
    preset_id?: string | null;
    preset_name?: string | null;
  }) =>
    requestJson<HardwareStatus>('/api/mode/radio', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  updateSettings: (params: {
    gain_db?: number;
    squelch_db?: number;
    bias_t?: boolean;
    confirm_bias_t?: boolean;
    eco_mode?: boolean;
  }) =>
    requestJson<HardwareStatus>('/api/hardware/settings', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  releaseDongle: () =>
    requestJson<HardwareStatus>('/api/hardware/release', {
      method: 'POST',
    }),
  resumeDongle: () =>
    requestJson<HardwareStatus>('/api/hardware/resume', {
      method: 'POST',
    }),
  enrichAircraft: (hex: string, callsign?: string | null) => {
    const qs = callsign ? `?callsign=${encodeURIComponent(callsign)}` : '';
    return requestJson<AircraftEnrichment>(`/api/enrich/aircraft/${encodeURIComponent(hex)}${qs}`);
  },
  enrichVessel: (mmsi: string, shipname?: string | null, imo?: number | null) => {
    const params = new URLSearchParams();
    if (shipname) params.set('shipname', shipname);
    if (imo && imo > 0) params.set('imo', String(imo));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return requestJson<VesselEnrichment>(`/api/enrich/vessel/${encodeURIComponent(mmsi)}${qs}`);
  },
  getWatchRules: (kind?: TrackKind) =>
    requestJson<{ rules: WatchRule[] }>(
      `/api/tracker/rules${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`
    ),
  saveWatchRule: (rule: Partial<WatchRule> & { kind: TrackKind }) =>
    requestJson<{ rule: WatchRule }>('/api/tracker/rules', {
      method: 'POST',
      body: JSON.stringify(rule),
    }),
  deleteWatchRule: (ruleId: string) =>
    requestJson<{ deleted: boolean }>(`/api/tracker/rules/${encodeURIComponent(ruleId)}`, {
      method: 'DELETE',
    }),
  getTrackerAlerts: (kind?: TrackKind, limit = 100) =>
    requestJson<{ alerts: AlertEvent[] }>(
      `/api/tracker/alerts?limit=${limit}${kind ? `&kind=${encodeURIComponent(kind)}` : ''}`
    ),
  ackTrackerAlerts: (kind?: TrackKind) =>
    requestJson<{ ok: boolean }>(
      `/api/tracker/alerts/ack${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`,
      { method: 'POST' }
    ),
  clearTrackerAlerts: (kind?: TrackKind) =>
    requestJson<{ ok: boolean }>(
      `/api/tracker/alerts${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`,
      { method: 'DELETE' }
    ),
  getRecordedTracks: (kind: TrackKind, watchedOnly = false, sinceHours = 24, limit = 100) =>
    requestJson<{ tracks: RecordedTrackSummary[] }>(
      `/api/tracker/tracks?kind=${encodeURIComponent(kind)}&watched_only=${watchedOnly}&since_hours=${sinceHours}&limit=${limit}`
    ),
  getTrackPoints: (kind: TrackKind, targetId: string, sinceHours = 24) =>
    requestJson<RecordedTrackDetail>(
      `/api/tracker/tracks/${encodeURIComponent(kind)}/${encodeURIComponent(targetId)}?since_hours=${sinceHours}`
    ),
  getMapTimeline: (kind: TrackKind, sinceHours = 6, watchedOnly = false, maxTargets = 80) =>
    requestJson<MapTimelineDetail>(
      `/api/tracker/timeline/${encodeURIComponent(kind)}?since_hours=${sinceHours}&watched_only=${watchedOnly}&max_targets=${maxTargets}`
    ),
  deleteTrack: (kind: TrackKind, targetId: string) =>
    requestJson<{ deleted: boolean }>(
      `/api/tracker/tracks/${encodeURIComponent(kind)}/${encodeURIComponent(targetId)}`,
      { method: 'DELETE' }
    ),
};

export function wsUrl(path: string): string {
  if (apiBaseUrl) {
    try {
      const target = new URL(apiBaseUrl);
      const proto = target.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${target.host}${path}`;
    } catch {
      // fall back to window.location
    }
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}
