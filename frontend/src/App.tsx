import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell,
  MessageSquare,
  MoreHorizontal,
  Orbit,
  Plane,
  Radar,
  Radio,
  Satellite,
  Ship,
  Sun,
  X,
} from 'lucide-react';
import { api, setApiBaseUrl, wsUrl } from './api';
import { PcmStreamPlayer } from './audioPlayer';
import { AdsbView } from './components/AdsbView';
import { AisView } from './components/AisView';
import { AntennaCoach } from './components/AntennaCoach';
import { BandScannerView } from './components/BandScannerView';
import { FlipperChatView } from './components/FlipperChatView';
import { GpsView } from './components/GpsView';
import { HostConsoleView } from './components/HostConsoleView';
import { RadioView } from './components/RadioView';
import { RoleStarterModal, UserRole } from './components/RoleStarterModal';
import { SatelliteView } from './components/SatelliteView';
import { SpaceWeatherView } from './components/SpaceWeatherView';
import { TopBar } from './components/TopBar';
import { ThemeId, applyTheme, getSavedTheme } from './theme';
import { BrowserHostEngine, BrowserHostUiState } from './webusb/browserHostEngine';
import { rankFmNetworksLocal } from './webusb/dsp';
import { isWebUsbSupported } from './webusb/webusbTypes';
import {
  AdsbSnapshot,
  AisSnapshot,
  AlertEvent,
  AntennaCoachProfile,
  AppMode,
  AptEnhancement,
  AudioMeta,
  FlipperChatSnapshot,
  FlipperEncryptionMode,
  FmNetwork,
  GpsSnapshot,
  HardwareStatus,
  PresetChannel,
  SatelliteSnapshot,
  ScannerSnapshot,
  ViewMode,
  WaterfallFrame,
} from './types';

const EMPTY_ADSB: AdsbSnapshot = {
  running: false,
  now: 0,
  messages: 0,
  msg_rate: 0,
  aircraft_count: 0,
  with_pos_count: 0,
  aircraft: [],
};

const EMPTY_AIS: AisSnapshot = {
  running: false,
  now: 0,
  messages: 0,
  vessel_count: 0,
  with_pos_count: 0,
  channels: ['161.975 MHz (87B/A)', '162.025 MHz (88B/B)'],
  vessels: [],
};

const EMPTY_GPS: GpsSnapshot = {
  running: false,
  scanning: false,
  timestamp: 0,
  center_hz: 1575420000,
  detected_count: 0,
  bias_t_enabled: false,
  fix_status: 'Standby',
  note: 'Attach an active 1575.42 MHz GPS patch antenna (with Bias-T enabled) facing open sky, or use Device GPS on the map.',
  l1_spectrum: [],
  satellites: [],
};

const EMPTY_AUDIO_META: AudioMeta = {
  type: 'audio_meta',
  rms_db: -90,
  spectrum: new Array(24).fill(0),
  sample_rate: 48000,
};

const EMPTY_CHAT: FlipperChatSnapshot = {
  running: false,
  receive_only: true,
  frequency_hz: 433_920_000,
  long_range: true,
  encryption_mode: 'none',
  key_configured: false,
  key_fingerprint: null,
  stats: {
    packets_rx: 0,
    crc_ok: 0,
    fec_recovered: 0,
    decrypted_count: 0,
    locked_count: 0,
    plaintext_count: 0,
    replay_count: 0,
    last_rssi_db: null,
    last_snr_db: null,
    last_cfo_hz: null,
    noise_floor_db: -75.0,
    peak_db: -75.0,
  },
  messages: [],
  packets: [],
};

const EMPTY_SATELLITE: SatelliteSnapshot = {
  running: false,
  satellite_id: 'meteor-m2-4',
  satellite_name: 'METEOR-M2 4',
  protocol: 'lrpt',
  frequency_hz: 137_900_000,
  bandwidth_hz: 120_000,
  enhancement: 'msa',
  auto_doppler: true,
  doppler_hz: 0,
  signal_db: -80,
  snr_db: 0,
  sync_score: 0,
  sync_locked: false,
  lines_decoded: 0,
  status_note: 'Select a satellite or run a Demo Pass / WAV decode.',
  satdump_available: false,
  started_at: 0,
  live_preview_b64: null,
  live_preview_w: 0,
  live_preview_h: 0,
  photos: [],
};

const EMPTY_SCANNER: ScannerSnapshot = {
  running: false,
  band_id: 'hk-airband',
  band_name: 'HK Airband / VHHH ATC',
  start_hz: 118_000_000,
  end_hz: 136_975_000,
  demod_mode: 'AM',
  bandwidth_hz: 10_000,
  threshold_db: 10,
  sweep_count: 0,
  progress: 0,
  noise_floor_db: -75,
  spectrum: [],
  hits: [],
  bands: [],
};

export const App: React.FC = () => {
  const [theme, setTheme] = useState<ThemeId>(() => getSavedTheme());
  const [userRole, setUserRole] = useState<UserRole | null>(null);
  const [hostBaseUrl, setHostBaseUrl] = useState<string>('');
  const [viewMode, setViewMode] = useState<ViewMode>('adsb');
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);
  const [status, setStatus] = useState<HardwareStatus | null>(null);
  const [channels, setChannels] = useState<PresetChannel[]>([]);
  const [fmNetworks, setFmNetworks] = useState<FmNetwork[]>([]);
  const [antennaProfiles, setAntennaProfiles] = useState<Record<string, AntennaCoachProfile>>({});
  const [busyMode, setBusyMode] = useState<AppMode | null>(null);
  const [gainDraft, setGainDraft] = useState<number>(36.0);

  const [adsbSnap, setAdsbSnap] = useState<AdsbSnapshot>(EMPTY_ADSB);
  const [aisSnap, setAisSnap] = useState<AisSnapshot>(EMPTY_AIS);
  const [gpsSnap, setGpsSnap] = useState<GpsSnapshot>(EMPTY_GPS);
  const [chatSnap, setChatSnap] = useState<FlipperChatSnapshot>(EMPTY_CHAT);
  const [satSnap, setSatSnap] = useState<SatelliteSnapshot>(EMPTY_SATELLITE);
  const [scannerSnap, setScannerSnap] = useState<ScannerSnapshot>(EMPTY_SCANNER);
  const [waterfallFrame, setWaterfallFrame] = useState<WaterfallFrame | null>(null);

  const [scanningFm, setScanningFm] = useState(false);
  const [gpsBusy, setGpsBusy] = useState(false);
  const [gpsNotice, setGpsNotice] = useState<string | null>(null);
  const [trackerAlertTick, setTrackerAlertTick] = useState(0);
  const [activeAlertToast, setActiveAlertToast] = useState<AlertEvent | null>(null);
  const [locationAccuracyM, setLocationAccuracyM] = useState<number | null>(() => {
    try {
      const raw = localStorage.getItem('hk_sdr_user_location');
      if (raw) {
        const parsed = JSON.parse(raw) as { accuracy_m?: number };
        if (typeof parsed.accuracy_m === 'number' && Number.isFinite(parsed.accuracy_m)) {
          return parsed.accuracy_m;
        }
      }
    } catch {
      // ignore
    }
    return null;
  });

  const [audioMeta, setAudioMeta] = useState<AudioMeta>(EMPTY_AUDIO_META);
  const [audioConnected, setAudioConnected] = useState(false);
  const [needsAudioGesture, setNeedsAudioGesture] = useState(false);
  const [volume, setVolume] = useState(0.85);
  const [muted, setMuted] = useState(false);
  const [browserHostState, setBrowserHostState] = useState<BrowserHostUiState>({
    status: 'idle',
    deviceName: null,
    relayUrl: null,
    error: null,
  });

  const playerRef = useRef<PcmStreamPlayer | null>(null);
  const browserHostRef = useRef<BrowserHostEngine | null>(null);
  const measuredFmDbRef = useRef<Record<number, number>>({});
  const lastWfRenderMsRef = useRef<number>(0);

  const pushWaterfallFrame = useCallback((frame: WaterfallFrame) => {
    const now = performance.now();
    if (now - lastWfRenderMsRef.current < 140) return;
    lastWfRenderMsRef.current = now;
    setWaterfallFrame(frame);
  }, []);
  const webUsbSupported = isWebUsbSupported();
  const isLocalBrowserHost = browserHostState.status === 'hosting';
  const isHostAndClient = isLocalBrowserHost && userRole === 'both';

  if (!browserHostRef.current) {
    browserHostRef.current = new BrowserHostEngine((nextState) => {
      setBrowserHostState(nextState);
    });
  }

  useEffect(() => {
    browserHostRef.current?.setLocalCallbacks({
      onStatus: (s) => {
        setStatus(s);
        setGainDraft(s.gain_db);
      },
      onAdsb: (snap) => setAdsbSnap(snap),
      onAis: (snap) => setAisSnap(snap),
      onWaterfall: (frame) => pushWaterfallFrame(frame),
      onGps: (snap) => setGpsSnap(snap),
      onChat: (snap) => setChatSnap(snap),
      onAudio: (pcmBuffer, sampleRate, meta) => {
        playerRef.current?.feedLocalPcm(pcmBuffer, sampleRate, meta);
      },
    });
    return () => {
      void browserHostRef.current?.stopHosting();
    };
  }, []);

  useEffect(() => {
    browserHostRef.current?.setAntennaProfiles(antennaProfiles);
  }, [antennaProfiles]);

  useEffect(() => {
    browserHostRef.current?.setLocalClientActive(userRole !== 'host');
  }, [userRole]);

  useEffect(() => {
    const player = new PcmStreamPlayer(
      (meta) => setAudioMeta(meta),
      (connected, needsGesture) => {
        setAudioConnected(connected);
        setNeedsAudioGesture(needsGesture);
      }
    );
    playerRef.current = player;
    return () => {
      player.disconnect();
    };
  }, []);

  useEffect(() => {
    api
      .getStatus()
      .then((s) => {
        setStatus(s);
        setGainDraft(s.gain_db);
        if (
          s.mode === 'ais' ||
          s.mode === 'radio' ||
          s.mode === 'adsb' ||
          s.mode === 'gps' ||
          s.mode === 'chat' ||
          s.mode === 'satellite' ||
          s.mode === 'scanner'
        ) {
          setViewMode(s.mode);
        }
        // Restore saved user location if backend is still at the default Hong Kong center
        if (s.location_source === 'default_hk') {
          try {
            const savedRaw = localStorage.getItem('hk_sdr_user_location');
            if (savedRaw) {
              const saved = JSON.parse(savedRaw) as {
                lat?: number;
                lon?: number;
                source?: string;
                accuracy_m?: number | null;
              };
              if (
                typeof saved.lat === 'number' &&
                typeof saved.lon === 'number' &&
                Number.isFinite(saved.lat) &&
                Number.isFinite(saved.lon)
              ) {
                const src = saved.source || 'saved_local';
                setStatus((prev) =>
                  prev
                    ? { ...prev, user_lat: saved.lat!, user_lon: saved.lon!, location_source: src }
                    : prev
                );
                if (typeof saved.accuracy_m === 'number') {
                  setLocationAccuracyM(saved.accuracy_m);
                }
                void api
                  .setLocation(saved.lat, saved.lon, src)
                  .then((res) => {
                    setStatus(res.status);
                    setFmNetworks(res.fm_networks);
                  })
                  .catch(() => {});
              }
            }
          } catch {
            // ignore corrupted storage
          }
        }
      })
      .catch(() => {});

    api
      .getPresets()
      .then((p) => {
        setChannels(p.channels || []);
        setFmNetworks(p.fm_networks || []);
        setAntennaProfiles(p.antenna_profiles || {});
      })
      .catch(() => {});
  }, [hostBaseUrl]);

  useEffect(() => {
    if (isLocalBrowserHost) {
      return;
    }
    let alive = true;
    const sockets: WebSocket[] = [];

    const connectWs = (path: string, onJson: (data: unknown) => void) => {
      const open = () => {
        if (!alive) return;
        const ws = new WebSocket(wsUrl(path));
        sockets.push(ws);
        ws.onmessage = (ev) => {
          try {
            onJson(JSON.parse(ev.data));
          } catch {
            // ignore
          }
        };
        ws.onclose = () => {
          if (alive) {
            window.setTimeout(open, 1500);
          }
        };
      };
      open();
    };

    connectWs('/ws/status', (data) => {
      const s = data as HardwareStatus;
      setStatus(s);
      setGainDraft(s.gain_db);
    });
    connectWs('/ws/adsb', (data) => setAdsbSnap(data as AdsbSnapshot));
    connectWs('/ws/ais', (data) => setAisSnap(data as AisSnapshot));
    connectWs('/ws/waterfall', (data) => pushWaterfallFrame(data as WaterfallFrame));
    connectWs('/ws/gps', (data) => setGpsSnap(data as GpsSnapshot));
    connectWs('/ws/chat', (data) => setChatSnap(data as FlipperChatSnapshot));
    connectWs('/ws/satellite', (data) => setSatSnap(data as SatelliteSnapshot));
    connectWs('/ws/scanner', (data) => setScannerSnap(data as ScannerSnapshot));
    connectWs('/ws/tracker', (data) => {
      const ev = data as AlertEvent;
      if (!ev || !ev.message) return;
      setTrackerAlertTick((n) => n + 1);
      setActiveAlertToast(ev);
      window.setTimeout(() => {
        setActiveAlertToast((prev) => (prev?.id === ev.id ? null : prev));
      }, 9000);
    });

    return () => {
      alive = false;
      sockets.forEach((ws) => ws.close());
    };
  }, [hostBaseUrl, isLocalBrowserHost]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    player.setLocalMode(isHostAndClient);
    if (status?.mode === 'radio') {
      player.connect();
    } else {
      player.disconnect();
      setAudioMeta(EMPTY_AUDIO_META);
      if (status?.mode !== 'chat' && status?.mode !== 'satellite') {
        setWaterfallFrame(null);
      }
    }
  }, [status?.mode, isHostAndClient]);

  const callControl = useCallback(
    async <T,>(
      path: string,
      body: Record<string, unknown>,
      fallback: () => Promise<T>
    ): Promise<T> => {
      if (isLocalBrowserHost && browserHostRef.current) {
        return browserHostRef.current.executeLocalCommand<T>(path, body);
      }
      return fallback();
    },
    [isLocalBrowserHost]
  );

  const isPaused = Boolean(status?.mode === 'idle' && status?.released_for_sdrpp);

  const handleSelectMode = useCallback(
    async (mode: ViewMode, forceResume = false) => {
      setViewMode(mode);
      if (isPaused && !forceResume) {
        return;
      }
      setBusyMode(mode);
      try {
        if (forceResume && isPaused) {
          await callControl('/api/hardware/resume', {}, () => api.resumeDongle()).catch(
            () => undefined
          );
        }
        if (mode === 'adsb') {
          const next = await callControl('/api/mode/adsb', {}, () => api.startAdsb());
          setStatus(next);
          setGainDraft(next.gain_db);
        } else if (mode === 'ais') {
          const next = await callControl('/api/mode/ais', {}, () => api.startAis());
          setStatus(next);
          setGainDraft(next.gain_db);
        } else if (mode === 'gps') {
          const res = await callControl<{ status: HardwareStatus; gps: GpsSnapshot }>(
            '/api/mode/gps',
            {},
            () => api.startGps()
          );
          setStatus(res.status);
          setGpsSnap(res.gps);
          setGainDraft(res.status.gain_db);
        } else if (mode === 'chat') {
          const freq = status?.chat_freq_hz ?? chatSnap.frequency_hz ?? 433_920_000;
          const payload = {
            frequency_hz: freq,
            long_range: chatSnap.long_range,
          };
          const res = await callControl<{ status: HardwareStatus; chat: FlipperChatSnapshot }>(
            '/api/mode/chat',
            payload,
            () => api.startChat(payload)
          );
          setStatus(res.status);
          setChatSnap(res.chat);
          setGainDraft(res.status.gain_db);
        } else if (mode === 'satellite') {
          // Switching to Satellites tab loads the current snapshot & pass list without forcing RF tune until user picks a satellite
          try {
            const snap = await api.getSatelliteSnapshot();
            setSatSnap(snap);
          } catch {
            // ignore
          }
          if (forceResume) {
            const payload = {
              satellite_id: satSnap.satellite_id || 'meteor-m2-4',
              frequency_hz: satSnap.frequency_hz || 137_900_000,
              protocol: satSnap.protocol || 'lrpt',
              enhancement: satSnap.enhancement || 'msa',
              auto_doppler: satSnap.auto_doppler ?? true,
            };
            const res = await callControl<{ status: HardwareStatus; satellite: SatelliteSnapshot }>(
              '/api/mode/satellite',
              payload,
              () => api.startSatellite(payload)
            );
            setStatus(res.status);
            setSatSnap(res.satellite);
            setGainDraft(res.status.gain_db);
          }
        } else if (mode === 'scanner') {
          try {
            const snap = await api.getScannerSnapshot();
            setScannerSnap(snap);
          } catch {
            // ignore
          }
        } else if (mode === 'spaceweather') {
          // Pure NOAA telemetry view — does not interrupt active SDR dongle
        } else {
          await playerRef.current?.ensureAudioReady();
          const freq = status?.active_freq_hz ?? 94800000;
          const rMode =
            status?.radio_mode && status.radio_mode !== 'RAW' ? status.radio_mode : 'WFM';
          const bw = status?.bandwidth_hz || 200000;
          const payload = {
            frequency_hz: freq,
            mode: rMode,
            bandwidth_hz: bw,
            preset_id: status?.active_preset_id ?? null,
            preset_name: status?.active_preset_name ?? 'RTHK Radio 2 (Mt Gough)',
          };
          const next = await callControl('/api/mode/radio', payload, () => api.tuneRadio(payload));
          setStatus(next);
          setGainDraft(next.gain_db);
        }
      } catch {
        if (isLocalBrowserHost && browserHostRef.current) {
          setStatus(browserHostRef.current.statusSnapshot());
        } else {
          api.getStatus().then(setStatus).catch(() => {});
        }
      } finally {
        setBusyMode(null);
      }
    },
    [
      callControl,
      isLocalBrowserHost,
      isPaused,
      status?.active_freq_hz,
      status?.radio_mode,
      status?.bandwidth_hz,
      status?.active_preset_id,
      status?.active_preset_name,
      status?.chat_freq_hz,
      chatSnap.frequency_hz,
      chatSnap.long_range,
    ]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key === '1') void handleSelectMode('adsb');
      else if (e.key === '2') void handleSelectMode('ais');
      else if (e.key === '3') void handleSelectMode('radio');
      else if (e.key === '4') void handleSelectMode('satellite');
      else if (e.key === '5') void handleSelectMode('scanner');
      else if (e.key === '6') void handleSelectMode('gps');
      else if (e.key === '7') void handleSelectMode('chat');
      else if (e.key === '8') void handleSelectMode('spaceweather');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSelectMode]);

  const handleGainCommit = async (gainDb: number) => {
    try {
      const next = await callControl('/api/hardware/settings', { gain_db: gainDb }, () =>
        api.updateSettings({ gain_db: gainDb })
      );
      setStatus(next);
    } catch {
      if (isLocalBrowserHost && browserHostRef.current) {
        setStatus(browserHostRef.current.statusSnapshot());
      } else {
        api.getStatus().then(setStatus).catch(() => {});
      }
    }
  };

  const handleSquelchCommit = async (squelchDb: number) => {
    try {
      const next = await callControl('/api/hardware/settings', { squelch_db: squelchDb }, () =>
        api.updateSettings({ squelch_db: squelchDb })
      );
      setStatus(next);
    } catch {
      if (isLocalBrowserHost && browserHostRef.current) {
        setStatus(browserHostRef.current.statusSnapshot());
      } else {
        api.getStatus().then(setStatus).catch(() => {});
      }
    }
  };

  const handleToggleBiasT = async (enable: boolean) => {
    const payload = { bias_t: enable, confirm_bias_t: enable };
    const next = await callControl('/api/hardware/settings', payload, () =>
      api.updateSettings(payload)
    );
    setStatus(next);
  };

  const handleToggleEcoMode = async (enable: boolean) => {
    const next = await callControl('/api/hardware/settings', { eco_mode: enable }, () =>
      api.updateSettings({ eco_mode: enable })
    );
    setStatus(next);
  };

  const handleReleaseDongle = async () => {
    setBusyMode('idle');
    try {
      const next = await callControl('/api/hardware/release', {}, () => api.releaseDongle());
      setStatus(next);
    } finally {
      setBusyMode(null);
    }
  };

  const handleStartBrowserHost = useCallback(
    async (targetRole?: UserRole) => {
      const fmFreqs: number[] = [];
      for (const net of fmNetworks) {
        for (const tx of net.transmitters) {
          fmFreqs.push(tx.frequency_hz);
        }
      }
      if (targetRole) {
        setUserRole(targetRole);
      }
      try {
        await browserHostRef.current?.connectAndStart(hostBaseUrl, fmFreqs);
      } catch {
        // Error is captured in browserHostState.error
      }
    },
    [fmNetworks, hostBaseUrl]
  );

  const handleStopBrowserHost = useCallback(async () => {
    await browserHostRef.current?.stopHosting();
  }, []);

  const handleTuneRadio = async (params: {
    frequency_hz: number;
    mode: string;
    bandwidth_hz: number;
    squelch_db?: number;
    preset_id?: string | null;
    preset_name?: string | null;
  }) => {
    setViewMode('radio');
    if (isPaused) {
      return;
    }
    await playerRef.current?.ensureAudioReady();
    try {
      const next = await callControl('/api/mode/radio', params, () => api.tuneRadio(params));
      setStatus(next);
      setGainDraft(next.gain_db);
    } catch {
      if (isLocalBrowserHost && browserHostRef.current) {
        setStatus(browserHostRef.current.statusSnapshot());
      } else {
        api.getStatus().then(setStatus).catch(() => {});
      }
    }
  };

  const handleStartChat = async (params: {
    frequency_hz: number;
    gain_db?: number;
    long_range?: boolean;
    encryption_mode?: FlipperEncryptionMode;
    secret?: string;
  }) => {
    setViewMode('chat');
    setBusyMode('chat');
    try {
      if (isPaused) {
        await callControl('/api/hardware/resume', {}, () => api.resumeDongle()).catch(
          () => undefined
        );
      }
      const res = await callControl<{ status: HardwareStatus; chat: FlipperChatSnapshot }>(
        '/api/mode/chat',
        params,
        () => api.startChat(params)
      );
      setStatus(res.status);
      setChatSnap(res.chat);
      setGainDraft(res.status.gain_db);
    } catch {
      if (isLocalBrowserHost && browserHostRef.current) {
        setStatus(browserHostRef.current.statusSnapshot());
      } else {
        api.getStatus().then(setStatus).catch(() => {});
      }
    } finally {
      setBusyMode(null);
    }
  };

  const handleUpdateChatConfig = async (params: {
    long_range?: boolean;
    encryption_mode?: FlipperEncryptionMode;
    secret?: string;
  }) => {
    const res = await callControl<{ chat: FlipperChatSnapshot }>(
      '/api/chat/config',
      params,
      () => api.updateChatConfig(params)
    );
    setChatSnap(res.chat);
  };

  const handleClearChat = async () => {
    const res = await callControl<{ chat: FlipperChatSnapshot }>(
      '/api/chat/clear',
      {},
      () => api.clearChat()
    );
    setChatSnap(res.chat);
  };

  const handleScanFmBand = async () => {
    setScanningFm(true);
    try {
      if (isLocalBrowserHost && browserHostRef.current) {
        const res = await browserHostRef.current.executeLocalCommand<{
          scanned_count: number;
          measured_db?: Record<number, number>;
        }>('/api/radio/scan-fm');
        if (res.measured_db) {
          measuredFmDbRef.current = res.measured_db;
        }
        const lat = status?.user_lat ?? 22.3193;
        const lon = status?.user_lon ?? 114.1694;
        setFmNetworks((prev) => rankFmNetworksLocal(prev, lat, lon, measuredFmDbRef.current));
      } else {
        const res = await api.scanFmBand();
        setFmNetworks(res.fm_networks || []);
      }
    } finally {
      setScanningFm(false);
    }
  };

  const showGpsNotice = useCallback((msg: string, durationMs = 4500) => {
    setGpsNotice(msg);
    window.setTimeout(() => {
      setGpsNotice((prev) => (prev === msg ? null : prev));
    }, durationMs);
  }, []);

  const applyLocation = useCallback(
    async (
      lat: number,
      lon: number,
      source: string,
      accuracyM: number | null = null,
      noticeText?: string
    ) => {
      const clampedLat = Math.max(-90, Math.min(90, Number(lat.toFixed(5))));
      const clampedLon = Math.max(-180, Math.min(180, Number(lon.toFixed(5))));
      setLocationAccuracyM(accuracyM);
      try {
        localStorage.setItem(
          'hk_sdr_user_location',
          JSON.stringify({ lat: clampedLat, lon: clampedLon, source, accuracy_m: accuracyM })
        );
      } catch {
        // ignore storage quota errors
      }
      // Optimistically update local status & FM ranking immediately so UI never stays stuck on default
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              user_lat: clampedLat,
              user_lon: clampedLon,
              location_source: source,
            }
          : prev
      );
      setFmNetworks((prev) =>
        rankFmNetworksLocal(prev, clampedLat, clampedLon, measuredFmDbRef.current)
      );

      try {
        if (isLocalBrowserHost && browserHostRef.current) {
          const res = await browserHostRef.current.executeLocalCommand<{ status: HardwareStatus }>(
            '/api/location',
            { lat: clampedLat, lon: clampedLon, source }
          );
          setStatus(res.status);
        } else {
          const res = await api.setLocation(clampedLat, clampedLon, source);
          setStatus(res.status);
          if (res.fm_networks) setFmNetworks(res.fm_networks);
        }
      } catch {
        // Keep optimistic local location even if backend/relay is temporarily unreachable
      }

      if (noticeText) {
        showGpsNotice(noticeText, 4500);
      }
    },
    [isLocalBrowserHost, showGpsNotice]
  );

  const handleLocateDevice = () => {
    const getPos = (options: PositionOptions) =>
      new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, options);
      });

    const fallbackToIp = async (reason?: string) => {
      try {
        const ipLoc = await api.getIpLocation();
        const label = ipLoc.label ? ` (${ipLoc.label})` : '';
        await applyLocation(
          ipLoc.lat,
          ipLoc.lon,
          'ip_geo',
          ipLoc.accuracy_m ?? 5000,
          `Approximate IP location${label} — click the map to pin your exact spot`
        );
      } catch {
        showGpsNotice(
          reason
            ? `Device GPS unavailable (${reason}) — click anywhere on the GPS map to set your location`
            : 'Device GPS unavailable — click anywhere on the GPS map to set your location',
          5500
        );
      }
    };

    setGpsNotice('Detecting device location...');
    void (async () => {
      if (!navigator.geolocation) {
        await fallbackToIp('browser geolocation unsupported');
        return;
      }

      try {
        // 1. Try high-accuracy fix first
        const pos = await getPos({ enableHighAccuracy: true, timeout: 6000, maximumAge: 30000 });
        const acc = Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : null;
        await applyLocation(
          pos.coords.latitude,
          pos.coords.longitude,
          'device_gps',
          acc,
          `Location synced via device GPS (${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)}${acc ? ` · ±${acc} m` : ''})`
        );
        return;
      } catch (err1) {
        const geoErr = err1 as GeolocationPositionError;
        // If user explicitly denied permission (code 1), skip coarse retry and try IP fallback
        if (geoErr?.code === 1) {
          await fallbackToIp(geoErr.message || 'permission denied');
          return;
        }
      }

      try {
        // 2. Retry with Wi-Fi / network location (avoids macOS CoreLocation high-accuracy timeouts)
        const pos = await getPos({ enableHighAccuracy: false, timeout: 10000, maximumAge: 120000 });
        const acc = Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : null;
        await applyLocation(
          pos.coords.latitude,
          pos.coords.longitude,
          'device_gps',
          acc,
          `Location synced via Wi-Fi/device (${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)}${acc ? ` · ±${acc} m` : ''})`
        );
      } catch (err2) {
        const geoErr = err2 as GeolocationPositionError;
        await fallbackToIp(geoErr?.message || 'position unavailable');
      }
    })();
  };

  const handleSetManualLocation = (lat: number, lon: number) => {
    void applyLocation(
      lat,
      lon,
      'manual_map',
      null,
      `Receiver pinned at ${lat.toFixed(4)}, ${lon.toFixed(4)}`
    );
  };

  const handleLocateV4lGps = async () => {
    setGpsBusy(true);
    setGpsNotice('Pausing map briefly to scan 1575.42 MHz GPS L1...');
    try {
      const res = await callControl<{ gps: GpsSnapshot; resumed_mode: string; status: HardwareStatus }>(
        '/api/gps/locate',
        {},
        () => api.locateViaGps()
      );
      setGpsSnap(res.gps);
      setStatus(res.status);
      setGpsNotice(`${res.gps.fix_status} — resumed ${res.resumed_mode.toUpperCase()}`);
      window.setTimeout(() => setGpsNotice(null), 6000);
    } catch (err) {
      setGpsNotice(err instanceof Error ? err.message : 'V4L GPS L1 scan failed');
      window.setTimeout(() => setGpsNotice(null), 5000);
    } finally {
      setGpsBusy(false);
    }
  };

  let effectiveCoach: AntennaCoachProfile | null = status?.antenna_coach ?? null;
  if (viewMode === 'adsb' && antennaProfiles.adsb) {
    effectiveCoach = status?.mode === 'adsb' ? status.antenna_coach : antennaProfiles.adsb;
  } else if (viewMode === 'ais' && antennaProfiles.marine) {
    effectiveCoach = status?.mode === 'ais' ? status.antenna_coach : antennaProfiles.marine;
  } else if (viewMode === 'gps' && antennaProfiles.gps) {
    effectiveCoach = status?.mode === 'gps' ? status.antenna_coach : antennaProfiles.gps;
  } else if (viewMode === 'chat' && antennaProfiles.subghz) {
    effectiveCoach = status?.mode === 'chat' ? status.antenna_coach : antennaProfiles.subghz;
  } else if (viewMode === 'satellite' && antennaProfiles.satellite) {
    effectiveCoach = status?.mode === 'satellite' ? status.antenna_coach : antennaProfiles.satellite;
  } else if (viewMode === 'radio' && status?.antenna_coach) {
    effectiveCoach = status.antenna_coach;
  }

  const coachNode = (
    <AntennaCoach
      coach={effectiveCoach}
      currentGain={gainDraft}
      onApplyRecommendedGain={(g) => {
        setGainDraft(g);
        void handleGainCommit(g);
      }}
    />
  );

  const mobilePrimaryTabs: {
    id: ViewMode;
    label: string;
    Icon: React.FC<{ className?: string }>;
  }[] = [
    { id: 'adsb', label: 'ADS-B', Icon: Plane },
    { id: 'ais', label: 'AIS', Icon: Ship },
    { id: 'radio', label: 'Radio', Icon: Radio },
    { id: 'satellite', label: 'Sats', Icon: Orbit },
  ];

  const mobileMoreTabs: {
    id: ViewMode;
    label: string;
    desc: string;
    Icon: React.FC<{ className?: string }>;
  }[] = [
    { id: 'scanner', label: 'Band Scanner', desc: 'Wideband RF peak hunter', Icon: Radar },
    { id: 'gps', label: 'GPS L1', desc: '1575.42 MHz PRN scan', Icon: Satellite },
    { id: 'chat', label: 'Flipper Chat', desc: 'Sub-GHz GFSK RX chat', Icon: MessageSquare },
    { id: 'spaceweather', label: 'Space Weather', desc: 'Solar flux & HF bands', Icon: Sun },
  ];

  const isMobileMoreActive = mobileMoreTabs.some((t) => t.id === viewMode);

  return (
    <div className="h-[100dvh] w-full flex flex-col overflow-hidden bg-[#0f0f10] text-[#ededed]">
      {userRole === null && (
        <RoleStarterModal
          status={status}
          theme={theme}
          onChangeTheme={setTheme}
          initialHostUrl={hostBaseUrl}
          webUsbSupported={webUsbSupported}
          browserHostState={browserHostState}
          onSelectRole={(role, customHostUrl) => {
            const normalized = setApiBaseUrl(customHostUrl || '');
            setHostBaseUrl(normalized);
            if (status?.relay_mode && (role === 'host' || role === 'both')) {
              if (webUsbSupported && browserHostState.status !== 'hosting') {
                void handleStartBrowserHost(role);
              } else {
                setUserRole(role);
              }
            } else {
              if (role === 'client' && browserHostState.status === 'hosting') {
                void handleStopBrowserHost();
              }
              setUserRole(role);
            }
            if (role !== 'host') {
              void playerRef.current?.ensureAudioReady();
            }
            if (
              role !== 'host' &&
              (status?.mode === 'adsb' ||
                status?.mode === 'ais' ||
                status?.mode === 'radio' ||
                status?.mode === 'gps' ||
                status?.mode === 'chat' ||
                status?.mode === 'satellite')
            ) {
              setViewMode(status.mode);
            }
          }}
        />
      )}

      <TopBar
        status={status}
        viewMode={viewMode}
        busyMode={busyMode}
        userRole={userRole}
        theme={theme}
        onChangeTheme={setTheme}
        onSwitchRole={() => setUserRole(null)}
        gainDraft={gainDraft}
        onGainDraftChange={setGainDraft}
        onGainCommit={handleGainCommit}
        onSelectMode={(mode) => {
          if (userRole === 'host') {
            setUserRole('both');
          }
          void handleSelectMode(mode);
        }}
        onReleaseDongle={handleReleaseDongle}
        onResume={() => void handleSelectMode(viewMode, true)}
        onToggleBiasT={handleToggleBiasT}
        onToggleEcoMode={handleToggleEcoMode}
        onRetry={() => void handleSelectMode(viewMode, true)}
        webUsbSupported={webUsbSupported}
        browserHostState={browserHostState}
        onStartBrowserHost={() => void handleStartBrowserHost()}
        onStopBrowserHost={() => void handleStopBrowserHost()}
      />

      <main className="flex-1 min-h-0 flex overflow-hidden">
        {userRole === 'host' ? (
          <div key="host-console" className="flex-1 min-w-0 flex min-h-0 hk-view-enter">
            <HostConsoleView
              status={status}
              hostBaseUrl={hostBaseUrl}
              onSwitchToBoth={() => setUserRole('both')}
              onReleaseDongle={handleReleaseDongle}
              onToggleEcoMode={handleToggleEcoMode}
              coachNode={coachNode}
              webUsbSupported={webUsbSupported}
              browserHostState={browserHostState}
              onStartBrowserHost={() => void handleStartBrowserHost()}
              onStopBrowserHost={() => void handleStopBrowserHost()}
            />
          </div>
        ) : (
          <div key={viewMode} className="flex-1 min-w-0 flex min-h-0 hk-view-enter">
            {viewMode === 'adsb' && (
              <AdsbView
                status={status}
                snapshot={adsbSnap}
                trackerAlertTick={trackerAlertTick}
                onStartAdsb={() => void handleSelectMode('adsb', true)}
                onLocateDevice={handleLocateDevice}
                onLocateV4lGps={() => void handleLocateV4lGps()}
                gpsBusy={gpsBusy}
                gpsNotice={gpsNotice}
                coachNode={coachNode}
              />
            )}
            {viewMode === 'ais' && (
              <AisView
                status={status}
                snapshot={aisSnap}
                trackerAlertTick={trackerAlertTick}
                onStartAis={() => void handleSelectMode('ais', true)}
                onLocateDevice={handleLocateDevice}
                onLocateV4lGps={() => void handleLocateV4lGps()}
                gpsBusy={gpsBusy}
                gpsNotice={gpsNotice}
                coachNode={coachNode}
              />
            )}
            {viewMode === 'radio' && (
              <RadioView
                status={status}
                channels={channels}
                fmNetworks={fmNetworks}
                scanningFm={scanningFm}
                onScanFmBand={() => void handleScanFmBand()}
                waterfallFrame={waterfallFrame}
                audioMeta={audioMeta}
                audioConnected={audioConnected}
                needsAudioGesture={needsAudioGesture}
                volume={volume}
                muted={muted}
                onVolumeChange={(v) => {
                  setVolume(v);
                  playerRef.current?.setVolume(v);
                }}
                onToggleMute={() => {
                  const next = !muted;
                  setMuted(next);
                  playerRef.current?.setMuted(next);
                }}
                onUnlockAudio={() => {
                  void playerRef.current?.ensureAudioReady();
                }}
                onTune={handleTuneRadio}
                onSquelchCommit={handleSquelchCommit}
                onJumpToMode={(m) => void handleSelectMode(m)}
                onReleaseDongle={handleReleaseDongle}
                coachNode={coachNode}
              />
            )}
            {viewMode === 'gps' && (
              <GpsView
                status={status}
                gps={gpsSnap}
                scanning={gpsBusy || gpsSnap.scanning}
                gpsNotice={gpsNotice}
                locationAccuracyM={locationAccuracyM}
                onStartGpsScan={() => void handleSelectMode('gps', true)}
                onUseBrowserLocation={handleLocateDevice}
                onSetManualLocation={handleSetManualLocation}
                coachNode={coachNode}
              />
            )}
            {viewMode === 'chat' && (
              <FlipperChatView
                status={status}
                chat={chatSnap}
                waterfallFrame={waterfallFrame}
                gainDraft={gainDraft}
                onStartChat={handleStartChat}
                onUpdateConfig={handleUpdateChatConfig}
                onClearChat={handleClearChat}
                onReleaseDongle={handleReleaseDongle}
                onApplyMaxGain={async (g) => {
                  setGainDraft(g);
                  await handleGainCommit(g);
                }}
                coachNode={coachNode}
              />
            )}
            {viewMode === 'satellite' && (
              <SatelliteView
                status={status}
                satellite={satSnap}
                waterfallFrame={waterfallFrame}
                onStartSatellite={async (params) => {
                  const res = await api.startSatellite(params);
                  setStatus(res.status);
                  setSatSnap(res.satellite);
                  setGainDraft(res.status.gain_db);
                }}
                onChangeEnhancement={async (enh: AptEnhancement) => {
                  const res = await api.setSatelliteEnhancement(enh);
                  setSatSnap(res.satellite);
                }}
                onSaveCapture={async () => {
                  const res = await api.saveSatelliteCapture();
                  setSatSnap(res.satellite);
                }}
                onRunDemo={async (proto, enh) => {
                  const res = await api.runSatelliteDemo(proto, enh);
                  setSatSnap(res.satellite);
                }}
                onDecodeWav={async (params) => {
                  const res = await api.decodeSatelliteWav(params);
                  setSatSnap(res.satellite);
                }}
                onDeletePhoto={async (photoId) => {
                  const res = await api.deleteSatellitePhoto(photoId);
                  setSatSnap(res.satellite);
                }}
                onListenVoiceSat={(sat) => {
                  const freqHz = Math.round(sat.frequency_hz + (sat.above_horizon ? sat.look.doppler_hz : 0));
                  void handleTuneRadio({
                    frequency_hz: freqHz,
                    mode: 'NFM',
                    bandwidth_hz: sat.bandwidth_hz || 16000,
                    preset_id: sat.id,
                    preset_name: sat.name,
                  });
                }}
                onReleaseDongle={handleReleaseDongle}
                coachNode={coachNode}
              />
            )}
            {viewMode === 'scanner' && (
              <BandScannerView
                status={status}
                scanner={scannerSnap}
                onStartScan={async (params) => {
                  const res = await api.startScanner(params);
                  setStatus(res.status);
                  setScannerSnap(res.scanner);
                  setGainDraft(res.status.gain_db);
                }}
                onClearHits={async () => {
                  const res = await api.clearScannerHits();
                  setScannerSnap(res.scanner);
                }}
                onStopScan={handleReleaseDongle}
                onTuneHitInRadio={(hit) => {
                  void handleTuneRadio({
                    frequency_hz: hit.frequency_hz,
                    mode: hit.demod_mode || 'NFM',
                    bandwidth_hz: hit.bandwidth_hz || 12500,
                    preset_id: null,
                    preset_name: `Scanner ${(hit.frequency_hz / 1_000_000).toFixed(4)} MHz`,
                  });
                }}
                coachNode={coachNode}
              />
            )}
            {viewMode === 'spaceweather' && <SpaceWeatherView />}
          </div>
        )}
      </main>

      {/* Live background tracker alert toast */}
      {activeAlertToast && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-[1100] max-w-md w-[calc(100%-24px)] px-3.5 py-2.5 rounded-2xl hk-glass-panel border border-[#38a3b8]/50 flex items-center justify-between gap-3 hk-modal-in">
          <div className="flex items-center gap-2.5 min-w-0">
            <Bell className="w-4 h-4 text-[#38a3b8] shrink-0" />
            <div className="min-w-0">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#38a3b8]">
                {activeAlertToast.kind.toUpperCase()} Alert
              </div>
              <div className="text-[12px] text-[#ededed] truncate">{activeAlertToast.message}</div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setViewMode(activeAlertToast.kind);
                setActiveAlertToast(null);
              }}
              className="h-7 px-2.5 rounded-lg bg-[#38a3b8] text-[#0f0f10] text-[11px] font-semibold cursor-pointer"
            >
              View
            </button>
            <button
              type="button"
              onClick={() => setActiveAlertToast(null)}
              className="w-7 h-7 rounded-lg bg-[#19191b] text-[#a1a1a6] hover:text-[#ededed] flex items-center justify-center cursor-pointer"
              aria-label="Dismiss alert"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Mobile More categories bottom sheet */}
      {mobileMoreOpen && (
        <div
          onClick={() => setMobileMoreOpen(false)}
          className="md:hidden fixed inset-0 z-40 bg-black/60 backdrop-blur-xs flex items-end"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full rounded-t-2xl hk-glass-panel border-t border-[var(--hk-border-strong)] p-3 pb-[max(env(safe-area-inset-bottom),14px)] space-y-1.5"
          >
            <div className="px-2 py-1 flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--hk-text-muted)]">
                More Categories
              </span>
              <button
                type="button"
                onClick={() => setMobileMoreOpen(false)}
                className="w-7 h-7 rounded-lg bg-white/10 text-[var(--hk-text)] flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {mobileMoreTabs.map(({ id, label, desc, Icon }) => {
                const selected = viewMode === id;
                const isHardwareRunning = status?.mode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setMobileMoreOpen(false);
                      if (userRole === 'host') setUserRole('both');
                      void handleSelectMode(id);
                    }}
                    className={`p-3 rounded-xl border text-left flex items-start gap-2.5 cursor-pointer ${
                      selected
                        ? 'bg-[var(--hk-surface-raised)] border-[var(--hk-border-strong)]'
                        : 'bg-[var(--hk-surface)]/80 border-[var(--hk-border)]'
                    }`}
                  >
                    <Icon
                      className={`w-4 h-4 shrink-0 mt-0.5 ${
                        isHardwareRunning
                          ? 'text-[var(--hk-live)]'
                          : selected
                            ? 'text-[var(--hk-accent)]'
                            : 'text-[var(--hk-text-secondary)]'
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-semibold text-[var(--hk-text)]">{label}</div>
                      <div className="text-[10.5px] text-[var(--hk-text-muted)] leading-snug">{desc}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Mobile bottom mode switcher (4 primary + three-dots More) */}
      {userRole !== null && (
        <nav
          aria-label="Mobile receiver navigation"
          className="md:hidden relative z-30 shrink-0 min-h-[58px] pt-1.5 pb-[max(env(safe-area-inset-bottom),6px)] px-2 hk-glass-bar border-t grid grid-cols-5 gap-1"
        >
          {mobilePrimaryTabs.map(({ id, label, Icon }) => {
            const selected = viewMode === id;
            const isHardwareRunning = status?.mode === id;
            const isLoading = busyMode === id;
            return (
              <button
                key={id}
                type="button"
                disabled={busyMode !== null}
                onClick={() => {
                  setMobileMoreOpen(false);
                  if (userRole === 'host') {
                    setUserRole('both');
                  }
                  void handleSelectMode(id);
                }}
                className={`relative rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium cursor-pointer touch-manipulation transition-colors ${
                  selected
                    ? 'bg-[var(--hk-surface-raised)] border border-[var(--hk-border-strong)] text-[var(--hk-text)]'
                    : 'border border-transparent text-[var(--hk-text-secondary)]'
                } ${isLoading ? 'opacity-60' : ''}`}
              >
                <span className="relative inline-flex items-center justify-center">
                  <Icon
                    className={`w-4 h-4 stroke-[1.6] ${
                      isHardwareRunning
                        ? 'text-[var(--hk-live)]'
                        : selected
                          ? 'text-[var(--hk-accent)]'
                          : 'text-[var(--hk-text-muted)]'
                    }`}
                  />
                  {isHardwareRunning && (
                    <span className="absolute -top-0.5 -right-1.5 w-1.5 h-1.5 rounded-full bg-[var(--hk-live)]" />
                  )}
                </span>
                <span>{isLoading ? 'Switching...' : label}</span>
              </button>
            );
          })}

          <button
            type="button"
            onClick={() => setMobileMoreOpen((o) => !o)}
            className={`relative rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium cursor-pointer touch-manipulation transition-colors ${
              isMobileMoreActive || mobileMoreOpen
                ? 'bg-[var(--hk-surface-raised)] border border-[var(--hk-border-strong)] text-[var(--hk-text)]'
                : 'border border-transparent text-[var(--hk-text-secondary)]'
            }`}
          >
            <MoreHorizontal
              className={`w-4 h-4 stroke-[1.6] ${
                isMobileMoreActive ? 'text-[var(--hk-accent)]' : 'text-[var(--hk-text-muted)]'
              }`}
            />
            <span>More</span>
          </button>
        </nav>
      )}
    </div>
  );
};
