import React, { useState } from 'react';
import { Pause, Play, Radar, Radio, Trash2 } from 'lucide-react';
import { HardwareStatus, ScannerBandPreset, ScannerHit, ScannerSnapshot } from '../types';

interface BandScannerViewProps {
  status: HardwareStatus | null;
  scanner: ScannerSnapshot;
  onStartScan: (params: {
    band_id?: string;
    start_hz?: number;
    end_hz?: number;
    threshold_db?: number;
  }) => Promise<void>;
  onClearHits: () => Promise<void>;
  onStopScan: () => void;
  onTuneHitInRadio: (hit: ScannerHit) => void;
  coachNode: React.ReactNode;
}

export const BandScannerView: React.FC<BandScannerViewProps> = ({
  status,
  scanner,
  onStartScan,
  onClearHits,
  onStopScan,
  onTuneHitInRadio,
  coachNode,
}) => {
  const [thresholdDb, setThresholdDb] = useState<number>(scanner.threshold_db || 10);
  const [customStartMhz, setCustomStartMhz] = useState<string>('433.0');
  const [customEndMhz, setCustomEndMhz] = useState<string>('435.0');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isRunning = status?.mode === 'scanner' && scanner.running;

  const startBand = async (band: ScannerBandPreset) => {
    setBusy(true);
    setError(null);
    try {
      await onStartScan({
        band_id: band.id,
        threshold_db: thresholdDb,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start band scan');
    } finally {
      setBusy(false);
    }
  };

  const startCustom = async () => {
    const s = parseFloat(customStartMhz);
    const e = parseFloat(customEndMhz);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) {
      setError('Enter valid start/end frequencies in MHz (End > Start).');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onStartScan({
        band_id: 'custom',
        start_hz: Math.round(s * 1_000_000),
        end_hz: Math.round(e * 1_000_000),
        threshold_db: thresholdDb,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start custom scan');
    } finally {
      setBusy(false);
    }
  };

  // Build SVG spectrum polyline
  const bins = scanner.spectrum || [];
  const minDb = -95;
  const maxDb = -15;
  const svgW = 800;
  const svgH = 190;
  const points = bins
    .map((db, idx) => {
      const x = (idx / Math.max(1, bins.length - 1)) * svgW;
      const clamped = Math.max(minDb, Math.min(maxDb, db));
      const y = svgH - ((clamped - minDb) / (maxDb - minDb)) * (svgH - 20) - 10;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const threshDb = scanner.noise_floor_db + thresholdDb;
  const threshY =
    svgH -
    ((Math.max(minDb, Math.min(maxDb, threshDb)) - minDb) / (maxDb - minDb)) * (svgH - 20) -
    10;

  return (
    <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-y-auto lg:overflow-hidden bg-[var(--hk-bg)]">
      {/* Left Sidebar: HK Preset Bands + Custom Sweep + Antenna Coach */}
      <aside className="w-full lg:w-[360px] shrink-0 border-b lg:border-b-0 lg:border-r border-[var(--hk-border)] lg:overflow-y-auto p-3.5 space-y-3.5 bg-[var(--hk-surface)]/40">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Radar className="w-4 h-4 text-[var(--hk-accent)]" />
            <h2 className="text-[13px] font-semibold text-[var(--hk-text)]">Band Scanner</h2>
          </div>
          {isRunning && (
            <button
              type="button"
              onClick={onStopScan}
              className="h-7 px-2.5 rounded-lg bg-[#e5484d]/20 border border-[#e5484d]/50 text-[#ff8b8e] text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
            >
              <Pause className="w-3 h-3" />
              <span>Stop</span>
            </button>
          )}
        </div>

        {/* Threshold control */}
        <div className="rounded-xl border border-[var(--hk-border)] bg-[var(--hk-surface-raised)]/60 p-3 space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[var(--hk-text-secondary)] font-medium">Peak Threshold above Noise</span>
            <span className="font-mono font-semibold text-[var(--hk-accent)]">+{thresholdDb.toFixed(0)} dB</span>
          </div>
          <input
            type="range"
            min={4}
            max={25}
            step={1}
            value={thresholdDb}
            onChange={(e) => setThresholdDb(Number(e.target.value))}
            className="w-full accent-[var(--hk-accent)]"
          />
        </div>

        {/* Preset Bands */}
        <div className="space-y-2">
          {scanner.bands.map((band) => {
            const active = isRunning && scanner.band_id === band.id;
            return (
              <div
                key={band.id}
                className={`rounded-xl border p-2.5 transition-colors ${
                  active
                    ? 'border-[var(--hk-live)]/60 bg-[var(--hk-live)]/8'
                    : 'border-[var(--hk-border)] bg-[var(--hk-surface-raised)]/60 hover:border-[var(--hk-border-strong)]'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-semibold text-[var(--hk-text)]">{band.name}</div>
                    <div className="text-[11px] font-mono text-[var(--hk-text-muted)]">
                      {(band.start_hz / 1e6).toFixed(2)} – {(band.end_hz / 1e6).toFixed(2)} MHz · {band.demod_mode}
                    </div>
                    <div className="text-[11px] text-[var(--hk-text-secondary)] mt-0.5 leading-snug">
                      {band.description}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void (active ? onStopScan() : startBand(band))}
                    className={`h-7 px-2.5 rounded-lg text-[11px] font-semibold flex items-center gap-1 shrink-0 cursor-pointer ${
                      active
                        ? 'bg-[#e5484d]/20 border border-[#e5484d]/50 text-[#ff8b8e]'
                        : 'bg-[var(--hk-accent)] text-[#0f0f10] hover:brightness-110'
                    }`}
                  >
                    {active ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                    <span>{active ? 'Stop' : 'Scan'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {/* Custom Frequency Range */}
        <div className="rounded-xl border border-[var(--hk-border)] bg-[var(--hk-surface-raised)]/60 p-3 space-y-2">
          <div className="text-[12px] font-semibold text-[var(--hk-text)]">Custom Sweep (MHz)</div>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="number"
              step="0.1"
              value={customStartMhz}
              onChange={(e) => setCustomStartMhz(e.target.value)}
              placeholder="Start MHz"
              className="h-8 px-2.5 rounded-lg bg-[var(--hk-surface)] border border-[var(--hk-border)] text-[12px] font-mono text-[var(--hk-text)] outline-none"
            />
            <input
              type="number"
              step="0.1"
              value={customEndMhz}
              onChange={(e) => setCustomEndMhz(e.target.value)}
              placeholder="End MHz"
              className="h-8 px-2.5 rounded-lg bg-[var(--hk-surface)] border border-[var(--hk-border)] text-[12px] font-mono text-[var(--hk-text)] outline-none"
            />
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void startCustom()}
            className="w-full h-8 rounded-lg bg-[var(--hk-surface)] border border-[var(--hk-border-strong)] text-[12px] font-semibold text-[var(--hk-text)] hover:bg-white/10 cursor-pointer"
          >
            Sweep Custom Range
          </button>
        </div>

        {coachNode}
      </aside>

      {/* Right Main Panel: Stitched Spectrum + Active Hits Table */}
      <section className="flex-1 min-w-0 lg:overflow-y-auto p-3.5 md:p-5 space-y-4">
        <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full ${isRunning ? 'bg-[#4cc38a]' : 'bg-[var(--hk-text-muted)]'}`} />
                <h1 className="text-[15px] font-semibold text-[var(--hk-text)]">{scanner.band_name}</h1>
                <span className="text-[11px] font-mono text-[var(--hk-accent)]">
                  {(scanner.start_hz / 1e6).toFixed(2)}–{(scanner.end_hz / 1e6).toFixed(2)} MHz
                </span>
              </div>
              {error && <div className="text-[12px] text-[#ff8b8e] mt-1">{error}</div>}
            </div>
            <div className="flex items-center gap-3 text-[11px] font-mono text-[var(--hk-text-secondary)]">
              <span>Sweeps: {scanner.sweep_count}</span>
              <span>Noise: {scanner.noise_floor_db.toFixed(1)} dB</span>
              <span>Progress: {Math.round(scanner.progress * 100)}%</span>
            </div>
          </div>

          {/* Wideband Stitched Spectrum SVG */}
          <div className="rounded-xl border border-[var(--hk-border)] bg-[#090a0d] p-2">
            {bins.length > 0 ? (
              <svg viewBox={`0 0 ${svgW} ${svgH}`} className="w-full h-[190px]">
                <line
                  x1={0}
                  y1={threshY}
                  x2={svgW}
                  y2={threshY}
                  stroke="#d99b26"
                  strokeWidth="1"
                  strokeDasharray="4 4"
                />
                <polyline
                  fill="none"
                  stroke="#38a3b8"
                  strokeWidth="1.8"
                  points={points}
                />
              </svg>
            ) : (
              <div className="h-[190px] flex flex-col items-center justify-center text-center text-[12px] text-[var(--hk-text-muted)]">
                <Radar className="w-7 h-7 mb-2 text-[var(--hk-accent)] opacity-70" />
                Pick any Hong Kong band on the left to start sweeping the RF spectrum.
              </div>
            )}
          </div>
        </div>

        {/* Discovered Signal Hits */}
        <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-[13px] font-semibold text-[var(--hk-text)]">
              Discovered Active Signals ({scanner.hits.length})
            </div>
            <button
              type="button"
              onClick={() => void onClearHits()}
              className="h-7 px-2.5 rounded-lg border border-[var(--hk-border)] bg-[var(--hk-surface-raised)] text-[11px] text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] flex items-center gap-1 cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
              <span>Clear</span>
            </button>
          </div>

          {scanner.hits.length === 0 ? (
            <div className="text-[12px] text-[var(--hk-text-muted)] py-8 text-center border border-dashed border-[var(--hk-border)] rounded-xl">
              No peaks above +{thresholdDb} dB detected yet. Start a scan or lower the threshold.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px]">
                <thead>
                  <tr className="border-b border-[var(--hk-border)] text-[11px] uppercase text-[var(--hk-text-muted)]">
                    <th className="py-2 pr-3">Frequency</th>
                    <th className="py-2 pr-3">SNR</th>
                    <th className="py-2 pr-3">Peak</th>
                    <th className="py-2 pr-3">Hits</th>
                    <th className="py-2 pr-3">Mode</th>
                    <th className="py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--hk-border)]/60">
                  {scanner.hits.map((hit) => (
                    <tr key={hit.frequency_hz} className="hover:bg-white/[0.03]">
                      <td className="py-2 pr-3 font-mono font-semibold text-[var(--hk-text)]">
                        {(hit.frequency_hz / 1_000_000).toFixed(4)} MHz
                      </td>
                      <td className="py-2 pr-3 font-mono text-[#4cc38a]">+{hit.snr_db.toFixed(1)} dB</td>
                      <td className="py-2 pr-3 font-mono text-[var(--hk-text-secondary)]">
                        {hit.peak_db.toFixed(1)} dBFS
                      </td>
                      <td className="py-2 pr-3 font-mono text-[var(--hk-text-secondary)]">{hit.hits}</td>
                      <td className="py-2 pr-3 font-mono text-[var(--hk-text-muted)]">{hit.demod_mode}</td>
                      <td className="py-2 text-right">
                        <button
                          type="button"
                          onClick={() => onTuneHitInRadio(hit)}
                          className="h-7 px-2.5 rounded-lg bg-[var(--hk-accent)] text-[#0f0f10] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer hover:brightness-110"
                        >
                          <Radio className="w-3 h-3" />
                          <span>Listen</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
