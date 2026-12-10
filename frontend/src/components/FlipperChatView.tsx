import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  EyeOff,
  HelpCircle,
  KeyRound,
  Lock,
  MessageSquare,
  Pause,
  Play,
  Radio,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Unlock,
  Waves,
  X,
} from 'lucide-react';
import {
  FlipperChatMessage,
  FlipperChatSnapshot,
  FlipperEncryptionMode,
  HardwareStatus,
  WaterfallFrame,
} from '../types';
import { WaterfallCanvas } from './WaterfallCanvas';

interface FlipperChatViewProps {
  status: HardwareStatus | null;
  chat: FlipperChatSnapshot;
  waterfallFrame: WaterfallFrame | null;
  gainDraft: number;
  onStartChat: (params: {
    frequency_hz: number;
    gain_db?: number;
    long_range?: boolean;
    encryption_mode?: FlipperEncryptionMode;
    secret?: string;
  }) => Promise<void>;
  onUpdateConfig: (params: {
    long_range?: boolean;
    encryption_mode?: FlipperEncryptionMode;
    secret?: string;
  }) => Promise<void>;
  onClearChat: () => Promise<void>;
  onReleaseDongle: () => void;
  onApplyMaxGain: (gainDb: number) => Promise<void>;
  coachNode: React.ReactNode;
}

const RANGE_GAIN_PRESETS = [
  { id: 'close', label: 'Close', gainDb: 24.0, desc: 'Same room (no clip)' },
  { id: 'mid', label: 'Mid', gainDb: 36.0, desc: 'Building / yard' },
  { id: 'long', label: 'Long 49 dB', gainDb: 49.6, desc: 'Max sensitivity' },
];

const FLIPPER_PRESETS = [
  { label: '433.92', sub: 'Default', freqHz: 433_920_000 },
  { label: '433.42', sub: 'Alt EU/Asia', freqHz: 433_420_000 },
  { label: '315.00', sub: 'ISM Low', freqHz: 315_000_000 },
  { label: '868.35', sub: 'EU 868', freqHz: 868_350_000 },
  { label: '915.00', sub: 'US 915', freqHz: 915_000_000 },
];

type MessageFilter = 'all' | 'plaintext' | 'decrypted' | 'locked';

function formatTime(tsSec: number): string {
  if (!tsSec) return '--:--:--';
  const d = new Date(tsSec * 1000);
  return d.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function formatHexBlocks(hex: string): string {
  return hex.replace(/(.{2})/g, '$1 ').trim().toUpperCase();
}

export const FlipperChatView: React.FC<FlipperChatViewProps> = React.memo(({
  status,
  chat,
  waterfallFrame,
  gainDraft,
  onStartChat,
  onUpdateConfig,
  onClearChat,
  onReleaseDongle,
  onApplyMaxGain,
  coachNode,
}) => {
  const activeFreqHz =
    status?.mode === 'chat'
      ? (status.chat_freq_hz ?? chat.frequency_hz ?? 433_920_000)
      : (chat.frequency_hz || 433_920_000);
  const isListening = status?.mode === 'chat' && chat.running;

  const [freqInputMhz, setFreqInputMhz] = useState(() => (activeFreqHz / 1_000_000).toFixed(3));
  const [longRange, setLongRange] = useState<boolean>(chat.long_range ?? true);
  const [encMode, setEncMode] = useState<FlipperEncryptionMode>(chat.encryption_mode || 'none');
  const [secretInput, setSecretInput] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [cryptoError, setCryptoError] = useState<string | null>(null);
  const [cryptoSavedMsg, setCryptoSavedMsg] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [gainBusy, setGainBusy] = useState(false);
  const [filterBusy, setFilterBusy] = useState(false);
  const longRangeLockUntilRef = useRef<number>(0);

  const [subTab, setSubTab] = useState<'feed' | 'packets'>('feed');
  const [msgFilter, setMsgFilter] = useState<MessageFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [showWaterfall, setShowWaterfall] = useState(true);
  const [showHowTo, setShowHowTo] = useState(false);
  const [mobileControlsOpen, setMobileControlsOpen] = useState(false);

  const feedEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setFreqInputMhz((activeFreqHz / 1_000_000).toFixed(3));
  }, [activeFreqHz]);

  useEffect(() => {
    if (Date.now() < longRangeLockUntilRef.current) return;
    setLongRange(chat.long_range);
  }, [chat.long_range]);

  useEffect(() => {
    if (autoScroll && subTab === 'feed') {
      feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [chat.messages.length, autoScroll, subTab]);

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return chat.messages.filter((m) => {
      if (msgFilter !== 'all' && m.status !== msgFilter) return false;
      if (!q) return true;
      return (
        m.sender.toLowerCase().includes(q) ||
        m.text.toLowerCase().includes(q) ||
        m.raw_hex.toLowerCase().includes(q)
      );
    });
  }, [chat.messages, msgFilter, searchQuery]);

  const filteredPackets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return chat.packets;
    return chat.packets.filter(
      (p) => p.hex.toLowerCase().includes(q) || p.ascii.toLowerCase().includes(q)
    );
  }, [chat.packets, searchQuery]);

  const handleTuneFrequency = async (targetHz: number) => {
    const clamped = Math.max(500_000, Math.min(1_766_000_000, Math.round(targetHz)));
    setFreqInputMhz((clamped / 1_000_000).toFixed(3));
    setBusyAction(true);
    try {
      await onStartChat({
        frequency_hz: clamped,
        long_range: longRange,
        encryption_mode: encMode,
        secret: secretInput,
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleCustomTuneSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const mhz = Number(freqInputMhz.trim());
    if (!Number.isFinite(mhz) || mhz < 0.5 || mhz > 1766) return;
    void handleTuneFrequency(Math.round(mhz * 1_000_000));
  };

  const handleToggleLongRange = async () => {
    const next = !longRange;
    longRangeLockUntilRef.current = Date.now() + 2000;
    setLongRange(next);
    setCryptoError(null);
    setFilterBusy(true);
    try {
      await onUpdateConfig({ long_range: next });
    } catch (err) {
      longRangeLockUntilRef.current = 0;
      setLongRange(chat.long_range);
      setCryptoError(err instanceof Error ? err.message : 'Failed to update filter');
    } finally {
      setFilterBusy(false);
    }
  };

  const handleSelectRangePreset = async (preset: (typeof RANGE_GAIN_PRESETS)[number]) => {
    setGainBusy(true);
    setCryptoError(null);
    try {
      if (preset.id === 'long' && !longRange) {
        longRangeLockUntilRef.current = Date.now() + 2000;
        setLongRange(true);
        await onUpdateConfig({ long_range: true }).catch(() => undefined);
      }
      await onApplyMaxGain(preset.gainDb);
    } finally {
      setGainBusy(false);
    }
  };

  const handleApplyCrypto = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setCryptoError(null);
    setCryptoSavedMsg(null);
    setBusyAction(true);
    try {
      await onUpdateConfig({
        encryption_mode: encMode,
        secret: encMode === 'none' ? '' : secretInput,
      });
      setCryptoSavedMsg(
        encMode === 'none'
          ? 'Plaintext / Auto mode active'
          : 'AES-256-GCM key applied & locked history checked'
      );
      window.setTimeout(() => setCryptoSavedMsg(null), 3500);
    } catch (err) {
      setCryptoError(err instanceof Error ? err.message : 'Failed to apply key');
    } finally {
      setBusyAction(false);
    }
  };

  const handleExportLog = () => {
    const lines = chat.messages.map((m) => {
      const freq = `${(m.frequency_hz / 1_000_000).toFixed(3)} MHz`;
      const tag = m.status.toUpperCase();
      return `[${formatTime(m.ts)}] [${tag}] [${freq} | ${m.rssi_db} dBFS | SNR ${m.snr_db} dB] ${m.sender}: ${m.text}`;
    });
    const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flipper-chat-rx-${(activeFreqHz / 1_000_000).toFixed(3)}MHz.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderSidebarSections = () => (
    <div className="space-y-3.5 p-3.5">
      {/* Section 1: Receiver & Frequency Tuner */}
      <section className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Radio className={`w-4 h-4 shrink-0 ${isListening ? 'text-[#4cc38a]' : 'text-[#38a3b8]'}`} />
            <h2 className="text-[13px] font-semibold text-[#ededed] truncate">
              Sub-GHz RX Tuner
            </h2>
          </div>
          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide bg-[#f59e0b]/15 text-[#f59e0b] border border-[#f59e0b]/35 shrink-0">
            RX Only
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 text-[12px]">
          <span className="inline-flex items-center gap-1.5 text-[#a1a1a6]">
            <span
              className={`w-2 h-2 rounded-full ${
                isListening ? 'bg-[#4cc38a]' : 'bg-[#85858b]'
              }`}
            />
            {isListening ? 'Listening live' : 'Standby'}
          </span>
          <span className="font-mono-num font-semibold text-[#ededed]">
            {(activeFreqHz / 1_000_000).toFixed(3)} MHz
          </span>
        </div>

        {/* Preset chips */}
        <div className="grid grid-cols-3 gap-1.5">
          {FLIPPER_PRESETS.map((p) => {
            const active = Math.abs(activeFreqHz - p.freqHz) < 500;
            return (
              <button
                key={p.freqHz}
                type="button"
                disabled={busyAction}
                onClick={() => void handleTuneFrequency(p.freqHz)}
                className={`px-2 py-1.5 rounded-[8px] border text-left transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#38a3b8]/18 border-[#38a3b8]/55 text-[#ededed]'
                    : 'bg-[#19191b] border-[#ededed]/[0.08] text-[#a1a1a6] hover:text-[#ededed] hover:bg-[#232325]'
                }`}
              >
                <div className="text-[11px] font-mono-num font-semibold leading-tight">
                  {p.label}
                </div>
                <div className="text-[10px] text-[#85858b] leading-tight">{p.sub}</div>
              </button>
            );
          })}
        </div>

        {/* Custom MHz frequency input */}
        <form onSubmit={handleCustomTuneSubmit} className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <input
              type="number"
              step="0.005"
              min="0.5"
              max="1766"
              value={freqInputMhz}
              onChange={(e) => setFreqInputMhz(e.target.value)}
              aria-label="Custom Flipper Chat frequency in MHz"
              className="w-full h-8 pl-2.5 pr-10 rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[12px] text-[#ededed]"
            />
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] text-[#85858b]">
              MHz
            </span>
          </div>
          <button
            type="submit"
            disabled={busyAction}
            className="h-8 px-3 rounded-[8px] bg-[#38a3b8] hover:bg-[#47b6cc] text-[#0f0f10] text-[12px] font-semibold cursor-pointer whitespace-nowrap disabled:opacity-60"
          >
            Tune
          </button>
        </form>

        <div className="flex items-center gap-2">
          {isListening ? (
            <button
              type="button"
              onClick={onReleaseDongle}
              className="flex-1 h-8 rounded-[8px] inline-flex items-center justify-center gap-1.5 text-[12px] font-medium bg-[#19191b] hover:bg-[#232325] text-[#ededed] border border-[#ededed]/[0.1] cursor-pointer"
            >
              <Pause className="w-3.5 h-3.5 text-[#a1a1a6]" />
              <span>Pause RX</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void handleTuneFrequency(activeFreqHz)}
              className="flex-1 h-8 rounded-[8px] inline-flex items-center justify-center gap-1.5 text-[12px] font-semibold bg-[#4cc38a] hover:opacity-90 text-[#0f0f10] cursor-pointer disabled:opacity-60"
            >
              <Play className="w-3.5 h-3.5" />
              <span>Start Flipper RX</span>
            </button>
          )}
        </div>
      </section>

      {/* Section 2: Long-Range RF Sensitivity & FEC */}
      <section className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[#4cc38a]" />
            <h2 className="text-[13px] font-semibold text-[#ededed]">Long-Range RF Mode</h2>
          </div>
          <span className="text-[11px] font-mono-num text-[#a1a1a6]">
            {gainDraft.toFixed(1)} dB
          </span>
        </div>

        <button
          type="button"
          disabled={filterBusy}
          onClick={() => void handleToggleLongRange()}
          className={`w-full px-3 py-2 rounded-[9px] border flex items-center justify-between gap-2 text-left transition-colors cursor-pointer disabled:opacity-60 ${
            longRange
              ? 'bg-[#4cc38a]/12 border-[#4cc38a]/40 text-[#ededed]'
              : 'bg-[#19191b] border-[#ededed]/[0.08] text-[#a1a1a6]'
          }`}
        >
          <div className="min-w-0">
            <div className="text-[12px] font-semibold">
              {longRange ? 'Long-Range Filter + Soft-FEC' : 'Wide Crystal Offset Filter'}
            </div>
            <div className="text-[11px] text-[#85858b]">
              {filterBusy
                ? 'Updating filter...'
                : longRange
                  ? '32 kHz narrow IF + 1-bit Chase CRC'
                  : '48 kHz wide IF (tolerant of big drift)'}
            </div>
          </div>
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${
              longRange ? 'bg-[#4cc38a] text-[#0f0f10]' : 'bg-[#232325] text-[#a1a1a6]'
            }`}
          >
            {longRange ? 'ON' : 'WIDE'}
          </span>
        </button>

        <div className="grid grid-cols-3 gap-1.5">
          {RANGE_GAIN_PRESETS.map((preset) => {
            const isSelected = Math.abs(gainDraft - preset.gainDb) <= 2.5;
            return (
              <button
                key={preset.id}
                type="button"
                disabled={gainBusy}
                onClick={() => void handleSelectRangePreset(preset)}
                title={preset.desc}
                className={`px-2 py-1.5 rounded-[8px] border text-center transition-colors cursor-pointer disabled:opacity-60 ${
                  isSelected
                    ? 'bg-[#38a3b8]/20 border-[#38a3b8]/60 text-[#ededed]'
                    : 'bg-[#19191b] border-[#ededed]/[0.08] text-[#a1a1a6] hover:text-[#ededed] hover:bg-[#232325]'
                }`}
              >
                <div className="text-[11px] font-semibold leading-tight">{preset.label}</div>
                <div className="text-[10px] font-mono-num text-[#85858b] leading-tight">
                  {preset.gainDb.toFixed(0)} dB
                </div>
              </button>
            );
          })}
        </div>
        {gainBusy && (
          <div className="text-[11px] text-[#38a3b8]">Applying RF gain to V4L tuner...</div>
        )}
      </section>

      {/* Section 3: esubghz_chat AES-256-GCM Key */}
      <section className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-[#38a3b8]" />
            <h2 className="text-[13px] font-semibold text-[#ededed]">esubghz_chat Key</h2>
          </div>
          {chat.key_configured ? (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono-num font-semibold bg-[#4cc38a]/15 text-[#4cc38a] border border-[#4cc38a]/35">
              GCM #{chat.key_fingerprint}
            </span>
          ) : (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#19191b] text-[#85858b] border border-[#ededed]/[0.08]">
              Plaintext
            </span>
          )}
        </div>

        <div className="grid grid-cols-3 gap-1 p-1 rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.08]">
          {(
            [
              { id: 'none', label: 'Plaintext' },
              { id: 'password', label: 'Password' },
              { id: 'hex', label: 'Hex 256' },
            ] as { id: FlipperEncryptionMode; label: string }[]
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => {
                setEncMode(opt.id);
                setCryptoError(null);
              }}
              className={`h-7 rounded-[6px] text-[11px] font-medium cursor-pointer transition-colors ${
                encMode === opt.id
                  ? 'bg-[#232325] text-[#ededed]'
                  : 'text-[#85858b] hover:text-[#ededed]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {encMode !== 'none' && (
          <form onSubmit={(e) => void handleApplyCrypto(e)} className="space-y-2">
            <div className="relative">
              <input
                type={showSecret ? 'text' : 'password'}
                value={secretInput}
                onChange={(e) => setSecretInput(e.target.value)}
                placeholder={
                  encMode === 'password'
                    ? 'Enter esubghz_chat password...'
                    : '64 hex chars (AES-256 key)...'
                }
                aria-label="Encryption secret"
                className="w-full h-8 pl-2.5 pr-8 rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.1] text-[12px] font-mono-num text-[#ededed]"
              />
              <button
                type="button"
                onClick={() => setShowSecret((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[#85858b] hover:text-[#ededed] cursor-pointer"
                aria-label={showSecret ? 'Hide key' : 'Show key'}
              >
                {showSecret ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
              </button>
            </div>
            <button
              type="submit"
              disabled={busyAction}
              className="w-full h-8 rounded-[8px] bg-[#38a3b8] hover:bg-[#47b6cc] text-[#0f0f10] text-[12px] font-semibold cursor-pointer disabled:opacity-60"
            >
              Apply Key &amp; Unlock History
            </button>
          </form>
        )}

        {encMode === 'none' && chat.key_configured && (
          <button
            type="button"
            disabled={busyAction}
            onClick={() => void handleApplyCrypto()}
            className="w-full h-8 rounded-[8px] bg-[#19191b] hover:bg-[#232325] border border-[#ededed]/[0.1] text-[12px] font-medium text-[#ededed] cursor-pointer"
          >
            Disable Key (Plaintext Only)
          </button>
        )}

        {cryptoError && <div className="text-[11px] text-[#e5484d]">{cryptoError}</div>}
        {cryptoSavedMsg && <div className="text-[11px] text-[#4cc38a]">{cryptoSavedMsg}</div>}
      </section>

      {/* Section 4: RF Telemetry & Antenna Coach */}
      <section className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13px] font-semibold text-[#ededed]">RF Link Telemetry</span>
          <span className="text-[11px] font-mono-num text-[#85858b]">
            Floor {chat.stats.noise_floor_db.toFixed(0)} dBFS
          </span>
        </div>

        <div className="grid grid-cols-3 gap-1.5 text-center">
          <div className="rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] p-2">
            <div className="text-[10px] text-[#85858b]">Packets</div>
            <div className="text-[13px] font-mono-num font-semibold text-[#ededed]">
              {chat.stats.packets_rx}
            </div>
          </div>
          <div className="rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] p-2">
            <div className="text-[10px] text-[#85858b]">Soft-FEC</div>
            <div className="text-[13px] font-mono-num font-semibold text-[#4cc38a]">
              {chat.stats.fec_recovered}
            </div>
          </div>
          <div className="rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] p-2">
            <div className="text-[10px] text-[#85858b]">Last SNR</div>
            <div className="text-[13px] font-mono-num font-semibold text-[#38a3b8]">
              {chat.stats.last_snr_db !== null ? `${chat.stats.last_snr_db} dB` : '--'}
            </div>
          </div>
          <div className="rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] p-2">
            <div className="text-[10px] text-[#85858b]">Last RSSI</div>
            <div className="text-[12px] font-mono-num font-semibold text-[#ededed]">
              {chat.stats.last_rssi_db !== null ? `${chat.stats.last_rssi_db}` : '--'}
            </div>
          </div>
          <div className="rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] p-2">
            <div className="text-[10px] text-[#85858b]">CFO (Hz)</div>
            <div className="text-[12px] font-mono-num font-semibold text-[#ededed]">
              {chat.stats.last_cfo_hz !== null
                ? `${chat.stats.last_cfo_hz > 0 ? '+' : ''}${Math.round(chat.stats.last_cfo_hz)}`
                : '--'}
            </div>
          </div>
          <div className="rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] p-2">
            <div className="text-[10px] text-[#85858b]">Locked</div>
            <div className="text-[12px] font-mono-num font-semibold text-[#f59e0b]">
              {chat.stats.locked_count}
            </div>
          </div>
        </div>
      </section>

      <div className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] p-3">
        {coachNode}
      </div>

      {/* Collapsible Flipper Zero Quick-Start Guide */}
      <section className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] overflow-hidden">
        <button
          type="button"
          onClick={() => setShowHowTo((v) => !v)}
          className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-[12px] font-medium text-[#ededed] hover:bg-[#19191b] cursor-pointer"
        >
          <span className="inline-flex items-center gap-2">
            <HelpCircle className="w-3.5 h-3.5 text-[#38a3b8]" />
            <span>Flipper Zero Setup Guide</span>
          </span>
          {showHowTo ? <ChevronUp className="w-4 h-4 text-[#85858b]" /> : <ChevronDown className="w-4 h-4 text-[#85858b]" />}
        </button>
        {showHowTo && (
          <div className="px-3.5 pb-3 pt-1 text-[11px] text-[#a1a1a6] space-y-1.5 border-t border-[#ededed]/[0.06]">
            <p>
              <strong className="text-[#ededed]">1. ESubGhz Chat app:</strong> Open{' '}
              <span className="font-mono-num text-[#ededed]">Apps → Sub-GHz → ESubGhz Chat</span>,
              enter <span className="font-mono-num text-[#38a3b8]">{activeFreqHz}</span> Hz, and pick
              either No Encryption or Password.
            </p>
            <p>
              <strong className="text-[#ededed]">2. Stock Firmware CLI:</strong> Run{' '}
              <span className="font-mono-num text-[#38a3b8]">subghz chat {activeFreqHz}</span> over
              qFlipper / USB serial.
            </p>
            <p className="text-[#85858b]">
              Modulation: CC1101 GFSK 9.993 kbaud · Dev ±19.04 kHz · Sync 0x464C464C · Receive-only.
            </p>
          </div>
        )}
      </section>
    </div>
  );

  const renderMessageBubble = (m: FlipperChatMessage) => {
    const isLocked = m.status === 'locked';
    const isDecrypted = m.status === 'decrypted';
    return (
      <article
        key={m.id}
        className={`rounded-[12px] border p-3.5 space-y-2 transition-colors ${
          isLocked
            ? 'bg-[#141415] border-[#f59e0b]/30'
            : isDecrypted
              ? 'bg-[#141415] border-[#4cc38a]/30'
              : 'bg-[#141415] border-[#ededed]/[0.09]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[13px] font-semibold text-[#ededed] truncate">{m.sender}</span>
            {isDecrypted && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#4cc38a]/15 text-[#4cc38a] border border-[#4cc38a]/35">
                <ShieldCheck className="w-3 h-3" />
                AES-256-GCM
              </span>
            )}
            {m.status === 'plaintext' && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#38a3b8]/15 text-[#38a3b8] border border-[#38a3b8]/30">
                <Unlock className="w-3 h-3" />
                Plaintext
              </span>
            )}
            {isLocked && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#f59e0b]/15 text-[#f59e0b] border border-[#f59e0b]/35">
                <Lock className="w-3 h-3" />
                Locked
              </span>
            )}
            {m.replay_warning && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#e5484d]/15 text-[#e5484d] border border-[#e5484d]/35">
                <AlertTriangle className="w-3 h-3" />
                Replay Counter
              </span>
            )}
            {m.fec_recovered && (
              <span className="px-1.5 py-0.5 rounded text-[10px] font-mono-num bg-[#4cc38a]/12 text-[#4cc38a] border border-[#4cc38a]/30">
                1-bit FEC
              </span>
            )}
          </div>
          <span className="text-[11px] font-mono-num text-[#85858b] shrink-0">
            {formatTime(m.ts)}
          </span>
        </div>

        <p
          className={`text-[14px] leading-relaxed break-words ${
            isLocked ? 'text-[#a1a1a6] italic' : 'text-[#ededed]'
          }`}
        >
          {m.text}
        </p>

        {isLocked && (
          <div className="rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] px-2.5 py-1.5 font-mono-num text-[11px] text-[#85858b] break-all">
            HEX: {formatHexBlocks(m.raw_hex)}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] font-mono-num text-[#85858b]">
          <span>{(m.frequency_hz / 1_000_000).toFixed(3)} MHz</span>
          <span>·</span>
          <span>RSSI {m.rssi_db} dBFS</span>
          <span>·</span>
          <span>SNR {m.snr_db} dB</span>
          <span>·</span>
          <span>
            CFO {m.cfo_hz >= 0 ? '+' : ''}
            {Math.round(m.cfo_hz)} Hz
          </span>
          {m.packet_count > 1 && (
            <>
              <span>·</span>
              <span>{m.packet_count} pkts</span>
            </>
          )}
          {m.run_id && (
            <>
              <span>·</span>
              <span>
                Run {m.run_id.slice(0, 6)} #{m.counter ?? 0}
              </span>
            </>
          )}
        </div>
      </article>
    );
  };

  return (
    <div className="flex-1 min-h-0 flex relative overflow-hidden bg-[#0f0f10]">
      {/* Desktop Left Sidebar */}
      <aside className="hidden lg:block w-[330px] xl:w-[350px] shrink-0 border-r border-[#ededed]/[0.08] overflow-y-auto bg-[#0f0f10]">
        {renderSidebarSections()}
      </aside>

      {/* Mobile Slide-Over Controls Drawer */}
      {mobileControlsOpen && (
        <div className="lg:hidden fixed inset-0 z-[1050] flex">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs"
            onClick={() => setMobileControlsOpen(false)}
          />
          <aside className="relative z-10 w-[min(340px,88vw)] h-full bg-[#0f0f10] border-r border-[#ededed]/[0.1] overflow-y-auto">
            <div className="sticky top-0 z-10 h-12 px-3.5 bg-[#141415] border-b border-[#ededed]/[0.08] flex items-center justify-between">
              <span className="text-[13px] font-semibold text-[#ededed]">
                Flipper Chat RX Controls
              </span>
              <button
                type="button"
                onClick={() => setMobileControlsOpen(false)}
                className="w-8 h-8 rounded-lg flex items-center justify-center text-[#a1a1a6] hover:text-[#ededed] cursor-pointer"
                aria-label="Close controls"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {renderSidebarSections()}
          </aside>
        </div>
      )}

      {/* Main Right Pane: Waterfall + Receive-Only Chat Box */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        {/* Mobile compact bar */}
        <div className="lg:hidden shrink-0 px-3 py-2 bg-[#141415] border-b border-[#ededed]/[0.08] flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setMobileControlsOpen(true)}
            className="h-8 px-3 rounded-[8px] bg-[#19191b] border border-[#ededed]/[0.1] text-[12px] font-medium text-[#ededed] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-[#38a3b8]" />
            <span>Tuner &amp; Key</span>
          </button>
          <div className="flex items-center gap-2 text-[12px] font-mono-num">
            <span className={isListening ? 'text-[#4cc38a]' : 'text-[#85858b]'}>
              {(activeFreqHz / 1_000_000).toFixed(3)} MHz
            </span>
            <span className="px-1.5 py-0.5 rounded bg-[#f59e0b]/15 text-[#f59e0b] text-[10px] font-semibold">
              RX ONLY
            </span>
          </div>
        </div>

        {/* Collapsible Live RF Waterfall */}
        {showWaterfall && (
          <WaterfallCanvas
            frame={status?.mode === 'chat' ? waterfallFrame : null}
            activeFreqHz={activeFreqHz}
            bandwidthHz={longRange ? 64_000 : 96_000}
            ecoMode={false}
            isRadioActive={isListening}
            onTuneFrequency={(hz) => void handleTuneFrequency(hz)}
          />
        )}

        {/* Chat Box Header & Filter Bar */}
        <div className="shrink-0 px-3 md:px-5 py-2.5 bg-[#141415] border-b border-[#ededed]/[0.08] flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="inline-flex p-0.5 rounded-[9px] bg-[#0f0f10] border border-[#ededed]/[0.08]">
              <button
                type="button"
                onClick={() => setSubTab('feed')}
                className={`h-7 px-2.5 rounded-[7px] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer ${
                  subTab === 'feed' ? 'bg-[#232325] text-[#ededed]' : 'text-[#85858b] hover:text-[#ededed]'
                }`}
              >
                <MessageSquare className="w-3.5 h-3.5 text-[#38a3b8]" />
                <span>Chat Feed ({chat.messages.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setSubTab('packets')}
                className={`h-7 px-2.5 rounded-[7px] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer ${
                  subTab === 'packets' ? 'bg-[#232325] text-[#ededed]' : 'text-[#85858b] hover:text-[#ededed]'
                }`}
              >
                <Waves className="w-3.5 h-3.5 text-[#4cc38a]" />
                <span>Raw Packets ({chat.packets.length})</span>
              </button>
            </div>

            {subTab === 'feed' && (
              <div className="hidden sm:flex items-center gap-1">
                {(['all', 'plaintext', 'decrypted', 'locked'] as MessageFilter[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setMsgFilter(f)}
                    className={`h-7 px-2 rounded-[7px] text-[11px] font-medium capitalize cursor-pointer ${
                      msgFilter === f
                        ? 'bg-[#38a3b8]/18 text-[#38a3b8] border border-[#38a3b8]/40'
                        : 'text-[#85858b] hover:text-[#ededed] border border-transparent'
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#85858b] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter text or hex..."
                aria-label="Filter Flipper chat"
                className="h-7 w-36 sm:w-44 pl-7 pr-2 rounded-[7px] bg-[#0f0f10] border border-[#ededed]/[0.08] text-[11px] text-[#ededed]"
              />
            </div>

            <button
              type="button"
              onClick={() => setShowWaterfall((v) => !v)}
              title="Toggle RF spectrum & waterfall"
              className={`h-7 px-2 rounded-[7px] text-[11px] font-medium border cursor-pointer ${
                showWaterfall
                  ? 'bg-[#19191b] text-[#ededed] border-[#ededed]/[0.12]'
                  : 'bg-[#0f0f10] text-[#85858b] border-[#ededed]/[0.08]'
              }`}
            >
              Waterfall
            </button>

            <button
              type="button"
              onClick={() => setAutoScroll((v) => !v)}
              className={`h-7 px-2 rounded-[7px] text-[11px] font-medium border cursor-pointer ${
                autoScroll
                  ? 'bg-[#4cc38a]/12 text-[#4cc38a] border-[#4cc38a]/35'
                  : 'bg-[#0f0f10] text-[#85858b] border-[#ededed]/[0.08]'
              }`}
            >
              Auto-scroll
            </button>

            <button
              type="button"
              disabled={chat.messages.length === 0}
              onClick={handleExportLog}
              title="Export received chat log"
              className="h-7 px-2 rounded-[7px] bg-[#19191b] hover:bg-[#232325] text-[#ededed] border border-[#ededed]/[0.08] text-[11px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
            >
              <Download className="w-3 h-3" />
              <span className="hidden sm:inline">Export</span>
            </button>

            <button
              type="button"
              disabled={chat.messages.length === 0 && chat.packets.length === 0}
              onClick={() => void onClearChat()}
              title="Clear received history"
              className="h-7 px-2 rounded-[7px] bg-[#19191b] hover:bg-[#e5484d]/15 text-[#a1a1a6] hover:text-[#e5484d] border border-[#ededed]/[0.08] text-[11px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
            >
              <Trash2 className="w-3 h-3" />
              <span className="hidden sm:inline">Clear</span>
            </button>
          </div>
        </div>

        {/* Scrollable Chat Feed / Raw Packet Table */}
        <div className="flex-1 min-h-0 overflow-y-auto p-3 md:p-5 space-y-2.5">
          {subTab === 'feed' ? (
            filteredMessages.length > 0 ? (
              <>
                {filteredMessages.map(renderMessageBubble)}
                <div ref={feedEndRef} />
              </>
            ) : (
              <div className="h-full min-h-[260px] flex items-center justify-center">
                <div className="max-w-md w-full rounded-[14px] bg-[#141415] border border-[#ededed]/[0.08] p-6 text-center space-y-3">
                  <div className="w-11 h-11 mx-auto rounded-full bg-[#38a3b8]/15 border border-[#38a3b8]/35 flex items-center justify-center text-[#38a3b8]">
                    <MessageSquare className="w-5 h-5" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="text-[15px] font-semibold text-[#ededed]">
                      {isListening
                        ? `Monitoring ${(activeFreqHz / 1_000_000).toFixed(3)} MHz (RX-Only)`
                        : 'Flipper Zero Sub-GHz Chat Receiver'}
                    </h3>
                    <p className="text-[12px] text-[#a1a1a6] leading-relaxed">
                      Passively decodes <span className="text-[#ededed]">esubghz_chat</span>{' '}
                      (plaintext &amp; AES-256-GCM) and stock Flipper CLI{' '}
                      <span className="font-mono-num text-[#ededed]">subghz chat</span> frames using
                      a 32 kHz long-range GFSK matched filter + 1-bit Chase CRC recovery.
                    </p>
                  </div>
                  <div className="text-[11px] font-mono-num text-[#85858b]">
                    CC1101 GFSK 9.993 kbaud · Dev ±19.04 kHz · Sync 0x464C464C
                  </div>
                  {!isListening && (
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={() => void handleTuneFrequency(activeFreqHz)}
                      className="h-9 px-4 rounded-[9px] bg-[#4cc38a] hover:opacity-90 text-[#0f0f10] text-[13px] font-semibold inline-flex items-center gap-2 cursor-pointer"
                    >
                      <Play className="w-4 h-4" />
                      <span>Start Listening on {(activeFreqHz / 1_000_000).toFixed(2)} MHz</span>
                    </button>
                  )}
                </div>
              </div>
            )
          ) : filteredPackets.length > 0 ? (
            <div className="space-y-2">
              {filteredPackets.map((pkt) => (
                <div
                  key={pkt.id}
                  className="rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08] p-3 space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-num">
                    <div className="flex items-center gap-2">
                      <span className="text-[#ededed] font-semibold">#{pkt.id}</span>
                      <span className="text-[#85858b]">{formatTime(pkt.ts)}</span>
                      <span className="inline-flex items-center gap-1 text-[#4cc38a]">
                        <CheckCircle2 className="w-3 h-3" />
                        CRC OK ({pkt.length} B)
                      </span>
                      {pkt.fec_recovered && (
                        <span className="px-1.5 py-0.5 rounded bg-[#4cc38a]/15 text-[#4cc38a]">
                          1-bit FEC
                        </span>
                      )}
                    </div>
                    <div className="text-[#a1a1a6]">
                      RSSI {pkt.rssi_db} dBFS · SNR {pkt.snr_db} dB · CFO{' '}
                      {pkt.cfo_hz >= 0 ? '+' : ''}
                      {Math.round(pkt.cfo_hz)} Hz
                    </div>
                  </div>
                  <div className="text-[12px] font-mono-num text-[#38a3b8] break-all">
                    {formatHexBlocks(pkt.hex)}
                  </div>
                  <div className="text-[11px] font-mono-num text-[#85858b] truncate">
                    ASCII: {pkt.ascii}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="h-full min-h-[200px] flex items-center justify-center text-[13px] text-[#85858b]">
              No CC1101 chat packets decoded yet.
            </div>
          )}
        </div>

        {/* Locked Receive-Only Footer Bar */}
        <footer className="shrink-0 px-3 md:px-5 py-2.5 bg-[#141415] border-t border-[#ededed]/[0.08]">
          <div className="h-10 px-3 rounded-[10px] bg-[#0f0f10] border border-[#ededed]/[0.08] flex items-center justify-between gap-3 text-[12px] text-[#85858b]">
            <div className="flex items-center gap-2 min-w-0">
              <Lock className="w-3.5 h-3.5 text-[#f59e0b] shrink-0" />
              <span className="truncate">
                Receive-only chat box — RTL-SDR Blog V4L hardware cannot transmit. Monitoring{' '}
                <span className="font-mono-num text-[#ededed]">
                  {(activeFreqHz / 1_000_000).toFixed(3)} MHz
                </span>{' '}
                for Flipper Zero Sub-GHz Chat.
              </span>
            </div>
            <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide bg-[#f59e0b]/12 text-[#f59e0b] border border-[#f59e0b]/30 shrink-0">
              TX Disabled
            </span>
          </div>
        </footer>
      </div>
    </div>
  );
});
