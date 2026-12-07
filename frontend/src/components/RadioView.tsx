import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Power,
  Radio,
  Search,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { AudioMeta, HardwareStatus, PresetChannel } from '../types';

interface RadioViewProps {
  status: HardwareStatus | null;
  channels: PresetChannel[];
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
  'All',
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

export const RadioView: React.FC<RadioViewProps> = ({
  status,
  channels,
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
  const [selectedCategory, setSelectedCategory] = useState('All');
  const [searchQuery, setSearchQuery] = useState('');

  const activeFreqHz = status?.active_freq_hz ?? 119100000;
  const [freqInputMhz, setFreqInputMhz] = useState((activeFreqHz / 1_000_000).toFixed(3));
  const [demodMode, setDemodMode] = useState(status?.radio_mode || 'AM');
  const [bandwidthHz, setBandwidthHz] = useState(status?.bandwidth_hz || 10000);
  const [squelchDraft, setSquelchDraft] = useState(status?.squelch_db ?? -55);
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

  const filteredChannels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return channels.filter((ch) => {
      if (selectedCategory !== 'All' && ch.category !== selectedCategory) {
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

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden">
      {/* Left: Hong Kong frequency directory */}
      <div className="flex-1 min-w-0 flex flex-col bg-[#0f0f10]">
        <div className="px-6 py-4 border-b border-[#ededed]/[0.08] bg-[#141415] space-y-3 shrink-0">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h1 className="text-[16px] font-medium text-[#ededed]">
                Hong Kong channel directory
              </h1>
              <p className="text-[12px] text-[#a1a1a6] mt-0.5">
                Select any channel to tune the V4L and stream demodulated audio to your browser
              </p>
            </div>
            <div className="relative w-64 shrink-0">
              <Search className="w-4 h-4 text-[#85858b] stroke-[1.5] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search"
                className="w-full h-9 pl-9 pr-3 rounded-[8px] bg-[#19191b] border border-[#ededed]/[0.08] text-[13px] text-[#ededed] placeholder-[#85858b] focus:outline-none focus:border-[#38a3b8]"
              />
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {CATEGORIES.map((cat) => {
              const active = selectedCategory === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setSelectedCategory(cat)}
                  className={`h-7 px-2.5 rounded-[6px] text-[12px] font-medium transition-colors duration-150 cursor-pointer ${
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

        {/* Channel table */}
        <div className="flex-1 overflow-y-auto px-6 py-3">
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
                      <p className="text-[12px] text-[#85858b] truncate mt-0.5">
                        {ch.notes}
                      </p>
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-[11px] font-mono-num text-[#a1a1a6] w-12 text-center py-0.5 rounded-[4px] bg-[#19191b] border border-[#ededed]/[0.06]">
                        {ch.mode}
                      </span>
                      <span className="text-[12px] font-mono-num text-[#85858b] w-16 text-right">
                        {ch.bandwidth_hz >= 1000
                          ? `${ch.bandwidth_hz / 1000} kHz`
                          : `${ch.bandwidth_hz} Hz`}
                      </span>
                      <span className="text-[13px] font-mono-num font-medium text-[#ededed] w-24 text-right">
                        {ch.frequency_mhz.toFixed(3)} MHz
                      </span>
                      {ch.web_action ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-[#38a3b8] w-16 justify-end">
                          <span>Open map</span>
                          <ArrowUpRight className="w-3.5 h-3.5 stroke-[1.5]" />
                        </span>
                      ) : (
                        <span className="w-16 text-right text-[12px] text-[#38a3b8]">
                          {isTuned ? 'Active' : 'Listen'}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Right inspector: Active Receiver + Audio Deck + Docked Antenna Coach */}
      <aside className="w-[340px] shrink-0 bg-[#141415] border-l border-[#ededed]/[0.08] flex flex-col min-h-0">
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Radio
              className={`w-4 h-4 stroke-[1.5] shrink-0 ${
                isRadioActive ? 'text-[#4cc38a]' : 'text-[#85858b]'
              }`}
            />
            <h2 className="text-[14px] font-medium text-[#ededed] truncate">
              Active receiver
            </h2>
          </div>
          <span className="text-[11px] font-mono-num text-[#85858b]">
            {isRadioActive && audioConnected ? '48 kHz PCM' : 'Standby'}
          </span>
        </div>

        {/* Tuned frequency readout & manual tune */}
        <form
          onSubmit={handleManualTune}
          className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-3"
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[12px] text-[#a1a1a6] truncate">
              {status?.active_preset_name || 'Manual frequency'}
            </span>
            <span className="text-[11px] font-mono-num text-[#85858b] shrink-0">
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
                className="w-full h-9 pl-3 pr-11 rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[15px] font-medium text-[#ededed] focus:outline-none focus:border-[#38a3b8]"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-mono-num text-[#85858b]">
                MHz
              </span>
            </div>
            <button
              type="submit"
              className="h-9 px-3.5 rounded-[8px] text-[13px] font-medium bg-[#ededed] hover:bg-white text-[#0f0f10] cursor-pointer shrink-0"
            >
              Tune
            </button>
          </div>
          {freqError && <p className="text-[12px] text-[#e5484d]">{freqError}</p>}
        </form>

        {/* Passband audio meter & 24-bar spectrum */}
        <div className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-2.5">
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

          {/* Browser volume & mute */}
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
            <span className="text-[12px] font-mono-num text-[#a1a1a6] w-9 text-right">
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

        {/* Demodulation mode, bandwidth & squelch */}
        <div className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-3">
          <div>
            <div className="text-[12px] text-[#a1a1a6] mb-1.5">Mode</div>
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
            <label htmlFor="bw-select" className="block text-[12px] text-[#a1a1a6] mb-1.5">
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
              className="w-full h-8 px-2.5 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.08] text-[12px] font-mono-num text-[#ededed] focus:outline-none focus:border-[#38a3b8]"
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
            <div className="flex items-center justify-between text-[12px] mb-1.5">
              <label htmlFor="squelch-slider" className="text-[#a1a1a6]">
                Squelch
              </label>
              <span className="font-mono-num text-[#ededed]">
                {squelchDraft <= -80 ? 'Open' : `${squelchDraft.toFixed(0)} dB`}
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

        {/* Dedicated Release for SDR++ CTA */}
        <button
          type="button"
          onClick={onReleaseDongle}
          className="w-full h-9 px-3 rounded-[8px] bg-[#19191b] hover:bg-[#232325] border border-[#ededed]/[0.1] text-[13px] font-medium text-[#ededed] flex items-center justify-center gap-2 cursor-pointer"
        >
          <Power className="w-4 h-4 text-[#85858b] stroke-[1.5]" />
          <span>Release dongle for SDR++</span>
        </button>
        </div>
        {coachNode}
      </aside>
    </div>
  );
};
