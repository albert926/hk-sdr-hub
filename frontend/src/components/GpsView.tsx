import React from 'react';
import { Compass, LocateFixed, RefreshCw, Satellite } from 'lucide-react';
import { GpsSnapshot, HardwareStatus } from '../types';

interface GpsViewProps {
  status: HardwareStatus | null;
  gps: GpsSnapshot;
  scanning: boolean;
  onStartGpsScan: () => void;
  onUseBrowserLocation: () => void;
  coachNode: React.ReactNode;
}

export const GpsView: React.FC<GpsViewProps> = ({
  status,
  gps,
  scanning,
  onStartGpsScan,
  onUseBrowserLocation,
  coachNode,
}) => {
  const isGpsMode = status?.mode === 'gps';
  const sortedSats = gps.satellites || [];

  return (
    <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
      {/* Main GPS L1 PRN Acquisition Surface */}
      <div className="flex-1 min-w-0 flex flex-col overflow-y-auto bg-[#0f0f10] p-4 md:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-[16px] font-medium text-[#ededed]">
              GPS L1 C/A receiver (1575.42 MHz)
            </h1>
            <p className="text-[12px] text-[#a1a1a6] mt-0.5">
              Parallel FFT Gold-code acquisition across PRN 1–32 on RTL-SDR Blog V4L
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onUseBrowserLocation}
              className="h-8 px-3 rounded-[8px] text-[12px] font-medium bg-[#19191b] hover:bg-[#232325] text-[#ededed] border border-[#ededed]/[0.1] flex items-center gap-2 cursor-pointer"
            >
              <LocateFixed className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
              <span>Use device GPS</span>
            </button>

            <button
              type="button"
              onClick={onStartGpsScan}
              disabled={scanning}
              className="h-8 px-3 rounded-[8px] text-[12px] font-medium bg-[#ededed] hover:bg-white text-[#0f0f10] flex items-center gap-2 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-4 h-4 stroke-[1.5] ${scanning ? 'animate-spin' : ''}`} />
              <span>{scanning ? 'Scanning L1...' : isGpsMode ? 'Rescan L1' : 'Start L1 scan'}</span>
            </button>
          </div>
        </div>

        {/* Status summary cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08]">
            <div className="text-[12px] text-[#85858b]">Acquisition status</div>
            <div className="text-[14px] font-medium text-[#ededed] mt-1 truncate">
              {gps.fix_status}
            </div>
          </div>

          <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08]">
            <div className="text-[12px] text-[#85858b]">Detected SVs</div>
            <div className="text-[20px] font-mono-num font-medium text-[#ededed] mt-0.5">
              {gps.detected_count} / 32
            </div>
          </div>

          <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08]">
            <div className="text-[12px] text-[#85858b]">Map receiver position</div>
            <div className="text-[13px] font-mono-num text-[#ededed] mt-1">
              {status ? `${status.user_lat.toFixed(4)}, ${status.user_lon.toFixed(4)}` : '22.3193, 114.1694'}
            </div>
          </div>

          <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08]">
            <div className="text-[12px] text-[#85858b]">Bias-T (+4.5 V)</div>
            <div className="text-[14px] font-medium mt-1">
              <span className={status?.bias_t ? 'text-[#d99b26]' : 'text-[#a1a1a6]'}>
                {status?.bias_t ? 'Armed for active patch' : 'Off (passive mode)'}
              </span>
            </div>
          </div>
        </div>

        {/* Honest hardware guidance banner */}
        <div className="p-3.5 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.08] flex items-start gap-3 text-[13px] text-[#a1a1a6]">
          <Satellite className="w-4 h-4 text-[#38a3b8] stroke-[1.5] shrink-0 mt-0.5" />
          <p className="leading-[19px]">{gps.note}</p>
        </div>

        {/* PRN 1..32 SNR bar chart */}
        <div className="p-4 rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] space-y-3">
          <div className="flex items-center justify-between text-[12px]">
            <span className="font-medium text-[#ededed]">PRN 1–32 code-phase correlation peak/mean ratio</span>
            <span className="font-mono-num text-[#85858b]">Detection threshold: 3.2x</span>
          </div>

          <div className="h-36 px-2 py-2 rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] flex items-end gap-1">
            {Array.from({ length: 32 }, (_, idx) => {
              const prn = idx + 1;
              const sat = sortedSats.find((s) => s.prn === prn);
              const ratio = sat?.snr_ratio ?? 0;
              const pct = Math.max(4, Math.min(100, Math.round((ratio / 8.0) * 100)));
              return (
                <div key={prn} className="flex-1 h-full flex flex-col justify-end items-center gap-1" title={`PRN ${prn}: ${ratio.toFixed(2)}x`}>
                  <div
                    className="w-full rounded-[2px]"
                    style={{
                      height: `${pct}%`,
                      backgroundColor: sat?.detected ? '#4cc38a' : ratio > 2.5 ? '#38a3b8' : 'rgba(237,237,237,0.22)',
                    }}
                  />
                </div>
              );
            })}
          </div>
          <div className="flex justify-between text-[11px] font-mono-num text-[#85858b]">
            <span>PRN 1</span>
            <span>PRN 16</span>
            <span>PRN 32</span>
          </div>
        </div>

        {/* Top PRN correlation table */}
        <div className="rounded-[12px] border border-[#ededed]/[0.08] bg-[#141415] overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#ededed]/[0.08] flex items-center justify-between text-[12px]">
            <span className="font-medium text-[#ededed]">Top PRN candidates</span>
            <span className="font-mono-num text-[#85858b]">1575.420 MHz · 2.048 MS/s</span>
          </div>
          <div className="divide-y divide-[#ededed]/[0.06] max-h-64 overflow-y-auto">
            {sortedSats.length === 0 ? (
              <div className="p-4 text-[13px] text-[#85858b]">
                Click Start L1 scan to sample 1575.42 MHz and run PRN 1–32 acquisition.
              </div>
            ) : (
              sortedSats.slice(0, 12).map((sat) => (
                <div
                  key={sat.prn}
                  className="px-4 py-2 flex items-center justify-between text-[12px] font-mono-num"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        sat.detected ? 'bg-[#4cc38a]' : 'bg-[#85858b]/40'
                      }`}
                    />
                    <span className="text-[#ededed]">PRN {sat.prn.toString().padStart(2, '0')}</span>
                  </div>
                  <span className="text-[#a1a1a6]">Doppler {sat.doppler_hz > 0 ? `+${sat.doppler_hz}` : sat.doppler_hz} Hz</span>
                  <span className="text-[#85858b]">Phase {sat.code_phase}</span>
                  <span className={sat.detected ? 'text-[#4cc38a]' : 'text-[#a1a1a6]'}>
                    {sat.snr_ratio.toFixed(2)}x
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Right Sidebar: Location summary + Docked Antenna Coach */}
      <aside className="hidden md:flex w-[340px] shrink-0 bg-[#141415] border-l border-[#ededed]/[0.08] flex-col min-h-0">
        <div className="flex-1 p-4 space-y-3 overflow-y-auto">
          <div className="flex items-center gap-2 text-[14px] font-medium text-[#ededed]">
            <Compass className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
            <span>Receiver reference</span>
          </div>
          <p className="text-[12px] leading-[18px] text-[#a1a1a6]">
            Your active coordinates power ADS-B distance rings, Marine AIS range calculations, and
            estimated signal ranking for all Hong Kong FM transmitter sites.
          </p>
          <div className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] space-y-1.5 text-[12px] font-mono-num">
            <div className="flex justify-between">
              <span className="text-[#85858b]">Latitude</span>
              <span className="text-[#ededed]">{status?.user_lat.toFixed(5) ?? '22.31930'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#85858b]">Longitude</span>
              <span className="text-[#ededed]">{status?.user_lon.toFixed(5) ?? '114.16940'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#85858b]">Source</span>
              <span className="text-[#38a3b8]">{status?.location_source ?? 'default_hk'}</span>
            </div>
          </div>
        </div>
        {coachNode}
      </aside>
    </div>
  );
};
