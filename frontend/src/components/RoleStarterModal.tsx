import React, { useState } from 'react';
import { Layers, Radio, Server, Smartphone, Usb, Waves } from 'lucide-react';
import { HardwareStatus } from '../types';

export type UserRole = 'host' | 'client' | 'both';

interface RoleStarterModalProps {
  status: HardwareStatus | null;
  initialHostUrl?: string;
  onSelectRole: (role: UserRole, customHostUrl?: string) => void;
}

function formatModeLabel(status: HardwareStatus | null): string {
  if (!status) return 'Connecting...';
  if (!status.dongle_connected) return 'V4L Disconnected';
  if (status.released_for_sdrpp) return 'Released for SDR++';
  switch (status.mode) {
    case 'adsb':
      return 'ADS-B 1090 MHz';
    case 'ais':
      return 'Marine AIS 162 MHz';
    case 'radio':
      return status.active_preset_name || 'Radio & ATC';
    case 'gps':
      return 'GPS L1 1575 MHz';
    default:
      return 'Standby (Ready)';
  }
}

export const RoleStarterModal: React.FC<RoleStarterModalProps> = ({
  status,
  initialHostUrl = '',
  onSelectRole,
}) => {
  const [customHostUrl, setCustomHostUrl] = useState(initialHostUrl);
  const defaultOrigin =
    typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : 'http://localhost:8080';
  const hostLabel =
    customHostUrl.trim() ||
    (typeof window !== 'undefined' && window.location.host ? window.location.host : 'sdr');
  const modeLabel = formatModeLabel(status);
  const dongleLive = Boolean(status?.dongle_connected && status.mode !== 'idle');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="role-starter-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-[#0f0f10]/90 backdrop-blur-md hk-fade-in overflow-y-auto"
    >
      <div className="w-full max-w-4xl rounded-[16px] bg-[#141415] border border-[#ededed]/[0.12] shadow-2xl p-5 sm:p-7 space-y-5 hk-modal-in my-auto">
        {/* Top bar: Brand + Live Host Status Pill */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.1] flex items-center justify-center text-[#38a3b8]">
              <Waves className="w-5 h-5 stroke-[1.6]" />
            </div>
            <div>
              <div className="text-[14px] font-semibold tracking-tight text-[#ededed]">
                HK SDR Hub
              </div>
              <div className="text-[12px] text-[#85858b] font-mono-num">{hostLabel}</div>
            </div>
          </div>

          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#19191b] border border-[#ededed]/[0.08] text-[12px]">
            <span
              className={`w-2 h-2 rounded-full ${
                !status
                  ? 'bg-[#85858b]'
                  : !status.dongle_connected
                    ? 'bg-[#e5484d]'
                    : dongleLive
                      ? 'bg-[#4cc38a]'
                      : 'bg-[#38a3b8]'
              }`}
            />
            <span className="text-[#ededed] font-medium">{modeLabel}</span>
          </div>
        </div>

        {/* Heading */}
        <div className="space-y-1">
          <h1
            id="role-starter-title"
            className="text-[20px] sm:text-[22px] font-semibold tracking-tight text-[#ededed]"
          >
            Choose your mode
          </h1>
          <p className="text-[13px] leading-[20px] text-[#a1a1a6]">
            Host the V4L hardware station, connect remotely as a Client, or run both together on
            this device.
          </p>
        </div>

        {/* 3 Role Selection Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {/* Option 1: Hoster Only */}
          <button
            type="button"
            onClick={() => onSelectRole('host', '')}
            className="group text-left p-4 sm:p-5 rounded-[14px] bg-[#19191b] hover:bg-[#1f2226] border border-[#ededed]/[0.1] hover:border-[#38a3b8]/60 transition-all duration-200 active:scale-[0.99] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38a3b8] flex flex-col justify-between gap-4"
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-[10px] bg-[#38a3b8]/15 border border-[#38a3b8]/30 flex items-center justify-center text-[#38a3b8]">
                  <Server className="w-5 h-5 stroke-[1.6]" />
                </div>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[#38a3b8]/15 text-[#38a3b8] border border-[#38a3b8]/30">
                  <Usb className="w-3 h-3" />
                  Hardware Host
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="text-[16px] font-semibold text-[#ededed] group-hover:text-white">
                  Hoster
                </div>
                <p className="text-[13px] leading-[19px] text-[#a1a1a6]">
                  Dedicated lightweight station console for the machine with the V4L plugged in.
                  Shows USB health, connected Clients &amp; share URL without map overhead.
                </p>
              </div>
            </div>
            <div className="text-[12px] font-medium text-[#38a3b8] flex items-center justify-between pt-2 border-t border-[#ededed]/[0.06]">
              <span>Station Console</span>
              <span className="transition-transform duration-200 group-hover:translate-x-0.5">
                Start Hoster →
              </span>
            </div>
          </button>

          {/* Option 2: Client (with optional Hoster URL) */}
          <div className="rounded-[14px] bg-[#19191b] border border-[#ededed]/[0.1] hover:border-[#4cc38a]/60 transition-all duration-200 p-4 sm:p-5 flex flex-col justify-between gap-3.5">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-[10px] bg-[#4cc38a]/15 border border-[#4cc38a]/30 flex items-center justify-center text-[#4cc38a]">
                  <Smartphone className="w-5 h-5 stroke-[1.6]" />
                </div>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[#4cc38a]/15 text-[#4cc38a] border border-[#4cc38a]/30">
                  <Radio className="w-3 h-3" />
                  Remote Control
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="text-[16px] font-semibold text-[#ededed]">Client</div>
                <p className="text-[13px] leading-[19px] text-[#a1a1a6]">
                  Full remote control of ADS-B, AIS, Radio, Waterfall &amp; Audio from your iPhone,
                  iPad, or any browser.
                </p>
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="client-host-url"
                  className="block text-[11px] font-medium text-[#85858b]"
                >
                  Hoster URL (blank = current server)
                </label>
                <input
                  id="client-host-url"
                  type="text"
                  value={customHostUrl}
                  onChange={(e) => setCustomHostUrl(e.target.value)}
                  placeholder={defaultOrigin}
                  className="w-full h-8 px-2.5 rounded-[7px] bg-[#0f0f10] border border-[#ededed]/[0.12] focus:border-[#4cc38a] focus:outline-none font-mono-num text-[12px] text-[#ededed] placeholder:text-[#66666d]"
                />
              </div>
            </div>
            <button
              type="button"
              onClick={() => onSelectRole('client', customHostUrl)}
              className="w-full h-9 px-3 rounded-[8px] bg-[#4cc38a] hover:bg-[#5cd49b] text-[#0f0f10] text-[12px] font-semibold flex items-center justify-between transition-colors cursor-pointer"
            >
              <span>iPhone / iPad / Remote</span>
              <span>Connect as Client →</span>
            </button>
          </div>

          {/* Option 3: Host + Client */}
          <button
            type="button"
            onClick={() => onSelectRole('both', '')}
            className="group text-left p-4 sm:p-5 rounded-[14px] bg-[#19191b] hover:bg-[#211f2a] border border-[#ededed]/[0.1] hover:border-[#a78bfa]/60 transition-all duration-200 active:scale-[0.99] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#a78bfa] flex flex-col justify-between gap-4"
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-[10px] bg-[#a78bfa]/15 border border-[#a78bfa]/30 flex items-center justify-center text-[#a78bfa]">
                  <Layers className="w-5 h-5 stroke-[1.6]" />
                </div>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[#a78bfa]/15 text-[#a78bfa] border border-[#a78bfa]/30">
                  All-in-One
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="text-[16px] font-semibold text-[#ededed] group-hover:text-white">
                  Host + Client
                </div>
                <p className="text-[13px] leading-[19px] text-[#a1a1a6]">
                  Host the V4L dongle here AND use the full ADS-B, AIS, Radio, Waterfall &amp; GPS
                  dashboard right on this device.
                </p>
              </div>
            </div>
            <div className="text-[12px] font-medium text-[#a78bfa] flex items-center justify-between pt-2 border-t border-[#ededed]/[0.06]">
              <span>Local Host + Full UI</span>
              <span className="transition-transform duration-200 group-hover:translate-x-0.5">
                Start Host + Client →
              </span>
            </div>
          </button>
        </div>
      </div>
    </div>
  );
};
