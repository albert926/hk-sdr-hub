import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Compass,
  Download,
  Image as ImageIcon,
  Maximize2,
  Orbit,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api, getApiBaseUrl } from '../api';
import {
  AptEnhancement,
  HardwareStatus,
  SatelliteCategory,
  SatellitePassesPayload,
  SatellitePassItem,
  SatellitePhotoMeta,
  SatelliteSnapshot,
  WaterfallFrame,
} from '../types';
import { WaterfallCanvas } from './WaterfallCanvas';

interface SatelliteViewProps {
  status: HardwareStatus | null;
  satellite: SatelliteSnapshot;
  waterfallFrame: WaterfallFrame | null;
  onStartSatellite: (params: {
    satellite_id: string;
    frequency_hz?: number;
    protocol?: string;
    enhancement?: AptEnhancement;
    auto_doppler?: boolean;
  }) => Promise<void>;
  onChangeEnhancement: (enh: AptEnhancement) => Promise<void>;
  onSaveCapture: () => Promise<void>;
  onRunDemo: (protocol: 'apt' | 'sstv', enhancement: AptEnhancement) => Promise<void>;
  onDecodeWav: (params: {
    wav_b64: string;
    protocol: 'apt' | 'sstv';
    satellite_name: string;
    enhancement: AptEnhancement;
  }) => Promise<void>;
  onDeletePhoto: (photoId: string) => Promise<void>;
  onListenVoiceSat?: (sat: SatellitePassItem) => void;
  onReleaseDongle: () => void;
  coachNode: React.ReactNode;
}

const ENHANCEMENTS: { id: AptEnhancement; label: string; desc: string }[] = [
  { id: 'msa', label: 'MSA False Color', desc: 'Visible + IR ocean/land/cloud color' },
  { id: 'thermal', label: 'Thermal IR', desc: 'Cloud-top temperature palette' },
  { id: 'raw', label: 'Raw A+B', desc: 'Full dual-channel APT fax' },
  { id: 'visible', label: 'Visible (Ch A)', desc: 'Contrast-stretched monochrome' },
];

function formatCountdown(targetTs: number, nowTs: number): string {
  const diff = Math.max(0, Math.round(targetTs - nowTs));
  if (diff < 60) return `${diff}s`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return `${hrs}h ${remM}m`;
}

function formatClock(ts: number): string {
  try {
    return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '--:--';
  }
}

function formatFullDate(ts: number): string {
  try {
    return new Date(ts * 1000).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function resolvePhotoUrl(url: string): string {
  const base = getApiBaseUrl();
  if (!base || /^https?:\/\//i.test(url)) return url;
  return `${base}${url}`;
}

const SkyPolarPlot: React.FC<{
  satellites: SatellitePassItem[];
  selectedId: string;
  onSelect: (sat: SatellitePassItem) => void;
}> = ({ satellites, selectedId, onSelect }) => {
  const cx = 110;
  const cy = 110;
  const rMax = 88;

  return (
    <div className="flex flex-col items-center">
      <svg viewBox="0 0 220 220" className="w-full max-w-[210px] h-auto select-none">
        {/* Horizon, 30°, 60° elevation rings */}
        <circle cx={cx} cy={cy} r={rMax} fill="rgba(16, 20, 26, 0.7)" stroke="var(--hk-border-strong)" strokeWidth="1" />
        <circle cx={cx} cy={cy} r={rMax * (2 / 3)} fill="none" stroke="var(--hk-border)" strokeWidth="0.75" strokeDasharray="3 3" />
        <circle cx={cx} cy={cy} r={rMax * (1 / 3)} fill="none" stroke="var(--hk-border)" strokeWidth="0.75" strokeDasharray="3 3" />
        <line x1={cx} y1={cy - rMax} x2={cx} y2={cy + rMax} stroke="var(--hk-border)" strokeWidth="0.75" />
        <line x1={cx - rMax} y1={cy} x2={cx + rMax} y2={cy} stroke="var(--hk-border)" strokeWidth="0.75" />

        {/* Cardinal labels */}
        <text x={cx} y={14} textAnchor="middle" fill="var(--hk-text-muted)" fontSize="10" fontWeight="600">N</text>
        <text x={cx} y={214} textAnchor="middle" fill="var(--hk-text-muted)" fontSize="10" fontWeight="600">S</text>
        <text x={208} y={cy + 3.5} textAnchor="middle" fill="var(--hk-text-muted)" fontSize="10" fontWeight="600">E</text>
        <text x={12} y={cy + 3.5} textAnchor="middle" fill="var(--hk-text-muted)" fontSize="10" fontWeight="600">W</text>

        {/* Satellite markers */}
        {satellites.map((sat) => {
          const el = sat.look.el_deg;
          const azRad = (sat.look.az_deg * Math.PI) / 180;
          const clampedEl = Math.max(0, Math.min(90, el));
          const r = el > 0 ? rMax * (1 - clampedEl / 90) : rMax + 4;
          const x = cx + r * Math.sin(azRad);
          const y = cy - r * Math.cos(azRad);
          const isSelected = sat.id === selectedId;
          const isAbove = sat.above_horizon;

          return (
            <g
              key={sat.id}
              onClick={() => onSelect(sat)}
              className="cursor-pointer"
              opacity={isAbove ? 1 : 0.4}
            >
              {isSelected && (
                <circle
                  cx={x}
                  cy={y}
                  r={8}
                  fill="none"
                  stroke={isAbove ? '#4cc38a' : '#38a3b8'}
                  strokeWidth="1.5"
                />
              )}
              <circle
                cx={x}
                cy={y}
                r={isAbove ? 4.5 : 3}
                fill={isAbove ? '#4cc38a' : sat.active_status === 'active' ? '#38a3b8' : '#85858b'}
              />
              {isAbove && (
                <text
                  x={x + 7}
                  y={y + 3}
                  fill="#ededed"
                  fontSize="8.5"
                  fontWeight="600"
                >
                  {sat.name.replace(' (ZARYA)', '')}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="text-[11px] text-[var(--hk-text-muted)] text-center mt-1">
        Green dots are currently above the horizon (0° edge → 90° zenith)
      </div>
    </div>
  );
};

export const SatelliteView: React.FC<SatelliteViewProps> = ({
  status,
  satellite,
  waterfallFrame,
  onStartSatellite,
  onChangeEnhancement,
  onSaveCapture,
  onRunDemo,
  onDecodeWav,
  onDeletePhoto,
  onListenVoiceSat,
  onReleaseDongle,
  coachNode,
}) => {
  const [passes, setPasses] = useState<SatellitePassesPayload | null>(null);
  const [loadingPasses, setLoadingPasses] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<'all' | SatelliteCategory>('all');
  const [autoDoppler, setAutoDoppler] = useState(satellite.auto_doppler ?? true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [wavProtocol, setWavProtocol] = useState<'apt' | 'sstv'>('apt');
  const [lightboxPhoto, setLightboxPhoto] = useState<SatellitePhotoMeta | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadPasses = async (refresh = false) => {
    setLoadingPasses(true);
    try {
      const data = await api.getSatellitePasses(refresh);
      setPasses(data);
    } catch {
      // ignore offline error
    } finally {
      setLoadingPasses(false);
    }
  };

  useEffect(() => {
    void loadPasses(false);
    const id = window.setInterval(() => void loadPasses(false), 30000);
    return () => window.clearInterval(id);
  }, [status?.user_lat, status?.user_lon]);

  const isRunning = status?.mode === 'satellite' && satellite.running;
  const nowTs = passes?.timestamp ?? Date.now() / 1000;
  const selectedSat =
    passes?.satellites.find((s) => s.id === satellite.satellite_id) ?? passes?.satellites[0] ?? null;

  const handleTuneSat = async (sat: SatellitePassItem) => {
    setBusyAction(sat.id);
    setNotice(null);
    try {
      await onStartSatellite({
        satellite_id: sat.id,
        frequency_hz: sat.frequency_hz,
        protocol: sat.protocol,
        enhancement: satellite.enhancement,
        auto_doppler: autoDoppler,
      });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to start satellite receiver');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDemo = async (proto: 'apt' | 'sstv') => {
    setBusyAction(`demo-${proto}`);
    setNotice(null);
    try {
      await onRunDemo(proto, satellite.enhancement);
      setNotice(
        proto === 'apt'
          ? 'Decoded synthetic HK NOAA APT pass through the real 2400 Hz AM + Sync A pipeline.'
          : 'Decoded synthetic ISS Robot36 SSTV pass through the real VIS + frequency discriminator pipeline.'
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Demo decode failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSave = async () => {
    setBusyAction('save');
    setNotice(null);
    try {
      await onSaveCapture();
      setNotice('Saved current live satellite capture to the photo gallery.');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Nothing decoded to save yet');
    } finally {
      setBusyAction(null);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 14 * 1024 * 1024) {
      setNotice('WAV file too large (max 14 MB). Downsample to 11025–20800 Hz mono PCM.');
      return;
    }
    setBusyAction('wav');
    setNotice(`Decoding ${file.name} (${wavProtocol.toUpperCase()})...`);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      const wav_b64 = btoa(binary);
      await onDecodeWav({
        wav_b64,
        protocol: wavProtocol,
        satellite_name: file.name.replace(/\.wav$/i, ''),
        enhancement: satellite.enhancement,
      });
      setNotice(`Decoded ${file.name} and added to your satellite photo gallery.`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'WAV decode failed');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-y-auto lg:overflow-hidden bg-[var(--hk-bg)]">
      {/* Left Sidebar: Satellite Pass Predictor + Sky Polar Radar + Antenna Coach */}
      <aside className="w-full lg:w-[370px] xl:w-[400px] shrink-0 border-b lg:border-b-0 lg:border-r border-[var(--hk-border)] lg:overflow-y-auto p-3.5 space-y-3.5 bg-[var(--hk-surface)]/40">
        {/* Header + TLE Refresh */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Orbit className="w-4 h-4 text-[var(--hk-accent)]" />
            <h2 className="text-[13px] font-semibold tracking-tight text-[var(--hk-text)]">
              Imaging Satellites & Passes
            </h2>
          </div>
          <button
            type="button"
            disabled={loadingPasses}
            onClick={() => void loadPasses(true)}
            className="h-7 px-2.5 rounded-lg border border-[var(--hk-border)] bg-[var(--hk-surface-raised)] text-[11px] font-medium text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            title="Fetch fresh TLE orbital elements from CelesTrak"
          >
            <RefreshCw className={`w-3 h-3 ${loadingPasses ? 'animate-spin' : ''}`} />
            <span>{passes?.tle_source === 'celestrak' ? 'TLE Live' : 'Refresh TLE'}</span>
          </button>
        </div>

        {/* Category filter pills */}
        <div className="flex items-center gap-1 flex-wrap">
          {(
            [
              { id: 'all', label: `All (${passes?.satellites.length ?? 0})` },
              { id: 'weather', label: 'Weather' },
              { id: 'stations', label: 'Stations' },
              { id: 'amateur', label: 'Amateur' },
              { id: 'science', label: 'Science' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setCategoryFilter(tab.id)}
              className={`h-6 px-2.5 rounded-full text-[11px] font-medium cursor-pointer transition-colors ${
                categoryFilter === tab.id
                  ? 'bg-[var(--hk-accent)] text-[#0f0f10] font-semibold'
                  : 'bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Satellite Cards */}
        <div className="space-y-2">
          {(passes?.satellites ?? [])
            .filter((s) => categoryFilter === 'all' || s.category === categoryFilter)
            .map((sat) => {
            const active = isRunning && satellite.satellite_id === sat.id;
            const nextPass = sat.next_passes[0] ?? null;
            const isAudioSat = sat.protocol === 'voice' || sat.protocol === 'telemetry';
            return (
              <div
                key={sat.id}
                className={`rounded-xl border p-2.5 transition-colors ${
                  active
                    ? 'border-[var(--hk-live)]/60 bg-[var(--hk-live)]/8'
                    : sat.above_horizon
                      ? 'border-[var(--hk-accent)]/50 bg-[var(--hk-surface-raised)]'
                      : 'border-[var(--hk-border)] bg-[var(--hk-surface-raised)]/60 hover:border-[var(--hk-border-strong)]'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[13px] font-semibold text-[var(--hk-text)]">
                        {sat.name}
                      </span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold uppercase bg-[var(--hk-surface)] border border-[var(--hk-border)] text-[var(--hk-accent)]">
                        {sat.protocol}
                      </span>
                      {sat.above_horizon && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase bg-[#4cc38a]/20 text-[#4cc38a]">
                          OVERHEAD {sat.look.el_deg.toFixed(0)}°
                        </span>
                      )}
                      {!sat.above_horizon && sat.active_status === 'active' && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-[#38a3b8]/15 text-[#38a3b8]">
                          Active
                        </span>
                      )}
                      {!sat.above_horizon && sat.active_status === 'event' && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-[#d99b26]/15 text-[#d99b26]">
                          ARISS
                        </span>
                      )}
                      {sat.active_status === 'legacy' && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-white/5 text-[var(--hk-text-muted)]">
                          Legacy / WAV
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] font-mono text-[var(--hk-text-secondary)] mt-0.5">
                      {(sat.frequency_hz / 1_000_000).toFixed(4)} MHz · Az {sat.look.az_deg.toFixed(0)}° · El{' '}
                      {sat.look.el_deg.toFixed(0)}°
                      {sat.above_horizon && (
                        <span className="text-[var(--hk-accent)]">
                          {' '}
                          · {sat.look.doppler_hz >= 0 ? '+' : ''}
                          {(sat.look.doppler_hz / 1000).toFixed(2)} kHz
                        </span>
                      )}
                    </div>
                    {nextPass && (
                      <div className="text-[11px] text-[var(--hk-text-muted)] mt-0.5">
                        {nextPass.in_progress
                          ? `In pass now · Max ${nextPass.max_el_deg.toFixed(0)}° · LOS ${formatClock(nextPass.los_ts)}`
                          : `Next pass in ${formatCountdown(nextPass.aos_ts, nowTs)} (${formatClock(nextPass.aos_ts)}) · Max ${nextPass.max_el_deg.toFixed(0)}°`}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-col gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void (active
                          ? onReleaseDongle()
                          : isAudioSat && onListenVoiceSat
                            ? onListenVoiceSat(sat)
                            : handleTuneSat(sat))
                      }
                      className={`h-8 px-2.5 rounded-lg text-[11px] font-semibold flex items-center gap-1 shrink-0 cursor-pointer transition-colors disabled:opacity-50 ${
                        active
                          ? 'bg-[#e5484d]/20 border border-[#e5484d]/50 text-[#ff8b8e] hover:bg-[#e5484d]/30'
                          : 'bg-[var(--hk-accent)] text-[#0f0f10] hover:brightness-110'
                      }`}
                    >
                      {active ? (
                        <Pause className="w-3.5 h-3.5" />
                      ) : isAudioSat ? (
                        <Radio className="w-3.5 h-3.5" />
                      ) : (
                        <Play className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {busyAction === sat.id
                          ? '...'
                          : active
                            ? 'Stop'
                            : isAudioSat
                              ? 'Listen'
                              : 'Receive'}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Sky Polar Radar */}
        {passes && passes.satellites.length > 0 && (
          <div className="rounded-xl border border-[var(--hk-border)] bg-[var(--hk-surface-raised)]/60 p-3">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--hk-text)]">
                <Compass className="w-3.5 h-3.5 text-[var(--hk-accent)]" />
                <span>Live Sky Plot</span>
              </div>
              <span className="text-[10px] font-mono text-[var(--hk-text-muted)]">
                {passes.obs_lat.toFixed(2)}°N, {passes.obs_lon.toFixed(2)}°E
              </span>
            </div>
            <SkyPolarPlot
              satellites={passes.satellites}
              selectedId={satellite.satellite_id}
              onSelect={(sat) => void handleTuneSat(sat)}
            />
          </div>
        )}

        {/* Antenna Coach */}
        {coachNode}
      </aside>

      {/* Right Main Area: Live Decoder + Waterfall + Photo Gallery */}
      <section className="flex-1 min-w-0 lg:overflow-y-auto p-3.5 md:p-5 space-y-4">
        {/* Live Telemetry & Controls Strip */}
        <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  className={`w-2 h-2 rounded-full ${
                    isRunning ? 'bg-[#4cc38a]' : 'bg-[var(--hk-text-muted)]'
                  }`}
                />
                <h1 className="text-[15px] font-semibold text-[var(--hk-text)]">
                  {satellite.satellite_name}
                </h1>
                <span className="px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold uppercase bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] text-[var(--hk-accent)]">
                  {satellite.protocol} · {(satellite.frequency_hz / 1_000_000).toFixed(4)} MHz
                </span>
                {satellite.sync_locked && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-[#4cc38a]/15 text-[#4cc38a]">
                    <CheckCircle2 className="w-3 h-3" />
                    Sync Lock
                  </span>
                )}
              </div>
              <p className="text-[12px] text-[var(--hk-text-secondary)] mt-1">
                {notice || satellite.status_note}
              </p>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--hk-text-secondary)] px-2.5 h-8 rounded-lg border border-[var(--hk-border)] bg-[var(--hk-surface-raised)] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoDoppler}
                  onChange={(e) => setAutoDoppler(e.target.checked)}
                  className="accent-[var(--hk-accent)]"
                />
                <span>Auto-Doppler</span>
              </label>

              <button
                type="button"
                disabled={busyAction !== null || satellite.lines_decoded < 4}
                onClick={() => void handleSave()}
                className="h-8 px-3 rounded-lg border border-[var(--hk-border-strong)] bg-[var(--hk-surface-raised)] text-[12px] font-medium text-[var(--hk-text)] hover:bg-white/10 flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
              >
                <Save className="w-3.5 h-3.5" />
                <span>Save Photo</span>
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleDemo('apt')}
                className="h-8 px-3 rounded-lg bg-[var(--hk-surface-raised)] border border-[var(--hk-accent)]/40 text-[12px] font-medium text-[var(--hk-accent)] hover:bg-[var(--hk-accent)]/15 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                title="Synthesize and decode a real Hong Kong NOAA APT pass"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{busyAction === 'demo-apt' ? 'Decoding...' : 'Demo APT'}</span>
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleDemo('sstv')}
                className="h-8 px-3 rounded-lg bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] text-[12px] font-medium text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                title="Synthesize and decode an ISS Robot36 SSTV color photo"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>{busyAction === 'demo-sstv' ? 'Decoding...' : 'Demo SSTV'}</span>
              </button>

              <div className="inline-flex items-center rounded-lg border border-[var(--hk-border)] bg-[var(--hk-surface-raised)] overflow-hidden h-8">
                <select
                  value={wavProtocol}
                  onChange={(e) => setWavProtocol(e.target.value as 'apt' | 'sstv')}
                  className="bg-transparent text-[11px] font-mono text-[var(--hk-text-secondary)] px-2 h-full border-r border-[var(--hk-border)] outline-none"
                  aria-label="WAV decoder protocol"
                >
                  <option value="apt" className="bg-[#18181b]">APT</option>
                  <option value="sstv" className="bg-[#18181b]">SSTV</option>
                </select>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => fileInputRef.current?.click()}
                  className="px-2.5 h-full text-[12px] font-medium text-[var(--hk-text)] hover:bg-white/10 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{busyAction === 'wav' ? 'Decoding...' : 'Decode WAV'}</span>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".wav,audio/wav"
                  onChange={(e) => void handleFileChange(e)}
                  className="hidden"
                />
              </div>
            </div>
          </div>

          {/* Numeric telemetry counters */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-1">
            <div className="rounded-xl bg-[var(--hk-surface-raised)]/80 border border-[var(--hk-border)] px-3 py-2">
              <div className="text-[10px] uppercase tracking-wide text-[var(--hk-text-muted)]">Signal / SNR</div>
              <div className="text-[13px] font-mono font-semibold text-[var(--hk-text)] mt-0.5">
                {satellite.signal_db.toFixed(1)} dB · +{satellite.snr_db.toFixed(1)}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--hk-surface-raised)]/80 border border-[var(--hk-border)] px-3 py-2">
              <div className="text-[10px] uppercase tracking-wide text-[var(--hk-text-muted)]">Decoded Lines</div>
              <div className="text-[13px] font-mono font-semibold text-[var(--hk-text)] mt-0.5">
                {satellite.lines_decoded}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--hk-surface-raised)]/80 border border-[var(--hk-border)] px-3 py-2">
              <div className="text-[10px] uppercase tracking-wide text-[var(--hk-text-muted)]">Sync Score</div>
              <div className="text-[13px] font-mono font-semibold text-[var(--hk-text)] mt-0.5">
                {Math.round(satellite.sync_score * 100)}%
              </div>
            </div>
            <div className="rounded-xl bg-[var(--hk-surface-raised)]/80 border border-[var(--hk-border)] px-3 py-2">
              <div className="text-[10px] uppercase tracking-wide text-[var(--hk-text-muted)]">Doppler Shift</div>
              <div className="text-[13px] font-mono font-semibold text-[var(--hk-text)] mt-0.5">
                {satellite.doppler_hz >= 0 ? '+' : ''}
                {(satellite.doppler_hz / 1000).toFixed(2)} kHz
              </div>
            </div>
            <div className="rounded-xl bg-[var(--hk-surface-raised)]/80 border border-[var(--hk-border)] px-3 py-2">
              <div className="text-[10px] uppercase tracking-wide text-[var(--hk-text-muted)]">LRPT Engine</div>
              <div className="text-[13px] font-mono font-semibold text-[var(--hk-text)] mt-0.5">
                {satellite.satdump_available ? 'SatDump Ready' : 'Native APT/SSTV'}
              </div>
            </div>
          </div>
        </div>

        {/* Live RF Waterfall */}
        <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 overflow-hidden">
          <div className="px-3.5 py-2 border-b border-[var(--hk-border)] flex items-center justify-between">
            <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--hk-text)]">
              <Radio className="w-3.5 h-3.5 text-[var(--hk-accent)]" />
              <span>Live Satellite RF Spectrum & Waterfall</span>
            </div>
            <span className="text-[11px] font-mono text-[var(--hk-text-muted)]">
              {(satellite.frequency_hz / 1_000_000).toFixed(4)} MHz · BW {Math.round(satellite.bandwidth_hz / 1000)} kHz
            </span>
          </div>
          <div className="h-[170px] w-full">
            <WaterfallCanvas
              frame={waterfallFrame}
              activeFreqHz={satellite.frequency_hz}
              bandwidthHz={satellite.bandwidth_hz}
              ecoMode={Boolean(status?.eco_mode)}
              isRadioActive={isRunning}
              onTuneFrequency={(hz: number) => {
                if (selectedSat) {
                  void onStartSatellite({
                    satellite_id: selectedSat.id,
                    frequency_hz: Math.round(hz),
                    protocol: satellite.protocol,
                    enhancement: satellite.enhancement,
                    auto_doppler: false,
                  });
                }
              }}
            />
          </div>
        </div>

        {/* Live Progressive Satellite Image Viewer */}
        <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-[var(--hk-border)] flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--hk-text)]">
              <ImageIcon className="w-3.5 h-3.5 text-[var(--hk-accent)]" />
              <span>Live Decoded Satellite Image</span>
              {satellite.live_preview_w > 0 && (
                <span className="text-[11px] font-mono text-[var(--hk-text-muted)]">
                  {satellite.live_preview_w}×{satellite.live_preview_h} px
                </span>
              )}
            </div>

            {/* Enhancement switcher */}
            <div className="flex items-center gap-1 flex-wrap">
              {ENHANCEMENTS.map((enh) => {
                const active = satellite.enhancement === enh.id;
                return (
                  <button
                    key={enh.id}
                    type="button"
                    onClick={() => void onChangeEnhancement(enh.id)}
                    title={enh.desc}
                    className={`h-7 px-2.5 rounded-lg text-[11px] font-medium cursor-pointer transition-colors ${
                      active
                        ? 'bg-[var(--hk-accent)] text-[#0f0f10] font-semibold'
                        : 'bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)]'
                    }`}
                  >
                    {enh.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="p-4 flex items-center justify-center min-h-[240px] bg-[#090a0d]">
            {satellite.live_preview_b64 ? (
              <img
                src={`data:image/png;base64,${satellite.live_preview_b64}`}
                alt={`${satellite.satellite_name} live decode`}
                className="max-w-full max-h-[520px] rounded-lg border border-white/10 shadow-lg object-contain"
              />
            ) : (
              <div className="text-center max-w-md space-y-3 py-6">
                <Orbit className="w-9 h-9 text-[var(--hk-accent)] mx-auto opacity-80" />
                <div className="text-[14px] font-semibold text-[var(--hk-text)]">
                  Ready to Decode Satellite Imagery
                </div>
                <p className="text-[12px] text-[var(--hk-text-secondary)] leading-relaxed">
                  Pick a satellite on the left to tune your RTL-SDR Blog V4L live during a pass, upload an
                  APT/SSTV <code className="text-[var(--hk-text)]">.wav</code> recording, or run a built-in
                  demo pass to test the full image decoder right now.
                </p>
                <div className="flex items-center justify-center gap-2 pt-1 flex-wrap">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleDemo('apt')}
                    className="h-8 px-3.5 rounded-lg bg-[var(--hk-accent)] text-[#0f0f10] text-[12px] font-semibold cursor-pointer hover:brightness-110"
                  >
                    Run HK APT Demo Pass
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleDemo('sstv')}
                    className="h-8 px-3.5 rounded-lg bg-[var(--hk-surface-raised)] border border-[var(--hk-border-strong)] text-[var(--hk-text)] text-[12px] font-medium cursor-pointer hover:bg-white/10"
                  >
                    Run ISS SSTV Demo
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Saved Satellite Photo Gallery */}
        <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--hk-text)]">
              <Camera className="w-4 h-4 text-[var(--hk-accent)]" />
              <span>Captured Satellite Photos ({satellite.photos.length})</span>
            </div>
          </div>

          {satellite.photos.length === 0 ? (
            <div className="text-[12px] text-[var(--hk-text-muted)] py-6 text-center border border-dashed border-[var(--hk-border)] rounded-xl">
              No satellite photos saved yet. Decoded passes and uploaded WAV images will appear here.
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
              {satellite.photos.map((photo) => {
                const imgSrc = resolvePhotoUrl(photo.image_url);
                return (
                  <div
                    key={photo.id}
                    className="rounded-xl border border-[var(--hk-border)] bg-[var(--hk-surface-raised)]/70 overflow-hidden flex flex-col"
                  >
                    <div
                      onClick={() => setLightboxPhoto(photo)}
                      className="relative aspect-[16/10] bg-[#090a0d] overflow-hidden cursor-pointer group"
                    >
                      <img
                        src={imgSrc}
                        alt={photo.satellite}
                        loading="lazy"
                        className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform"
                      />
                      <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity p-1.5 rounded-lg bg-black/70 text-white">
                        <Maximize2 className="w-3.5 h-3.5" />
                      </div>
                      <span className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-mono uppercase text-[#ededed]">
                        {photo.protocol} · {photo.enhancement}
                      </span>
                    </div>
                    <div className="p-2.5 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[12px] font-semibold text-[var(--hk-text)] truncate">
                          {photo.satellite}
                        </div>
                        <div className="text-[11px] text-[var(--hk-text-muted)] font-mono">
                          {formatFullDate(photo.timestamp)}
                          {photo.width > 0 ? ` · ${photo.width}×${photo.height}` : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <a
                          href={imgSrc}
                          download={`${photo.id}.png`}
                          className="w-7 h-7 rounded-lg bg-[var(--hk-surface)] border border-[var(--hk-border)] text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] flex items-center justify-center"
                          title="Download PNG"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </a>
                        <button
                          type="button"
                          onClick={() => void onDeletePhoto(photo.id)}
                          className="w-7 h-7 rounded-lg bg-[var(--hk-surface)] border border-[var(--hk-border)] text-[var(--hk-text-secondary)] hover:text-[#e5484d] flex items-center justify-center cursor-pointer"
                          title="Delete photo"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Fullscreen Lightbox Modal */}
      {lightboxPhoto && (
        <div
          onClick={() => setLightboxPhoto(null)}
          className="fixed inset-0 z-[1200] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-5xl w-full rounded-2xl border border-[var(--hk-border-strong)] bg-[#111216] overflow-hidden shadow-2xl"
          >
            <div className="px-4 py-3 border-b border-[var(--hk-border)] flex items-center justify-between gap-3">
              <div>
                <div className="text-[14px] font-semibold text-[#ededed]">{lightboxPhoto.satellite}</div>
                <div className="text-[11px] font-mono text-[#a1a1a6]">
                  {lightboxPhoto.protocol.toUpperCase()} · {(lightboxPhoto.frequency_hz / 1_000_000).toFixed(4)} MHz ·{' '}
                  {lightboxPhoto.width}×{lightboxPhoto.height} px · {formatFullDate(lightboxPhoto.timestamp)}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={resolvePhotoUrl(lightboxPhoto.image_url)}
                  download={`${lightboxPhoto.id}.png`}
                  className="h-8 px-3 rounded-lg bg-[var(--hk-accent)] text-[#0f0f10] text-[12px] font-semibold flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download PNG</span>
                </a>
                <button
                  type="button"
                  onClick={() => setLightboxPhoto(null)}
                  className="w-8 h-8 rounded-lg bg-white/10 text-[#ededed] flex items-center justify-center cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="p-4 bg-[#07080a] flex items-center justify-center max-h-[80vh] overflow-auto">
              <img
                src={resolvePhotoUrl(lightboxPhoto.image_url)}
                alt={lightboxPhoto.satellite}
                className="max-w-full max-h-[74vh] object-contain rounded"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
