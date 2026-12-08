import React, { useState } from 'react';
import { Layers, Palette, Radio, Server, Smartphone, Usb, Waves } from 'lucide-react';
import { THEMES, ThemeId } from '../theme';
import { HardwareStatus } from '../types';
import { BrowserHostUiState } from '../webusb/browserHostEngine';

export type UserRole = 'host' | 'client' | 'both';

interface RoleStarterModalProps {
  status: HardwareStatus | null;
  theme: ThemeId;
  onChangeTheme: (t: ThemeId) => void;
  initialHostUrl?: string;
  webUsbSupported: boolean;
  browserHostState: BrowserHostUiState;
  onSelectRole: (role: UserRole, customHostUrl?: string) => void;
}

function formatModeLabel(status: HardwareStatus | null): string {
  if (!status) return 'Connecting...';
  if (status.relay_mode && !status.host_online) return 'Waiting for Hoster';
  if (!status.dongle_connected) return 'V4L Disconnected';
  if (status.released_for_sdrpp) return 'Released for SDR++';
  const hostPrefix = status.relay_mode && status.host_name ? `${status.host_name} · ` : '';
  switch (status.mode) {
    case 'adsb':
      return `${hostPrefix}ADS-B 1090 MHz`;
    case 'ais':
      return `${hostPrefix}Marine AIS 162 MHz`;
    case 'radio':
      return `${hostPrefix}${status.active_preset_name || 'Radio & ATC'}`;
    case 'gps':
      return `${hostPrefix}GPS L1 1575 MHz`;
    default:
      return `${hostPrefix}Standby (Ready)`;
  }
}

export const RoleStarterModal: React.FC<RoleStarterModalProps> = ({
  status,
  theme,
  onChangeTheme,
  initialHostUrl = '',
  webUsbSupported,
  browserHostState,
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
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-black/55 backdrop-blur-md hk-fade-in overflow-y-auto"
    >
      <div className="w-full max-w-4xl rounded-3xl hk-glass-panel p-5 sm:p-7 space-y-5 hk-modal-in my-auto">
        {/* Top bar: Brand + Theme Switcher + Live Host Status Pill */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] flex items-center justify-center text-[var(--hk-accent)]">
              <Waves className="w-5 h-5 stroke-[1.6]" />
            </div>
            <div>
              <div className="text-[14px] font-semibold tracking-tight text-[var(--hk-text)]">
                HK SDR Hub
              </div>
              <div className="text-[12px] text-[var(--hk-text-muted)] font-mono-num">
                {hostLabel}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Compact 3-Theme Switcher */}
            <div className="inline-flex items-center gap-1 p-1 rounded-full bg-[var(--hk-surface)] border border-[var(--hk-border)]">
              <Palette className="w-3.5 h-3.5 text-[var(--hk-accent)] ml-2 mr-1" />
              {THEMES.map((t) => {
                const active = theme === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => onChangeTheme(t.id)}
                    className={`h-6 px-2.5 rounded-full text-[11px] font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-[var(--hk-accent)] text-[var(--hk-accent-fg)]'
                        : 'text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)]'
                    }`}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>

            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-[var(--hk-surface)] border border-[var(--hk-border)] text-[12px]">
              <span
                className={`w-2 h-2 rounded-full ${
                  !status
                    ? 'bg-[#85858b]'
                    : !status.dongle_connected
                      ? 'bg-[#e5484d]'
                      : dongleLive
                        ? 'bg-[#4cc38a]'
                        : 'bg-[var(--hk-accent)]'
                }`}
              />
              <span className="text-[var(--hk-text)] font-medium">{modeLabel}</span>
            </div>
          </div>
        </div>

        {/* Heading */}
        <div className="space-y-1">
          <h1
            id="role-starter-title"
            className="text-[20px] sm:text-[22px] font-semibold tracking-tight text-[var(--hk-text)]"
          >
            Choose your mode
          </h1>
          <p className="text-[13px] leading-[20px] text-[var(--hk-text-secondary)]">
            {status?.relay_mode
              ? 'Host your RTL-SDR Blog V4L directly from Chrome/Edge in this tab (stops automatically when closed), or connect remotely as a Client.'
              : 'Host the V4L hardware station, connect remotely as a Client, or run both together on this device.'}
          </p>
          {browserHostState.error && (
            <p className="text-[12px] text-[#e5484d] pt-1">{browserHostState.error}</p>
          )}
        </div>

        {/* 3 Role Selection Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {/* Option 1: Hoster Only */}
          <button
            type="button"
            onClick={() => onSelectRole('host', '')}
            className="group text-left p-4 sm:p-5 rounded-2xl bg-[var(--hk-surface)] hover:bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] hover:border-[var(--hk-accent)] transition-all duration-200 active:scale-[0.99] cursor-pointer flex flex-col justify-between gap-4"
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-xl bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] flex items-center justify-center text-[var(--hk-accent)]">
                  <Server className="w-5 h-5 stroke-[1.6]" />
                </div>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[var(--hk-surface-raised)] text-[var(--hk-accent)] border border-[var(--hk-border)]">
                  <Usb className="w-3 h-3" />
                  {status?.relay_mode
                    ? webUsbSupported
                      ? 'WebUSB Browser Host'
                      : 'Chrome / Edge Required'
                    : 'Hardware Host'}
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="text-[16px] font-semibold text-[var(--hk-text)]">Hoster</div>
                <p className="text-[13px] leading-[19px] text-[var(--hk-text-secondary)]">
                  {status?.relay_mode
                    ? 'Plug your V4L into this computer and host straight from this browser tab—no terminal needed. Closing the tab stops hosting.'
                    : 'Lightweight station console for the Mac or SBC with the V4L plugged in—no map rendering overhead.'}
                </p>
              </div>
            </div>
            <div className="text-[12px] font-medium text-[var(--hk-accent)] flex items-center justify-between pt-2.5 border-t border-[var(--hk-border)]">
              <span>{status?.relay_mode ? 'Browser USB Host' : 'Station Console'}</span>
              <span className="transition-transform duration-200 group-hover:translate-x-0.5">
                {status?.relay_mode ? 'Connect USB & Host →' : 'Start Hoster →'}
              </span>
            </div>
          </button>

          {/* Option 2: Client */}
          <div className="rounded-2xl bg-[var(--hk-surface)] border border-[var(--hk-border)] hover:border-[#4cc38a]/70 transition-all duration-200 p-4 sm:p-5 flex flex-col justify-between gap-3.5">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-xl bg-[#4cc38a]/15 border border-[#4cc38a]/30 flex items-center justify-center text-[#4cc38a]">
                  <Smartphone className="w-5 h-5 stroke-[1.6]" />
                </div>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[#4cc38a]/15 text-[#4cc38a] border border-[#4cc38a]/30">
                  <Radio className="w-3 h-3" />
                  Remote Control
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="text-[16px] font-semibold text-[var(--hk-text)]">Client</div>
                <p className="text-[13px] leading-[19px] text-[var(--hk-text-secondary)]">
                  Full remote control of ADS-B, AIS, Radio, Waterfall &amp; Audio from your iPhone,
                  iPad, or browser.
                </p>
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="client-host-url"
                  className="block text-[11px] font-medium text-[var(--hk-text-muted)]"
                >
                  Hoster URL (blank = current server)
                </label>
                <input
                  id="client-host-url"
                  type="text"
                  value={customHostUrl}
                  onChange={(e) => setCustomHostUrl(e.target.value)}
                  placeholder={defaultOrigin}
                  className="w-full h-8 px-2.5 rounded-lg bg-[var(--hk-bg)] border border-[var(--hk-border)] focus:border-[#4cc38a] focus:outline-none font-mono-num text-[12px] text-[var(--hk-text)] placeholder:text-[var(--hk-text-muted)]"
                />
              </div>
            </div>
            <button
              type="button"
              onClick={() => onSelectRole('client', customHostUrl)}
              className="w-full h-9 px-3 rounded-xl bg-[#4cc38a] hover:bg-[#5cd49b] text-[#071610] text-[12px] font-semibold flex items-center justify-between transition-colors cursor-pointer"
            >
              <span>iPhone / iPad / Remote</span>
              <span>Connect as Client →</span>
            </button>
          </div>

          {/* Option 3: Host + Client */}
          <button
            type="button"
            onClick={() => onSelectRole('both', '')}
            className="group text-left p-4 sm:p-5 rounded-2xl bg-[var(--hk-surface)] hover:bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] hover:border-[var(--hk-accent)] transition-all duration-200 active:scale-[0.99] cursor-pointer flex flex-col justify-between gap-4"
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-xl bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] flex items-center justify-center text-[var(--hk-accent)]">
                  <Layers className="w-5 h-5 stroke-[1.6]" />
                </div>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[var(--hk-surface-raised)] text-[var(--hk-accent)] border border-[var(--hk-border)]">
                  {status?.relay_mode
                    ? webUsbSupported
                      ? 'WebUSB + Full UI'
                      : 'Chrome / Edge Required'
                    : 'All-in-One'}
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="text-[16px] font-semibold text-[var(--hk-text)]">Host + Client</div>
                <p className="text-[13px] leading-[19px] text-[var(--hk-text-secondary)]">
                  {status?.relay_mode
                    ? 'Host the V4L dongle directly in this Chrome/Edge tab AND control ADS-B, AIS, Radio, Waterfall & GPS right here.'
                    : 'Host the V4L dongle here AND use the full ADS-B, AIS, Radio, Waterfall & GPS dashboard right on this device.'}
                </p>
              </div>
            </div>
            <div className="text-[12px] font-medium text-[var(--hk-accent)] flex items-center justify-between pt-2.5 border-t border-[var(--hk-border)]">
              <span>{status?.relay_mode ? 'Browser Host + Full UI' : 'Local Host + Full UI'}</span>
              <span className="transition-transform duration-200 group-hover:translate-x-0.5">
                {status?.relay_mode ? 'Connect USB & Start →' : 'Start Host + Client →'}
              </span>
            </div>
          </button>
        </div>
      </div>
    </div>
  );
};
