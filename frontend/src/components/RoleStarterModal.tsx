import React from 'react';
import { Radio, Server, Smartphone, Usb, Waves } from 'lucide-react';
import { HardwareStatus } from '../types';

export type UserRole = 'host' | 'client';

interface RoleStarterModalProps {
  status: HardwareStatus | null;
  onSelectRole: (role: UserRole) => void;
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

export const RoleStarterModal: React.FC<RoleStarterModalProps> = ({ status, onSelectRole }) => {
  const hostLabel =
    typeof window !== 'undefined' && window.location.host ? window.location.host : 'sdr';
  const modeLabel = formatModeLabel(status);
  const dongleLive = Boolean(status?.dongle_connected && status.mode !== 'idle');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="role-starter-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-[#0f0f10]/90 backdrop-blur-md hk-fade-in overflow-y-auto"
    >
      <div className="w-full max-w-2xl rounded-[16px] bg-[#141415] border border-[#ededed]/[0.12] shadow-2xl p-5 sm:p-7 space-y-5 hk-modal-in">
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
            How are you using this device?
          </h1>
          <p className="text-[13px] leading-[20px] text-[#a1a1a6]">
            Both Hoster and Client have full SDR control over modes, tuning, gain, and audio.
          </p>
        </div>

        {/* Role Selection Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          {/* Hoster Card */}
          <button
            type="button"
            onClick={() => onSelectRole('host')}
            className="group text-left p-4 sm:p-5 rounded-[14px] bg-[#19191b] hover:bg-[#1f2226] border border-[#ededed]/[0.1] hover:border-[#38a3b8]/60 transition-all duration-200 active:scale-[0.99] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38a3b8] flex flex-col justify-between gap-4"
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-[10px] bg-[#38a3b8]/15 border border-[#38a3b8]/30 flex items-center justify-center text-[#38a3b8]">
                  <Server className="w-5 h-5 stroke-[1.6]" />
                </div>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[#38a3b8]/15 text-[#38a3b8] border border-[#38a3b8]/30">
                  <Usb className="w-3 h-3" />
                  Dongle Host
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="text-[16px] font-semibold text-[#ededed] group-hover:text-white">
                  Hoster
                </div>
                <p className="text-[13px] leading-[19px] text-[#a1a1a6]">
                  This machine has the RTL-SDR V4L plugged in — monitors USB status and serves live
                  IQ/maps/audio to Clients.
                </p>
              </div>
            </div>
            <div className="text-[12px] font-medium text-[#38a3b8] flex items-center justify-between pt-2 border-t border-[#ededed]/[0.06]">
              <span>Mac / SBC Host</span>
              <span className="transition-transform duration-200 group-hover:translate-x-0.5">
                Enter as Hoster →
              </span>
            </div>
          </button>

          {/* Client Card */}
          <button
            type="button"
            onClick={() => onSelectRole('client')}
            className="group text-left p-4 sm:p-5 rounded-[14px] bg-[#19191b] hover:bg-[#1a221f] border border-[#ededed]/[0.1] hover:border-[#4cc38a]/60 transition-all duration-200 active:scale-[0.99] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#4cc38a] flex flex-col justify-between gap-4"
          >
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
                <div className="text-[16px] font-semibold text-[#ededed] group-hover:text-white">
                  Client
                </div>
                <p className="text-[13px] leading-[19px] text-[#a1a1a6]">
                  Control the SDR remotely from your iPhone, iPad, or browser — full access to
                  ADS-B, AIS, Radio tuning, gain, waterfall &amp; audio.
                </p>
              </div>
            </div>
            <div className="text-[12px] font-medium text-[#4cc38a] flex items-center justify-between pt-2 border-t border-[#ededed]/[0.06]">
              <span>iPhone / iPad / Remote</span>
              <span className="transition-transform duration-200 group-hover:translate-x-0.5">
                Enter as Client →
              </span>
            </div>
          </button>
        </div>
      </div>
    </div>
  );
};
