import React, { useEffect, useState } from 'react';
import { Activity, RefreshCw, Sun, Wind, Zap } from 'lucide-react';
import { api } from '../api';
import { SpaceWeatherSnapshot } from '../types';

export const SpaceWeatherView: React.FC = () => {
  const [data, setData] = useState<SpaceWeatherSnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async (refresh = false) => {
    setLoading(true);
    try {
      const res = await api.getSpaceWeather(refresh);
      setData(res);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(false);
    const id = window.setInterval(() => void load(false), 180_000);
    return () => window.clearInterval(id);
  }, []);

  const ratingColor = (rating: string) => {
    if (rating === 'Good') return 'bg-[#4cc38a]/15 text-[#4cc38a] border-[#4cc38a]/30';
    if (rating === 'Fair') return 'bg-[#d99b26]/15 text-[#d99b26] border-[#d99b26]/30';
    return 'bg-[#e5484d]/15 text-[#ff8b8e] border-[#e5484d]/30';
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 md:p-6 bg-[var(--hk-bg)]">
      <div className="max-w-5xl mx-auto space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Sun className="w-5 h-5 text-[#d99b26]" />
              <h1 className="text-[18px] font-semibold text-[var(--hk-text)]">
                Space Weather & Radio Propagation
              </h1>
            </div>
            <p className="text-[12px] text-[var(--hk-text-secondary)] mt-0.5">
              Live NOAA SWPC solar & geomagnetic telemetry — updates without interrupting your RTL-SDR dongle.
            </p>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => void load(true)}
            className="h-8 px-3 rounded-lg border border-[var(--hk-border)] bg-[var(--hk-surface-raised)] text-[12px] font-medium text-[var(--hk-text)] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{data?.source === 'noaa_swpc' ? 'NOAA SWPC Live' : 'Refresh'}</span>
          </button>
        </div>

        {/* Key Solar & Geomagnetic Metrics */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 p-4">
            <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-[var(--hk-text-muted)]">
              <Sun className="w-3.5 h-3.5 text-[#d99b26]" />
              <span>Solar Flux (SFI)</span>
            </div>
            <div className="text-[24px] font-mono font-bold text-[var(--hk-text)] mt-1">
              {data ? data.solar_flux_sfi.toFixed(0) : '—'}
            </div>
            <div className="text-[11px] text-[var(--hk-text-secondary)] mt-0.5">10.7 cm radio flux</div>
          </div>

          <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 p-4">
            <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-[var(--hk-text-muted)]">
              <Activity className="w-3.5 h-3.5 text-[var(--hk-accent)]" />
              <span>Planetary Kp</span>
            </div>
            <div className="text-[24px] font-mono font-bold text-[var(--hk-text)] mt-1">
              {data ? data.kp_index.toFixed(1) : '—'}
            </div>
            <div className="text-[11px] text-[var(--hk-text-secondary)] mt-0.5">
              {data?.geomag_label ?? 'Loading...'}
            </div>
          </div>

          <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 p-4">
            <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-[var(--hk-text-muted)]">
              <Wind className="w-3.5 h-3.5 text-[#38a3b8]" />
              <span>Solar Wind</span>
            </div>
            <div className="text-[24px] font-mono font-bold text-[var(--hk-text)] mt-1">
              {data?.solar_wind_kms != null ? `${Math.round(data.solar_wind_kms)}` : '—'}
            </div>
            <div className="text-[11px] text-[var(--hk-text-secondary)] mt-0.5">km/s plasma speed</div>
          </div>

          <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 p-4">
            <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-[var(--hk-text-muted)]">
              <Zap className="w-3.5 h-3.5 text-[#e5484d]" />
              <span>NOAA R / S / G</span>
            </div>
            <div className="text-[22px] font-mono font-bold text-[var(--hk-text)] mt-1">
              {data
                ? `R${data.noaa_scales.R} · S${data.noaa_scales.S} · G${data.noaa_scales.G}`
                : '—'}
            </div>
            <div className="text-[11px] text-[var(--hk-text-secondary)] mt-0.5">
              Blackout / Radiation / Storm
            </div>
          </div>
        </div>

        {/* Band Propagation Cards */}
        <div className="rounded-2xl border border-[var(--hk-border)] bg-[var(--hk-surface)]/80 p-4 space-y-3">
          <div className="text-[13px] font-semibold text-[var(--hk-text)]">
            Live Radio & Satellite Band Conditions
          </div>
          <div className="space-y-2.5">
            {(data?.bands ?? []).map((b) => (
              <div
                key={b.band}
                className="rounded-xl border border-[var(--hk-border)] bg-[var(--hk-surface-raised)]/60 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-[var(--hk-text)]">{b.band}</div>
                  <div className="text-[11.5px] text-[var(--hk-text-secondary)]">{b.note}</div>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <div className="w-24 h-2 rounded-full bg-white/10 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-[var(--hk-accent)]"
                      style={{ width: `${Math.max(5, Math.min(100, b.score))}%` }}
                    />
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${ratingColor(b.rating)}`}
                  >
                    {b.rating}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
