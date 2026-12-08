import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Plane, Radio, Satellite, Ship } from 'lucide-react';
import { api, setApiBaseUrl, wsUrl } from './api';
import { PcmStreamPlayer } from './audioPlayer';
import { AdsbView } from './components/AdsbView';
import { AisView } from './components/AisView';
import { AntennaCoach } from './components/AntennaCoach';
import { GpsView } from './components/GpsView';
import { HostConsoleView } from './components/HostConsoleView';
import { RadioView } from './components/RadioView';
import { RoleStarterModal, UserRole } from './components/RoleStarterModal';
import { TopBar } from './components/TopBar';
import { ThemeId, applyTheme, getSavedTheme } from './theme';
import { BrowserHostEngine, BrowserHostUiState } from './webusb/browserHostEngine';
import { rankFmNetworksLocal } from './webusb/dsp';
import { isWebUsbSupported } from './webusb/webusbTypes';
import {
  AdsbSnapshot,
  AisSnapshot,
  AntennaCoachProfile,
  AppMode,
  AudioMeta,
  FmNetwork,
  GpsSnapshot,
  HardwareStatus,
  PresetChannel,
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

export const App: React.FC = () => {
  const [theme, setTheme] = useState<ThemeId>(() => getSavedTheme());
  const [userRole, setUserRole] = useState<UserRole | null>(null);
  const [hostBaseUrl, setHostBaseUrl] = useState<string>('');
  const [viewMode, setViewMode] = useState<'adsb' | 'ais' | 'radio' | 'gps'>('adsb');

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
  const [waterfallFrame, setWaterfallFrame] = useState<WaterfallFrame | null>(null);

  const [scanningFm, setScanningFm] = useState(false);
  const [gpsBusy, setGpsBusy] = useState(false);
  const [gpsNotice, setGpsNotice] = useState<string | null>(null);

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
      onWaterfall: (frame) => setWaterfallFrame(frame),
      onGps: (snap) => setGpsSnap(snap),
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
        if (s.mode === 'ais' || s.mode === 'radio' || s.mode === 'adsb' || s.mode === 'gps') {
          setViewMode(s.mode);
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
    connectWs('/ws/waterfall', (data) => setWaterfallFrame(data as WaterfallFrame));
    connectWs('/ws/gps', (data) => setGpsSnap(data as GpsSnapshot));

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
      setWaterfallFrame(null);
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
    async (mode: 'adsb' | 'ais' | 'radio' | 'gps', forceResume = false) => {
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
    ]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key === '1') void handleSelectMode('adsb');
      else if (e.key === '2') void handleSelectMode('ais');
      else if (e.key === '3') void handleSelectMode('radio');
      else if (e.key === '4') void handleSelectMode('gps');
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

  const handleLocateDevice = () => {
    if (!navigator.geolocation) {
      setGpsNotice('Browser geolocation unavailable; using Hong Kong center.');
      window.setTimeout(() => setGpsNotice(null), 4000);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          if (isLocalBrowserHost && browserHostRef.current) {
            const res = await browserHostRef.current.executeLocalCommand<{ status: HardwareStatus }>(
              '/api/location',
              { lat: pos.coords.latitude, lon: pos.coords.longitude, source: 'device_gps' }
            );
            setStatus(res.status);
            setFmNetworks((prev) =>
              rankFmNetworksLocal(
                prev,
                pos.coords.latitude,
                pos.coords.longitude,
                measuredFmDbRef.current
              )
            );
          } else {
            const res = await api.setLocation(pos.coords.latitude, pos.coords.longitude, 'device_gps');
            setStatus(res.status);
            setFmNetworks(res.fm_networks);
          }
          setGpsNotice(
            `Map synced to device GPS (${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)})`
          );
          window.setTimeout(() => setGpsNotice(null), 4000);
        } catch {
          // ignore
        }
      },
      (err) => {
        setGpsNotice(`Device GPS denied or unavailable (${err.message})`);
        window.setTimeout(() => setGpsNotice(null), 4500);
      },
      { enableHighAccuracy: true, timeout: 8000 }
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

  const mobileTabs: {
    id: 'adsb' | 'ais' | 'radio' | 'gps';
    label: string;
    Icon: React.FC<{ className?: string }>;
  }[] = [
    { id: 'adsb', label: 'ADS-B', Icon: Plane },
    { id: 'ais', label: 'AIS', Icon: Ship },
    { id: 'radio', label: 'Radio', Icon: Radio },
    { id: 'gps', label: 'GPS', Icon: Satellite },
  ];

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
                status?.mode === 'gps')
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
                onStartGpsScan={() => void handleSelectMode('gps', true)}
                onUseBrowserLocation={handleLocateDevice}
                coachNode={coachNode}
              />
            )}
          </div>
        )}
      </main>

      {/* Mobile bottom mode switcher */}
      {userRole !== null && (
        <nav
          aria-label="Mobile receiver navigation"
          className="md:hidden relative z-30 shrink-0 min-h-[58px] pt-1.5 pb-[max(env(safe-area-inset-bottom),6px)] px-2 hk-glass-bar border-t grid grid-cols-4 gap-1"
        >
          {mobileTabs.map(({ id, label, Icon }) => {
            const selected = viewMode === id;
            const isHardwareRunning = status?.mode === id;
            const isLoading = busyMode === id;
            return (
              <button
                key={id}
                type="button"
                disabled={busyMode !== null}
                onClick={() => {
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
        </nav>
      )}
    </div>
  );
};
