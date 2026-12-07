import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, wsUrl } from './api';
import { PcmStreamPlayer } from './audioPlayer';
import { AdsbView } from './components/AdsbView';
import { AisView } from './components/AisView';
import { AntennaCoach } from './components/AntennaCoach';
import { RadioView } from './components/RadioView';
import { TopBar } from './components/TopBar';
import {
  AdsbSnapshot,
  AisSnapshot,
  AntennaCoachProfile,
  AppMode,
  AudioMeta,
  HardwareStatus,
  PresetChannel,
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

const EMPTY_AUDIO_META: AudioMeta = {
  type: 'audio_meta',
  rms_db: -90,
  spectrum: new Array(24).fill(0),
  sample_rate: 48000,
};

export const App: React.FC = () => {
  const [viewMode, setViewMode] = useState<'adsb' | 'ais' | 'radio'>('adsb');
  const [status, setStatus] = useState<HardwareStatus | null>(null);
  const [channels, setChannels] = useState<PresetChannel[]>([]);
  const [antennaProfiles, setAntennaProfiles] = useState<Record<string, AntennaCoachProfile>>({});
  const [busyMode, setBusyMode] = useState<AppMode | null>(null);
  const [gainDraft, setGainDraft] = useState<number>(36.0);

  const [adsbSnap, setAdsbSnap] = useState<AdsbSnapshot>(EMPTY_ADSB);
  const [aisSnap, setAisSnap] = useState<AisSnapshot>(EMPTY_AIS);

  const [audioMeta, setAudioMeta] = useState<AudioMeta>(EMPTY_AUDIO_META);
  const [audioConnected, setAudioConnected] = useState(false);
  const [needsAudioGesture, setNeedsAudioGesture] = useState(false);
  const [volume, setVolume] = useState(0.85);
  const [muted, setMuted] = useState(false);

  const playerRef = useRef<PcmStreamPlayer | null>(null);

  // Initialize PCM audio player once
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

  // Load initial status + presets
  useEffect(() => {
    api.getStatus().then((s) => {
      setStatus(s);
      setGainDraft(s.gain_db);
      if (s.mode === 'ais' || s.mode === 'radio' || s.mode === 'adsb') {
        setViewMode(s.mode);
      }
    }).catch(() => {});

    api.getPresets().then((p) => {
      setChannels(p.channels || []);
      setAntennaProfiles(p.antenna_profiles || {});
    }).catch(() => {});
  }, []);

  // Reconnecting WebSockets for status, ADS-B, and AIS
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

    return () => {
      alive = false;
      sockets.forEach((ws) => ws.close());
    };
  }, []);

  // Keep audio WebSocket connected only when Radio mode is active
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    if (status?.mode === 'radio') {
      player.connect();
    } else {
      player.disconnect();
      setAudioMeta(EMPTY_AUDIO_META);
    }
  }, [status?.mode]);

  const handleSelectMode = useCallback(
    async (mode: 'adsb' | 'ais' | 'radio') => {
      setViewMode(mode);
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
        } else {
          await playerRef.current?.ensureAudioReady();
          const freq = status?.active_freq_hz ?? 119100000;
          const rMode = status?.radio_mode && status.radio_mode !== 'RAW' ? status.radio_mode : 'AM';
          const bw = status?.bandwidth_hz || 10000;
          const next = await api.tuneRadio({
            frequency_hz: freq,
            mode: rMode,
            bandwidth_hz: bw,
            preset_id: status?.active_preset_id ?? null,
            preset_name: status?.active_preset_name ?? 'Hong Kong Approach (Primary)',
          });
          setStatus(next);
          setGainDraft(next.gain_db);
        }
      } catch {
        // Error banner updates via /ws/status; refresh explicitly too
        api.getStatus().then(setStatus).catch(() => {});
      } finally {
        setBusyMode(null);
      }
    },
    [status?.active_freq_hz, status?.radio_mode, status?.bandwidth_hz, status?.active_preset_id, status?.active_preset_name]
  );

  // Keyboard shortcuts 1, 2, 3 (when not typing in an input)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key === '1') handleSelectMode('adsb');
      else if (e.key === '2') handleSelectMode('ais');
      else if (e.key === '3') handleSelectMode('radio');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSelectMode]);

  const handleGainCommit = async (gainDb: number) => {
    try {
      const next = await api.updateSettings({ gain_db: gainDb });
      setStatus(next);
    } catch {
      api.getStatus().then(setStatus).catch(() => {});
    }
  };

  const handleSquelchCommit = async (squelchDb: number) => {
    try {
      const next = await api.updateSettings({ squelch_db: squelchDb });
      setStatus(next);
    } catch {
      api.getStatus().then(setStatus).catch(() => {});
    }
  };

  const handleToggleBiasT = async (enable: boolean) => {
    const next = await api.updateSettings({
      bias_t: enable,
      confirm_bias_t: enable,
    });
    setStatus(next);
  };

  const handleReleaseDongle = async () => {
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
    try {
      const next = await api.tuneRadio(params);
      setStatus(next);
      setGainDraft(next.gain_db);
    } catch {
      api.getStatus().then(setStatus).catch(() => {});
    }
  };

  const handleRetry = () => {
    handleSelectMode(viewMode);
  };

  // Compute live antenna coach for the active view (even when standby)
  let effectiveCoach: AntennaCoachProfile | null = status?.antenna_coach ?? null;
  if (viewMode === 'adsb' && antennaProfiles.adsb) {
    effectiveCoach = status?.mode === 'adsb' ? status.antenna_coach : antennaProfiles.adsb;
  } else if (viewMode === 'ais' && antennaProfiles.marine) {
    effectiveCoach = status?.mode === 'ais' ? status.antenna_coach : antennaProfiles.marine;
  } else if (viewMode === 'radio' && status?.antenna_coach) {
    effectiveCoach = status.antenna_coach;
  }

  const coachNode = (
    <AntennaCoach
      coach={effectiveCoach}
      currentGain={gainDraft}
      onApplyRecommendedGain={(g) => {
        setGainDraft(g);
        handleGainCommit(g);
      }}
    />
  );

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[#0f0f10] text-[#ededed]">
      <TopBar
        status={status}
        busyMode={busyMode}
        gainDraft={gainDraft}
        onGainDraftChange={setGainDraft}
        onGainCommit={handleGainCommit}
        onSelectMode={handleSelectMode}
        onReleaseDongle={handleReleaseDongle}
        onToggleBiasT={handleToggleBiasT}
        onRetry={handleRetry}
      />

      <main className="flex-1 min-h-0 flex overflow-hidden">
        {/* Primary mode surface */}
        <div className="flex-1 min-w-0 flex min-h-0">
          {viewMode === 'adsb' && (
            <AdsbView
              status={status}
              snapshot={adsbSnap}
              onStartAdsb={() => handleSelectMode('adsb')}
              coachNode={coachNode}
            />
          )}
          {viewMode === 'ais' && (
            <AisView
              status={status}
              snapshot={aisSnap}
              onStartAis={() => handleSelectMode('ais')}
              coachNode={coachNode}
            />
          )}
          {viewMode === 'radio' && (
            <RadioView
              status={status}
              channels={channels}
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
                playerRef.current?.ensureAudioReady();
              }}
              onTune={handleTuneRadio}
              onSquelchCommit={handleSquelchCommit}
              onJumpToMode={(m) => handleSelectMode(m)}
              onReleaseDongle={handleReleaseDongle}
              coachNode={coachNode}
            />
          )}
        </div>
      </main>
    </div>
  );
};
