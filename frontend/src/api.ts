import {
  AircraftEnrichment,
  FmNetwork,
  GpsSnapshot,
  HardwareStatus,
  PresetsPayload,
  VesselEnrichment,
} from './types';

let hostToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setHostToken(token: string | null): void {
  hostToken = token;
}

export function getHostToken(): string | null {
  return hostToken;
}

export function clearHostToken(): void {
  hostToken = null;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (hostToken) {
    headers.Authorization = `Bearer ${hostToken}`;
  }

  const res = await fetch(url, {
    ...options,
    headers,
  });

  if (res.status === 401 && url !== '/api/auth/host') {
    clearHostToken();
    unauthorizedHandler?.();
  }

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
  getAuthStatus: () =>
    requestJson<{ password_required: boolean; authenticated: boolean; active_host_sessions: number }>(
      '/api/auth/status'
    ),
  loginHost: (password: string, kick_others = true) =>
    requestJson<{ token: string; expires_in_sec: number; active_host_sessions: number }>(
      '/api/auth/host',
      {
        method: 'POST',
        body: JSON.stringify({ password, kick_others }),
      }
    ),
  kickOtherHosts: () =>
    requestJson<{ kicked: number; active_host_sessions: number }>('/api/auth/kick', {
      method: 'POST',
    }),
  logoutHost: () =>
    requestJson<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
    }),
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
  locateViaGps: () =>
    requestJson<{ gps: GpsSnapshot; resumed_mode: string; status: HardwareStatus }>('/api/gps/locate', {
      method: 'POST',
    }),
  setLocation: (lat: number, lon: number, source = 'browser') =>
    requestJson<{ status: HardwareStatus; fm_networks: FmNetwork[] }>('/api/location', {
      method: 'POST',
      body: JSON.stringify({ lat, lon, source }),
    }),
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
};

export function wsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}
