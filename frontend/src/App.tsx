import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Plane, Radio, Satellite, Ship } from 'lucide-react';
import { api, clearHostToken, setUnauthorizedHandler, wsUrl } from './api';
import { PcmStreamPlayer } from './audioPlayer';
import { AdsbView } from './components/AdsbView';
import { AisView } from './components/AisView';
import { AntennaCoach } from './components/AntennaCoach';
import { GpsView } from './components/GpsView';
import { RadioView } from './components/RadioView';
import { RoleStarterModal, UserRole } from './components/RoleStarterModal';
import { TopBar } from './components/TopBar';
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
  const [userRole, setUserRole] = useState<UserRole | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [activeHostSessions, setActiveHostSessions] = useState<number>(1);
  const [viewMode, setViewMode] = useState<'adsb' | 'ais' | 'radio' | 'gps'>('adsb');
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

  const playerRef = useRef<PcmStreamPlayer | null>(null);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUserRole(null);
      setAuthNotice('Hoster session expired or kicked — enter Master Password to regain control.');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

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
  }, []);

  useEffect(() => {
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
  }, []);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    if (status?.mode === 'radio') {
      player.connect();
    } else {
      player.disconnect();
      setAudioMeta(EMPTY_AUDIO_META);
      setWaterfallFrame(null);
    }
  }, [status?.mode]);

  const handleSelectMode = useCallback(
    async (mode: 'adsb' | 'ais' | 'radio' | 'gps') => {
      setViewMode(mode);
      if (userRole === 'client') {
        if (mode === 'radio') {
          await playerRef.current?.ensureAudioReady();
        }
        return;
      }
      setBusyMode(mode);
      try {
        if (mode === 'adsb') {
          const next = await api.startAdsb();
          setStatus(next);
          setGainDraft(next.gain_db);
        } else if (mode === 'ais') {
          const next = await api.startAis();
          setStatus(next);
          setGainDraft(next.gain_db);
        } else if (mode === 'gps') {
          const res = await api.startGps();
          setStatus(res.status);
          setGpsSnap(res.gps);
          setGainDraft(res.status.gain_db);
        } else {
          await playerRef.current?.ensureAudioReady();
          const freq = status?.active_freq_hz ?? 94800000;
          const rMode =
            status?.radio_mode && status.radio_mode !== 'RAW' ? status.radio_mode : 'WFM';
          const bw = status?.bandwidth_hz || 200000;
          const next = await api.tuneRadio({
            frequency_hz: freq,
            mode: rMode,
            bandwidth_hz: bw,
            preset_id: status?.active_preset_id ?? null,
            preset_name: status?.active_preset_name ?? 'RTHK Radio 2 (Mt Gough)',
          });
          setStatus(next);
          setGainDraft(next.gain_db);
        }
      } catch {
        api.getStatus().then(setStatus).catch(() => {});
      } finally {
        setBusyMode(null);
      }
    },
    [
      userRole,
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
    if (userRole === 'client') return;
    try {
      const next = await api.updateSettings({ gain_db: gainDb });
      setStatus(next);
    } catch {
      api.getStatus().then(setStatus).catch(() => {});
    }
  };

  const handleSquelchCommit = async (squelchDb: number) => {
    if (userRole === 'client') return;
    try {
      const next = await api.updateSettings({ squelch_db: squelchDb });
      setStatus(next);
    } catch {
      api.getStatus().then(setStatus).catch(() => {});
    }
  };

  const handleToggleBiasT = async (enable: boolean) => {
    if (userRole === 'client') return;
    const next = await api.updateSettings({
      bias_t: enable,
      confirm_bias_t: enable,
    });
    setStatus(next);
  };

  const handleToggleEcoMode = async (enable: boolean) => {
    if (userRole === 'client') return;
    const next = await api.updateSettings({ eco_mode: enable });
    setStatus(next);
  };

  const handleReleaseDongle = async () => {
    if (userRole === 'client') return;
    const next = await api.releaseDongle();
    setStatus(next);
  };

  const handleTuneRadio = async (params: {
    frequency_hz: number;
    mode: string;
    bandwidth_hz: number;
    squelch_db?: number;
    preset_id?: string | null;
    preset_name?: string | null;
  }) => {
    setViewMode('radio');
    await playerRef.current?.ensureAudioReady();
    if (userRole === 'client') return;
    try {
      const next = await api.tuneRadio(params);
      setStatus(next);
      setGainDraft(next.gain_db);
    } catch {
      api.getStatus().then(setStatus).catch(() => {});
    }
  };

  const handleScanFmBand = async () => {
    if (userRole === 'client') return;
    setScanningFm(true);
    try {
      const res = await api.scanFmBand();
      setFmNetworks(res.fm_networks || []);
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
        if (userRole === 'client') {
          setGpsNotice(
            `Client GPS: ${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)} (read-only view)`
          );
          window.setTimeout(() => setGpsNotice(null), 4000);
          return;
        }
        try {
          const res = await api.setLocation(pos.coords.latitude, pos.coords.longitude, 'device_gps');
          setStatus(res.status);
          setFmNetworks(res.fm_networks);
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

  const handleKickOtherHosts = async () => {
    if (userRole !== 'host') return;
    try {
      const res = await api.kickOtherHosts();
      setActiveHostSessions(res.active_host_sessions);
      setGpsNotice(
        res.kicked > 0
          ? `Kicked ${res.kicked} other Hoster session(s).`
          : 'No other Hoster sessions active.'
      );
      window.setTimeout(() => setGpsNotice(null), 4000);
    } catch {
      // handled by unauthorizedHandler if kicked
    }
  };

  const handleLocateV4lGps = async () => {
    if (userRole === 'client') {
      setGpsNotice('Client mode: ask the Hoster to run a V4L 1575 MHz GPS scan.');
      window.setTimeout(() => setGpsNotice(null), 4000);
      return;
    }
    setGpsBusy(true);
    setGpsNotice('Pausing map briefly to scan 1575.42 MHz GPS L1...');
    try {
      const res = await api.locateViaGps();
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
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[#0f0f10] text-[#ededed]">
      {userRole === null && (
        <RoleStarterModal
          status={status}
          authNotice={authNotice}
          onHostAuthenticated={(count) => {
            setAuthNotice(null);
            setActiveHostSessions(count);
          }}
          onSelectRole={(role) => {
            if (role === 'client') {
              clearHostToken();
              setAuthNotice(null);
            }
            setUserRole(role);
            if (status?.mode === 'adsb' || status?.mode === 'ais' || status?.mode === 'radio' || status?.mode === 'gps') {
              setViewMode(status.mode);
              if (role === 'client' && status.mode === 'radio') {
                void playerRef.current?.ensureAudioReady();
              }
            }
          }}
        />
      )}

      <TopBar
        status={status}
        viewMode={viewMode}
        busyMode={busyMode}
        userRole={userRole}
        activeHostSessions={activeHostSessions}
        onSwitchRole={() => {
          setAuthNotice(null);
          setUserRole(null);
        }}
        onKickOtherHosts={handleKickOtherHosts}
        gainDraft={gainDraft}
        onGainDraftChange={setGainDraft}
        onGainCommit={handleGainCommit}
        onSelectMode={handleSelectMode}
        onReleaseDongle={handleReleaseDongle}
        onToggleBiasT={handleToggleBiasT}
        onToggleEcoMode={handleToggleEcoMode}
        onRetry={() => void handleSelectMode(viewMode)}
      />

      <main className="flex-1 min-h-0 flex overflow-hidden">
        <div key={viewMode} className="flex-1 min-w-0 flex min-h-0 hk-view-enter">
          {viewMode === 'adsb' && (
            <AdsbView
              status={status}
              snapshot={adsbSnap}
              onStartAdsb={() => void handleSelectMode('adsb')}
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
              onStartAis={() => void handleSelectMode('ais')}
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
              onStartGpsScan={() => void handleSelectMode('gps')}
              onUseBrowserLocation={handleLocateDevice}
              coachNode={coachNode}
            />
          )}
        </div>
      </main>

      {/* Mobile bottom mode switcher */}
      <nav
        aria-label="Mobile receiver navigation"
        className="md:hidden shrink-0 min-h-14 pb-[env(safe-area-inset-bottom)] bg-[#141415] border-t border-[#ededed]/[0.08] grid grid-cols-4"
      >
        {mobileTabs.map(({ id, label, Icon }) => {
          const selected = viewMode === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => void handleSelectMode(id)}
              className={`flex flex-col items-center justify-center gap-1 text-[11px] font-medium cursor-pointer ${
                selected ? 'text-[#38a3b8]' : 'text-[#85858b]'
              }`}
            >
              <Icon className="w-4 h-4 stroke-[1.5]" />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
};
