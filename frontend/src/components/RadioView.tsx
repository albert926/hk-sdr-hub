import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Power,
  Radio,
  Search,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  AudioMeta,
  FmNetwork,
  FmTransmitter,
  HardwareStatus,
  PresetChannel,
  WaterfallFrame,
} from '../types';
import { WaterfallCanvas } from './WaterfallCanvas';

interface RadioViewProps {
  status: HardwareStatus | null;
  channels: PresetChannel[];
  fmNetworks: FmNetwork[];
  scanningFm: boolean;
  onScanFmBand: () => void;
  waterfallFrame: WaterfallFrame | null;
  audioMeta: AudioMeta;
  audioConnected: boolean;
  needsAudioGesture: boolean;
  volume: number;
  muted: boolean;
  onVolumeChange: (v: number) => void;
  onToggleMute: () => void;
  onUnlockAudio: () => void;
  onTune: (params: {
    frequency_hz: number;
    mode: string;
    bandwidth_hz: number;
    squelch_db?: number;
    preset_id?: string | null;
    preset_name?: string | null;
  }) => void;
  onSquelchCommit: (sq: number) => void;
  onJumpToMode: (mode: 'adsb' | 'ais') => void;
  onReleaseDongle: () => void;
  coachNode: React.ReactNode;
}

const CATEGORIES = [
  'FM Networks (HK & PRD)',
  'All Presets',
  'Motorola T460 (FRS/GMRS)',
  'Aviation (VHHH ATC)',
  'Aviation Weather',
  'Marine VHF',
  'FM & AM Radio',
  'HF Shortwave & Weather',
];

const BANDWIDTH_OPTIONS = [
  { label: '2.8 kHz (SSB)', value: 2800 },
  { label: '9 kHz (AM MW)', value: 9000 },
  { label: '10 kHz (Air AM)', value: 10000 },
  { label: '12.5 kHz (Marine NFM)', value: 12500 },
  { label: '25 kHz (Wide NFM)', value: 25000 },
  { label: '200 kHz (HK WFM)', value: 200000 },
];

const DEMOD_MODES = ['WFM', 'NFM', 'AM', 'USB', 'LSB'];

const SignalBars: React.FC<{ bars: number; active: boolean }> = ({ bars, active }) => (
  <div className="flex items-end gap-[2px] h-3.5" aria-label={`Signal ${bars} of 5`}>
    {[1, 2, 3, 4, 5].map((lvl) => (
      <span
        key={lvl}
        className="w-[3px] rounded-[1px]"
        style={{
          height: `${3 + lvl * 2}px`,
          backgroundColor:
            lvl <= bars
              ? active
                ? '#4cc38a'
                : '#38a3b8'
              : 'rgba(237,237,237,0.12)',
        }}
      />
    ))}
  </div>
);

export const RadioView: React.FC<RadioViewProps> = ({
  status,
  channels,
  fmNetworks,
  scanningFm,
  onScanFmBand,
  waterfallFrame,
  audioMeta,
  audioConnected,
  needsAudioGesture,
  volume,
  muted,
  onVolumeChange,
  onToggleMute,
  onUnlockAudio,
  onTune,
  onSquelchCommit,
  onJumpToMode,
  onReleaseDongle,
  coachNode,
}) => {
  const [selectedCategory, setSelectedCategory] = useState('FM Networks (HK & PRD)');
  const [searchQuery, setSearchQuery] = useState('');
  const [mobileDeckOpen, setMobileDeckOpen] = useState(false);
  const [expandedNetId, setExpandedNetId] = useState<string | null>(null);
  const [spectrumHidden, setSpectrumHidden] = useState(false);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const lastScrollTopRef = useRef(0);
  const anchorScrollTopRef = useRef(0);
  const scrollDirRef = useRef<'up' | 'down' | null>(null);
  const scrollLockUntilRef = useRef(0);

  useEffect(() => {
    setSpectrumHidden(false);
    lastScrollTopRef.current = 0;
    anchorScrollTopRef.current = 0;
    scrollDirRef.current = null;
    listScrollRef.current?.scrollTo({ top: 0 });
  }, [selectedCategory, searchQuery]);

  const handleChannelListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const currentTop = el.scrollTop;
    const now = performance.now();

    if (currentTop <= 16) {
      lastScrollTopRef.current = currentTop;
      anchorScrollTopRef.current = Math.max(0, currentTop);
      scrollDirRef.current = null;
      if (spectrumHidden) {
        scrollLockUntilRef.current = now + 320;
        setSpectrumHidden(false);
      }
      return;
    }

    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 80 || currentTop >= maxScroll - 6) {
      lastScrollTopRef.current = currentTop;
      anchorScrollTopRef.current = currentTop;
      return;
    }

    if (now < scrollLockUntilRef.current) {
      lastScrollTopRef.current = currentTop;
      anchorScrollTopRef.current = currentTop;
      return;
    }

    const step = currentTop - lastScrollTopRef.current;
    lastScrollTopRef.current = currentTop;

    if (step > 0) {
      if (scrollDirRef.current !== 'down') {
        scrollDirRef.current = 'down';
        anchorScrollTopRef.current = currentTop;
      }
      if (!spectrumHidden && currentTop > 28 && currentTop - anchorScrollTopRef.current > 18) {
        scrollLockUntilRef.current = now + 320;
        anchorScrollTopRef.current = currentTop;
        setSpectrumHidden(true);
      }
    } else if (step < 0) {
      if (scrollDirRef.current !== 'up') {
        scrollDirRef.current = 'up';
        anchorScrollTopRef.current = currentTop;
      }
      if (spectrumHidden && anchorScrollTopRef.current - currentTop > 140) {
        scrollLockUntilRef.current = now + 320;
        anchorScrollTopRef.current = currentTop;
        setSpectrumHidden(false);
      }
    }
  };

  const activeFreqHz = status?.active_freq_hz ?? 94800000;
  const [freqInputMhz, setFreqInputMhz] = useState((activeFreqHz / 1_000_000).toFixed(3));
  const [demodMode, setDemodMode] = useState(status?.radio_mode || 'WFM');
  const [bandwidthHz, setBandwidthHz] = useState(status?.bandwidth_hz || 200000);
  const [squelchDraft, setSquelchDraft] = useState(status?.squelch_db ?? -75);
  const [freqError, setFreqError] = useState<string | null>(null);

  useEffect(() => {
    if (status?.active_freq_hz) {
      setFreqInputMhz((status.active_freq_hz / 1_000_000).toFixed(3));
    }
    if (status?.radio_mode && status.radio_mode !== 'RAW') {
      setDemodMode(status.radio_mode);
    }
    if (status?.bandwidth_hz) {
      setBandwidthHz(status.bandwidth_hz);
    }
    if (status?.squelch_db !== undefined) {
      setSquelchDraft(status.squelch_db);
    }
  }, [status?.active_freq_hz, status?.radio_mode, status?.bandwidth_hz, status?.squelch_db]);

  const filteredFmNetworks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return fmNetworks;
    return fmNetworks.filter(
      (net) =>
        net.name.toLowerCase().includes(q) ||
        net.region.toLowerCase().includes(q) ||
        net.language.toLowerCase().includes(q) ||
        net.transmitters.some(
          (tx) =>
            tx.site.toLowerCase().includes(q) ||
            tx.area.toLowerCase().includes(q) ||
            tx.frequency_mhz.toString().includes(q)
        )
    );
  }, [fmNetworks, searchQuery]);

  const filteredChannels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return channels.filter((ch) => {
      if (selectedCategory !== 'All Presets' && ch.category !== selectedCategory) {
        return false;
      }
      if (!q) return true;
      return (
        ch.name.toLowerCase().includes(q) ||
        ch.category.toLowerCase().includes(q) ||
        ch.mode.toLowerCase().includes(q) ||
        ch.frequency_mhz.toString().includes(q) ||
        ch.notes.toLowerCase().includes(q)
      );
    });
  }, [channels, selectedCategory, searchQuery]);

  const handleSelectChannel = (ch: PresetChannel) => {
    if (ch.web_action === 'adsb') {
      onJumpToMode('adsb');
      return;
    }
    if (ch.web_action === 'ais') {
      onJumpToMode('ais');
      return;
    }
    setFreqError(null);
    onUnlockAudio();
    onTune({
      frequency_hz: ch.frequency_hz,
      mode: ch.mode,
      bandwidth_hz: ch.bandwidth_hz,
      squelch_db: squelchDraft,
      preset_id: ch.id,
      preset_name: ch.name,
    });
  };

  const handleSelectFmTransmitter = (net: FmNetwork, tx: FmTransmitter) => {
    setFreqError(null);
    onUnlockAudio();
    onTune({
      frequency_hz: tx.frequency_hz,
      mode: 'WFM',
      bandwidth_hz: 200000,
      squelch_db: -85,
      preset_id: tx.id,
      preset_name: `${net.name.split('(')[0].trim()} — ${tx.site}`,
    });
  };

  const handleManualTune = (e: React.FormEvent) => {
    e.preventDefault();
    const mhz = parseFloat(freqInputMhz);
    if (Number.isNaN(mhz) || mhz < 0.5 || mhz > 1766.0) {
      setFreqError('Enter 0.500 to 1766.000 MHz (V4L range)');
      return;
    }
    setFreqError(null);
    onUnlockAudio();
    onTune({
      frequency_hz: Math.round(mhz * 1_000_000),
      mode: demodMode,
      bandwidth_hz: bandwidthHz,
      squelch_db: squelchDraft,
      preset_id: null,
      preset_name: 'Manual frequency',
    });
  };

  const handleModeButton = (nextMode: string) => {
    setDemodMode(nextMode);
    let nextBw = bandwidthHz;
    if (nextMode === 'WFM') nextBw = 200000;
    else if (nextMode === 'NFM') nextBw = 12500;
    else if (nextMode === 'AM') nextBw = 10000;
    else if (nextMode === 'USB' || nextMode === 'LSB') nextBw = 2800;
    setBandwidthHz(nextBw);

    if (status?.mode === 'radio' && status.active_freq_hz) {
      onUnlockAudio();
      onTune({
        frequency_hz: status.active_freq_hz,
        mode: nextMode,
        bandwidth_hz: nextBw,
        squelch_db: squelchDraft,
        preset_id: status.active_preset_id,
        preset_name: status.active_preset_name,
      });
    }
  };

  const isRadioActive = status?.mode === 'radio';

  const receiverSidebarBody = (
    <>
      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Radio
              className={`w-4 h-4 stroke-[1.5] shrink-0 ${
                isRadioActive ? 'text-[#4cc38a]' : 'text-[#85858b]'
              }`}
            />
            <h2 className="text-[14px] font-medium text-[#ededed] truncate">Active receiver</h2>
          </div>
          <span className="text-[12px] font-mono-num text-[#85858b]">
            {isRadioActive && audioConnected
              ? `${Math.round(audioMeta.sample_rate / 1000)} kHz PCM`
              : 'Standby'}
          </span>
        </div>

        <form
          onSubmit={handleManualTune}
          className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-2"
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[12px] text-[#a1a1a6] truncate">
              {status?.active_preset_name || 'Manual frequency'}
            </span>
            <span className="text-[12px] font-mono-num text-[#85858b] shrink-0">
              {demodMode}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <input
                type="text"
                inputMode="decimal"
                value={freqInputMhz}
                onChange={(e) => setFreqInputMhz(e.target.value)}
                aria-label="Frequency in MHz"
                className="w-full h-9 pl-3 pr-12 rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[15px] font-medium text-[#ededed] focus:outline-none focus:border-[#38a3b8]"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[12px] font-mono-num text-[#85858b]">
                MHz
              </span>
            </div>
            <button
              type="submit"
              className="h-9 px-4 rounded-[8px] text-[13px] font-medium bg-[#ededed] hover:bg-white text-[#0f0f10] cursor-pointer shrink-0"
            >
              Tune
            </button>
          </div>
          {freqError && <p className="text-[12px] text-[#e5484d]">{freqError}</p>}
        </form>

        <div className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-2">
          <div className="flex items-center justify-between text-[12px]">
            <span className="text-[#a1a1a6]">Audio passband</span>
            <span className="font-mono-num text-[#ededed]">
              {isRadioActive ? `${audioMeta.rms_db.toFixed(1)} dBFS` : '—'}
            </span>
          </div>

          <div
            className="h-12 px-2 py-2 rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] flex items-end gap-1"
            aria-label="Audio spectrum level bars"
          >
            {(audioMeta.spectrum.length === 24
              ? audioMeta.spectrum
              : new Array(24).fill(0)
            ).map((val, idx) => {
              const scale = isRadioActive ? Math.max(0.08, Math.min(1, val)) : 0.08;
              return (
                <div
                  key={idx}
                  className="flex-1 h-full rounded-[2px] origin-bottom transition-transform duration-75"
                  style={{
                    transform: `scaleY(${scale})`,
                    backgroundColor:
                      isRadioActive && val > 0.72 ? '#38a3b8' : 'rgba(237,237,237,0.35)',
                  }}
                />
              );
            })}
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={onToggleMute}
              className="w-8 h-8 rounded-[8px] bg-[#232325] hover:bg-[#2c2c2f] border border-[#ededed]/[0.08] flex items-center justify-center text-[#ededed] cursor-pointer shrink-0"
              aria-label={muted ? 'Unmute browser audio' : 'Mute browser audio'}
            >
              {muted ? (
                <VolumeX className="w-4 h-4 text-[#85858b] stroke-[1.5]" />
              ) : (
                <Volume2 className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.02}
              value={volume}
              onChange={(e) => onVolumeChange(parseFloat(e.target.value))}
              className="hk-slider flex-1"
              aria-label="Browser audio volume"
            />
            <span className="text-[12px] font-mono-num text-[#a1a1a6] w-10 text-right">
              {Math.round(volume * 100)}%
            </span>
          </div>

          {isRadioActive && needsAudioGesture && (
            <button
              type="button"
              onClick={onUnlockAudio}
              className="w-full h-8 rounded-[8px] text-[12px] font-medium bg-[#38a3b8] hover:bg-[#44b2c7] text-[#0f0f10] cursor-pointer"
            >
              Enable browser audio
            </button>
          )}
        </div>

        <div className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-2.5">
          <div>
            <div className="text-[12px] text-[#a1a1a6] mb-1">Mode</div>
            <div className="grid grid-cols-5 gap-1">
              {DEMOD_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => handleModeButton(m)}
                  className={`h-7 rounded-[6px] text-[12px] font-mono-num font-medium border transition-colors duration-150 cursor-pointer ${
                    demodMode === m
                      ? 'bg-[#232325] text-[#38a3b8] border-[#38a3b8]/40'
                      : 'bg-[#141415] text-[#a1a1a6] hover:text-[#ededed] border-[#ededed]/[0.08]'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label htmlFor="bw-select" className="block text-[12px] text-[#a1a1a6] mb-1">
              Bandwidth
            </label>
            <select
              id="bw-select"
              value={bandwidthHz}
              onChange={(e) => {
                const bw = parseInt(e.target.value, 10);
                setBandwidthHz(bw);
                if (isRadioActive && status?.active_freq_hz) {
                  onTune({
                    frequency_hz: status.active_freq_hz,
                    mode: demodMode,
                    bandwidth_hz: bw,
                    squelch_db: squelchDraft,
                    preset_id: status.active_preset_id,
                    preset_name: status.active_preset_name,
                  });
                }
              }}
              className="w-full h-8 px-2 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.08] text-[12px] font-mono-num text-[#ededed] focus:outline-none focus:border-[#38a3b8]"
            >
              {BANDWIDTH_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
              {!BANDWIDTH_OPTIONS.some((o) => o.value === bandwidthHz) && (
                <option value={bandwidthHz}>{bandwidthHz} Hz</option>
              )}
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between text-[12px] mb-1">
              <label htmlFor="squelch-slider" className="text-[#a1a1a6]">
                Squelch
              </label>
              <span className="font-mono-num text-[#ededed]">
                {squelchDraft <= -85 ? 'Open' : `${squelchDraft.toFixed(0)} dB`}
              </span>
            </div>
            <input
              id="squelch-slider"
              type="range"
              min={-100}
              max={0}
              step={2}
              value={squelchDraft}
              onChange={(e) => setSquelchDraft(parseFloat(e.target.value))}
              onMouseUp={(e) => onSquelchCommit(parseFloat((e.target as HTMLInputElement).value))}
              onTouchEnd={(e) => onSquelchCommit(parseFloat((e.target as HTMLInputElement).value))}
              className="hk-slider w-full"
            />
          </div>
        </div>

        <button
          type="button"
          onClick={onReleaseDongle}
          className="w-full h-8 px-3 rounded-[8px] bg-[#19191b] hover:bg-[#232325] border border-[#ededed]/[0.1] text-[12px] font-medium text-[#ededed] flex items-center justify-center gap-2 cursor-pointer"
        >
          <Power className="w-4 h-4 text-[#85858b] stroke-[1.5]" />
          <span>Release dongle for SDR++</span>
        </button>
      </div>
      {coachNode}
    </>
  );

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden relative">
      {/* Left: Live Waterfall + Hong Kong FM Networks & Channel Directory */}
      <div className="flex-1 min-w-0 flex flex-col bg-[#0f0f10]">
        <div
          className={`shrink-0 grid transition-[grid-template-rows,opacity] duration-300 ease-out will-change-[grid-template-rows,opacity] ${
            spectrumHidden
              ? 'grid-rows-[0fr] opacity-0 pointer-events-none'
              : 'grid-rows-[1fr] opacity-100'
          }`}
        >
          <div
            className={`overflow-hidden transition-transform duration-300 ease-out ${
              spectrumHidden ? '-translate-y-3' : 'translate-y-0'
            }`}
          >
            <WaterfallCanvas
              frame={waterfallFrame}
              activeFreqHz={activeFreqHz}
              bandwidthHz={bandwidthHz}
              ecoMode={Boolean(status?.eco_mode)}
              isRadioActive={isRadioActive}
              onTuneFrequency={(freqHz) => {
                onUnlockAudio();
                onTune({
                  frequency_hz: freqHz,
                  mode: demodMode,
                  bandwidth_hz: bandwidthHz,
                  squelch_db: squelchDraft,
                  preset_id: null,
                  preset_name: 'Waterfall tune',
                });
              }}
            />
          </div>
        </div>

        {/* Mobile quick audio bar (always visible on phones so audio unlock/mute is 1 tap) */}
        <div className="md:hidden px-3 py-2 border-b border-[var(--hk-border)] hk-glass-bar flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0 flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                isRadioActive && audioConnected ? 'bg-[#4cc38a]' : 'bg-[#85858b]'
              }`}
            />
            <div className="min-w-0">
              <div className="text-[12px] font-semibold font-mono-num text-[var(--hk-text)] truncate">
                {(activeFreqHz / 1_000_000).toFixed(3)} MHz · {demodMode}
              </div>
              <div className="text-[11px] text-[var(--hk-text-muted)] truncate">
                {status?.active_preset_name || 'Tap a station below'}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {isRadioActive && needsAudioGesture ? (
              <button
                type="button"
                onClick={onUnlockAudio}
                className="h-8 px-3 rounded-full bg-[var(--hk-accent)] text-[var(--hk-accent-fg)] text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Volume2 className="w-3.5 h-3.5" />
                <span>Play audio</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  onUnlockAudio();
                  onToggleMute();
                }}
                className="w-8 h-8 rounded-full bg-[var(--hk-surface)] border border-[var(--hk-border)] flex items-center justify-center text-[var(--hk-text)] cursor-pointer"
                aria-label={muted ? 'Unmute audio' : 'Mute audio'}
              >
                {muted ? (
                  <VolumeX className="w-4 h-4 text-[#e5484d]" />
                ) : (
                  <Volume2 className="w-4 h-4 text-[#4cc38a]" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => setMobileDeckOpen(true)}
              className="h-8 px-2.5 rounded-full bg-[var(--hk-surface)] border border-[var(--hk-border)] flex items-center gap-1 text-[12px] text-[var(--hk-text)] cursor-pointer"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-[var(--hk-accent)]" />
              <span>Tuner</span>
            </button>
          </div>
        </div>

        <div className="px-3 md:px-6 py-2.5 md:py-3 border-b border-[#ededed]/[0.08] bg-[#141415] space-y-2 shrink-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <h1 className="hidden sm:block text-[15px] font-medium text-[#ededed] truncate">
                Hong Kong & PRD radio
              </h1>
              <button
                type="button"
                onClick={onScanFmBand}
                disabled={scanningFm}
                className="h-8 px-2.5 rounded-lg text-[12px] font-medium bg-[#19191b] hover:bg-[#232325] text-[#38a3b8] border border-[#38a3b8]/35 flex items-center gap-1.5 cursor-pointer disabled:opacity-60 whitespace-nowrap"
              >
                <Activity className="w-3.5 h-3.5 stroke-[1.5]" />
                <span>{scanningFm ? 'Scanning...' : 'Scan FM'}</span>
              </button>
            </div>

            <div className="flex-1 sm:flex-none flex items-center justify-end gap-2 min-w-0">
              <div className="relative flex-1 sm:w-56">
                <Search className="w-4 h-4 text-[#85858b] stroke-[1.5] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search station or site"
                  className="w-full h-8 pl-8 pr-3 rounded-lg bg-[#19191b] border border-[#ededed]/[0.08] text-[13px] text-[#ededed] placeholder-[#85858b] focus:outline-none focus:border-[#38a3b8]"
                />
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
            {CATEGORIES.map((cat) => {
              const active = selectedCategory === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setSelectedCategory(cat)}
                  className={`h-7 px-2.5 rounded-[6px] text-[12px] font-medium whitespace-nowrap transition-colors duration-150 cursor-pointer ${
                    active
                      ? 'bg-[#232325] text-[#ededed] border border-[#ededed]/[0.14]'
                      : 'bg-transparent text-[#a1a1a6] hover:text-[#ededed] hover:bg-[#19191b] border border-transparent'
                  }`}
                >
                  {cat}
                </button>
              );
            })}
          </div>
        </div>

        {/* Channel directory body */}
        <div
          ref={listScrollRef}
          onScroll={handleChannelListScroll}
          className="flex-1 overflow-y-auto px-4 md:px-6 py-3 space-y-2.5"
        >
          {selectedCategory === 'FM Networks (HK & PRD)' ? (
            <div className="space-y-2.5">
              {filteredFmNetworks.map((net) => {
                const best = net.best_tx;
                const isNetTuned =
                  isRadioActive &&
                  net.transmitters.some((tx) => tx.frequency_hz === status?.active_freq_hz);

                return (
                  <div
                    key={net.id}
                    className={`p-3.5 rounded-[12px] border transition-colors ${
                      isNetTuned
                        ? 'bg-[#19191b] border-[#38a3b8]/45'
                        : 'bg-[#141415] border-[#ededed]/[0.08]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          {isNetTuned && (
                            <span className="w-2 h-2 rounded-full bg-[#4cc38a] shrink-0" />
                          )}
                          <h3 className="text-[14px] font-medium text-[#ededed]">{net.name}</h3>
                          <span className="text-[11px] text-[#85858b] px-1.5 py-0.5 rounded-[4px] bg-[#19191b] border border-[#ededed]/[0.06]">
                            {net.region} · {net.language}
                          </span>
                        </div>
                        {best && (
                          <p className="text-[12px] text-[#85858b] mt-0.5 font-mono-num">
                            Strongest: {best.site} ({best.frequency_mhz.toFixed(1)} MHz ·{' '}
                            {best.distance_km} km
                            {best.measured_dbfs !== null
                              ? ` · ${best.measured_dbfs} dBFS live`
                              : ` · ~${best.est_strength_pct}% est`}
                            )
                          </p>
                        )}
                      </div>

                      {best && (
                        <div className="flex items-center gap-3 shrink-0">
                          <SignalBars bars={best.signal_bars} active={isNetTuned} />
                          <button
                            type="button"
                            onClick={() => handleSelectFmTransmitter(net, best)}
                            className="h-7 px-3 rounded-[6px] text-[12px] font-medium bg-[#232325] hover:bg-[#2c2c2f] text-[#ededed] border border-[#ededed]/[0.1] cursor-pointer"
                          >
                            Listen {best.frequency_mhz.toFixed(1)}
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Mobile sites toggle (collapsed by default on phones to avoid button clutter) */}
                    {net.transmitters.length > 1 && (
                      <div className="mt-2 md:hidden">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedNetId((prev) => (prev === net.id ? null : net.id))
                          }
                          className="text-[11px] font-medium text-[#38a3b8] cursor-pointer"
                        >
                          {expandedNetId === net.id
                            ? 'Hide transmitter sites'
                            : `All ${net.transmitters.length} transmitter sites ▾`}
                        </button>
                      </div>
                    )}

                    {/* All transmitter sites inside this station */}
                    <div
                      className={`mt-2.5 flex-wrap gap-1.5 ${
                        expandedNetId === net.id ? 'flex' : 'hidden md:flex'
                      }`}
                    >
                      {net.transmitters.map((tx) => {
                        const txActive =
                          isRadioActive && status?.active_freq_hz === tx.frequency_hz;
                        return (
                          <button
                            key={tx.id}
                            type="button"
                            onClick={() => handleSelectFmTransmitter(net, tx)}
                            className={`h-7 px-2.5 rounded-[6px] text-[12px] flex items-center gap-1.5 border transition-colors cursor-pointer ${
                              txActive
                                ? 'bg-[#38a3b8]/15 text-[#38a3b8] border-[#38a3b8]/50'
                                : 'bg-[#0f0f10] text-[#a1a1a6] hover:text-[#ededed] border-[#ededed]/[0.08]'
                            }`}
                            title={`${tx.area} · ${tx.distance_km} km · ${tx.erp_kw} kW`}
                          >
                            <span>{tx.site}</span>
                            <span className="font-mono-num text-[#ededed]">
                              {tx.frequency_mhz.toFixed(1)}
                            </span>
                            {tx.measured_dbfs !== null && (
                              <span className="font-mono-num text-[11px] text-[#85858b]">
                                {tx.measured_dbfs}dB
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-[12px] border border-[#ededed]/[0.08] bg-[#141415] overflow-hidden divide-y divide-[#ededed]/[0.06]">
              {filteredChannels.length === 0 ? (
                <div className="p-8 text-center text-[13px] text-[#85858b]">
                  No channels match that search filter.
                </div>
              ) : (
                filteredChannels.map((ch) => {
                  const isTuned =
                    isRadioActive &&
                    status?.active_freq_hz === ch.frequency_hz &&
                    !ch.web_action;

                  return (
                    <button
                      key={ch.id}
                      type="button"
                      onClick={() => handleSelectChannel(ch)}
                      className={`w-full px-4 py-3 text-left flex items-center justify-between gap-4 transition-colors duration-150 cursor-pointer ${
                        isTuned ? 'bg-[#232325]' : 'hover:bg-[#19191b]'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          {isTuned && (
                            <span className="w-2 h-2 rounded-full bg-[#4cc38a] shrink-0" />
                          )}
                          <span className="text-[14px] font-medium text-[#ededed] truncate">
                            {ch.name}
                          </span>
                          {ch.deemphasis_us === 50 && (
                            <span className="text-[11px] font-mono-num text-[#85858b] px-1.5 py-0.5 rounded-[4px] bg-[#19191b] border border-[#ededed]/[0.06] shrink-0">
                              50 µs
                            </span>
                          )}
                        </div>
                        <p className="text-[12px] text-[#85858b] truncate mt-0.5">{ch.notes}</p>
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        <span className="hidden sm:inline text-[11px] font-mono-num text-[#a1a1a6] w-12 text-center py-0.5 rounded-[4px] bg-[#19191b] border border-[#ededed]/[0.06]">
                          {ch.mode}
                        </span>
                        <span className="hidden lg:inline text-[12px] font-mono-num text-[#85858b] w-16 text-right">
                          {ch.bandwidth_hz >= 1000
                            ? `${ch.bandwidth_hz / 1000} kHz`
                            : `${ch.bandwidth_hz} Hz`}
                        </span>
                        <span className="text-[13px] font-mono-num font-medium text-[#ededed] w-24 text-right">
                          {ch.frequency_mhz.toFixed(3)} MHz
                        </span>
                        {ch.web_action ? (
                          <span className="inline-flex items-center gap-1 text-[11px] text-[#38a3b8] w-16 justify-end">
                            <span>Open</span>
                            <ArrowUpRight className="w-4 h-4 stroke-[1.5]" />
                          </span>
                        ) : (
                          <span className="w-12 text-right text-[12px] text-[#38a3b8]">
                            {isTuned ? 'Active' : 'Listen'}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>

      {/* Desktop right sidebar */}
      <aside className="hidden md:flex w-[340px] shrink-0 bg-[#141415] border-l border-[#ededed]/[0.08] flex-col min-h-0">
        {receiverSidebarBody}
      </aside>

      {/* Mobile tuner drawer */}
      {mobileDeckOpen && (
        <div className="md:hidden fixed inset-0 z-[1000] bg-[#0f0f10]/80 flex justify-end">
          <aside className="w-full max-w-sm bg-[#141415] border-l border-[#ededed]/[0.1] flex flex-col h-full">
            <div className="h-12 px-4 border-b border-[#ededed]/[0.08] flex items-center justify-between">
              <span className="text-[14px] font-medium text-[#ededed]">Receiver & Antenna</span>
              <button
                type="button"
                onClick={() => setMobileDeckOpen(false)}
                className="w-8 h-8 rounded-[8px] bg-[#19191b] flex items-center justify-center text-[#ededed]"
              >
                <X className="w-4 h-4 stroke-[1.5]" />
              </button>
            </div>
            {receiverSidebarBody}
          </aside>
        </div>
      )}
    </div>
  );
};
