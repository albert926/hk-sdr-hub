import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Leaf,
  Lock,
  Plane,
  Power,
  Radio,
  Satellite,
  Server,
  Ship,
  SlidersHorizontal,
  Smartphone,
  UserX,
  Zap,
} from 'lucide-react';
import { AppMode, HardwareStatus } from '../types';
import { UserRole } from './RoleStarterModal';

interface TopBarProps {
  status: HardwareStatus | null;
  viewMode: 'adsb' | 'ais' | 'radio' | 'gps';
  busyMode: AppMode | null;
  userRole: UserRole | null;
  activeHostSessions?: number;
  onSwitchRole: () => void;
  onKickOtherHosts?: () => Promise<void>;
  gainDraft: number;
  onGainDraftChange: (v: number) => void;
  onGainCommit: (v: number) => void;
  onSelectMode: (mode: 'adsb' | 'ais' | 'radio' | 'gps') => void;
  onReleaseDongle: () => void;
  onToggleBiasT: (enable: boolean) => Promise<void>;
  onToggleEcoMode: (enable: boolean) => Promise<void>;
  onRetry: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  status,
  viewMode,
  busyMode,
  userRole,
  activeHostSessions = 1,
  onSwitchRole,
  onKickOtherHosts,
  gainDraft,
  onGainDraftChange,
  onGainCommit,
  onSelectMode,
  onReleaseDongle,
  onToggleBiasT,
  onToggleEcoMode,
  onRetry,
}) => {
  const isClient = userRole === 'client';
  const [biasPopoverOpen, setBiasPopoverOpen] = useState(false);
  const [biasSaving, setBiasSaving] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setBiasPopoverOpen(false);
      }
    };
    if (biasPopoverOpen) {
      document.addEventListener('mousedown', onDocClick);
    }
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [biasPopoverOpen]);

  const activeMode = status?.mode ?? 'idle';
  const dongleConnected = status?.dongle_connected ?? false;
  const biasT = status?.bias_t ?? false;
  const ecoMode = status?.eco_mode ?? false;
  const conflict = status?.usb_conflict ?? null;

  let statusDotColor = 'bg-[#85858b]';
  let statusText = 'Checking V4L';
  if (status) {
    if (!dongleConnected) {
      statusDotColor = 'bg-[#e5484d]';
      statusText = 'V4L disconnected';
    } else if (conflict === 'sdrpp_busy' || conflict === 'usb_busy') {
      statusDotColor = 'bg-[#d99b26]';
      statusText = status.sdrpp_running ? 'Held by SDR++' : 'USB busy';
    } else if (status.released_for_sdrpp) {
      statusDotColor = 'bg-[#85858b]';
      statusText = 'Released';
    } else if (activeMode !== 'idle') {
      statusDotColor = 'bg-[#4cc38a]';
      statusText = 'V4L active';
    } else {
      statusDotColor = 'bg-[#4cc38a]';
      statusText = 'V4L ready';
    }
  }

  const sampleRateLabel = status
    ? status.sample_rate_hz >= 1_000_000
      ? `${(status.sample_rate_hz / 1_000_000).toFixed(1)} MS/s`
      : `${Math.round(status.sample_rate_hz / 1000)} kS/s`
    : '2.4 MS/s';

  const modeButtons: {
    id: 'adsb' | 'ais' | 'radio' | 'gps';
    label: string;
    shortLabel: string;
    shortcut: string;
    Icon: React.FC<{ className?: string }>;
  }[] = [
    { id: 'adsb', label: 'ADS-B 1090', shortLabel: 'ADS-B', shortcut: '1', Icon: Plane },
    { id: 'ais', label: 'Marine AIS 162', shortLabel: 'AIS', shortcut: '2', Icon: Ship },
    { id: 'radio', label: 'Radio & ATC', shortLabel: 'Radio', shortcut: '3', Icon: Radio },
    { id: 'gps', label: 'GPS 1575', shortLabel: 'GPS', shortcut: '4', Icon: Satellite },
  ];

  const handleConfirmBias = async (next: boolean) => {
    setBiasSaving(true);
    try {
      await onToggleBiasT(next);
      setBiasPopoverOpen(false);
    } finally {
      setBiasSaving(false);
    }
  };

  return (
    <header className="shrink-0 bg-[#141415] border-b border-[#ededed]/[0.08] z-30">
      <div className="h-14 px-3 md:px-4 flex items-center justify-between gap-3">
        {/* Left: Brand + Desktop Mode Switcher */}
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <svg
              width="20"
              height="20"
              viewBox="0 0 20 20"
              fill="none"
              aria-hidden="true"
              className="text-[#ededed]"
            >
              <circle cx="10" cy="13" r="1.75" fill="currentColor" />
              <path
                d="M6.2 10.6a5.4 5.4 0 0 1 7.6 0M3.6 8a9 9 0 0 1 12.8 0"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <path
                d="M10 14.75V18"
                stroke="#38a3b8"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
            <span className="text-[15px] font-medium tracking-tight text-[#ededed] whitespace-nowrap">
              HK SDR Hub
            </span>
          </div>

          {userRole && (
            <button
              type="button"
              onClick={onSwitchRole}
              title="Switch between Hoster and Client"
              className={`h-7 px-2 rounded-[7px] flex items-center gap-1.5 text-[11px] font-medium border transition-colors duration-150 cursor-pointer whitespace-nowrap ${
                isClient
                  ? 'bg-[#4cc38a]/12 text-[#4cc38a] border-[#4cc38a]/35 hover:bg-[#4cc38a]/20'
                  : 'bg-[#38a3b8]/12 text-[#38a3b8] border-[#38a3b8]/35 hover:bg-[#38a3b8]/20'
              }`}
            >
              {isClient ? (
                <Smartphone className="w-3.5 h-3.5 stroke-[1.6]" />
              ) : (
                <Server className="w-3.5 h-3.5 stroke-[1.6]" />
              )}
              <span>{isClient ? 'Client' : 'Hoster'}</span>
            </button>
          )}

          <div className="h-5 w-px bg-[#ededed]/[0.08] shrink-0 hidden md:block" />

          <nav
            aria-label="Receiver modes"
            className="hidden md:flex items-center gap-1 p-1 rounded-[10px] bg-[#0f0f10] border border-[#ededed]/[0.08]"
          >
            {modeButtons.map(({ id, label, shortcut, Icon }) => {
              const isSelected = viewMode === id;
              const isHardwareRunning = activeMode === id;
              const isLoading = busyMode === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onSelectMode(id)}
                  disabled={busyMode !== null}
                  className={`h-8 px-2.5 lg:px-3 rounded-[8px] flex items-center gap-2 text-[13px] font-medium transition-colors duration-150 cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-[#38a3b8] ${
                    isSelected
                      ? 'bg-[#232325] text-[#ededed] border border-[#ededed]/[0.12]'
                      : 'text-[#a1a1a6] hover:text-[#ededed] hover:bg-[#19191b] border border-transparent'
                  } ${isLoading ? 'opacity-65' : ''}`}
                >
                  <Icon
                    className={`w-4 h-4 stroke-[1.5] ${
                      isHardwareRunning
                        ? 'text-[#4cc38a]'
                        : isSelected
                          ? 'text-[#38a3b8]'
                          : 'text-[#85858b]'
                    }`}
                  />
                  <span>{isLoading ? 'Switching...' : label}</span>
                  <kbd className="hidden 2xl:inline-flex items-center justify-center min-w-[20px] h-5 px-1 text-[11px] font-mono-num text-[#85858b] bg-[#141415] border border-[#ededed]/[0.08] rounded-[4px]">
                    {shortcut}
                  </kbd>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Right: Hardware telemetry & controls */}
        <div className="flex items-center gap-2 shrink-0">
          {/* V4L Live status */}
          <div
            className="flex items-center gap-2 px-2.5 h-8 rounded-[8px] bg-[#19191b] border border-[#ededed]/[0.08]"
            title={status?.dongle_name || 'RTL-SDR Blog V4L'}
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${statusDotColor}`} />
            <span className="text-[12px] text-[#ededed] whitespace-nowrap">{statusText}</span>
            <span className="hidden lg:inline text-[12px] text-[#85858b] font-mono-num border-l border-[#ededed]/[0.08] pl-2">
              {sampleRateLabel}
            </span>
          </div>

          {/* Gain control (interactive for Hoster, read-only for Client) */}
          <div className="hidden sm:flex items-center gap-2 px-2.5 h-8 rounded-[8px] bg-[#19191b] border border-[#ededed]/[0.08]">
            <SlidersHorizontal className="w-4 h-4 text-[#85858b] stroke-[1.5] shrink-0" />
            <label htmlFor="topbar-gain" className="hidden lg:inline text-[12px] text-[#a1a1a6]">
              Gain
            </label>
            {!isClient && (
              <input
                id="topbar-gain"
                type="range"
                min={0}
                max={49.6}
                step={0.5}
                value={gainDraft}
                onChange={(e) => onGainDraftChange(parseFloat(e.target.value))}
                onMouseUp={(e) => onGainCommit(parseFloat((e.target as HTMLInputElement).value))}
                onTouchEnd={(e) => onGainCommit(parseFloat((e.target as HTMLInputElement).value))}
                onKeyUp={(e) => onGainCommit(parseFloat((e.target as HTMLInputElement).value))}
                className="hk-slider w-16 lg:w-20"
                aria-label="RF tuner gain in dB"
              />
            )}
            <span className="text-[12px] font-mono-num text-[#ededed] w-13 text-right">
              {gainDraft.toFixed(1)} dB
            </span>
          </div>

          {isClient ? (
            <div
              className="h-8 px-2.5 rounded-[8px] flex items-center gap-1.5 text-[12px] font-medium bg-[#19191b] text-[#a1a1a6] border border-[#ededed]/[0.08] whitespace-nowrap"
              title="Hardware controls locked in Client view"
            >
              <Lock className="w-3.5 h-3.5 text-[#4cc38a] stroke-[1.6]" />
              <span className="hidden md:inline">Client view</span>
            </div>
          ) : (
            <>
              {/* Eco / Pi Zero 2 W battery mode toggle */}
              <button
                type="button"
                onClick={() => void onToggleEcoMode(!ecoMode)}
                className={`h-8 px-2.5 rounded-[8px] flex items-center gap-1.5 text-[12px] font-medium border transition-colors duration-150 cursor-pointer whitespace-nowrap ${
                  ecoMode
                    ? 'bg-[#4cc38a]/15 text-[#4cc38a] border-[#4cc38a]/35'
                    : 'bg-[#19191b] text-[#a1a1a6] hover:text-[#ededed] border-[#ededed]/[0.08]'
                }`}
                title="Eco mode: 256 kS/s waterfall & 24 kHz audio for Pi Zero 2 W / battery"
              >
                <Leaf className="w-4 h-4 stroke-[1.5]" />
                <span className="hidden sm:inline">{ecoMode ? 'Eco on' : 'Eco'}</span>
              </button>

              {/* Bias-T guarded toggle */}
              <div className="relative" ref={popoverRef}>
                <button
                  type="button"
                  onClick={() => setBiasPopoverOpen((o) => !o)}
                  className={`h-8 px-2.5 rounded-[8px] flex items-center gap-1.5 text-[12px] font-medium border transition-colors duration-150 cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-[#38a3b8] ${
                    biasT
                      ? 'bg-[#d99b26]/15 text-[#d99b26] border-[#d99b26]/40'
                      : 'bg-[#19191b] text-[#a1a1a6] hover:text-[#ededed] border-[#ededed]/[0.08]'
                  }`}
                  title="Bias-T DC power (off by default)"
                >
                  <Zap className="w-4 h-4 stroke-[1.5]" />
                  <span className="hidden lg:inline">{biasT ? 'Bias-T on' : 'Bias-T off'}</span>
                </button>

                {biasPopoverOpen && (
                  <div
                    role="dialog"
                    aria-label="Bias-T power control"
                    className="absolute right-0 mt-2 w-80 p-4 rounded-[12px] bg-[#19191b] border border-[#ededed]/[0.14] shadow-xl z-50"
                  >
                    <div className="flex items-start gap-3">
                      <AlertTriangle className="w-4 h-4 text-[#d99b26] stroke-[1.5] shrink-0 mt-0.5" />
                      <div className="space-y-2">
                        <p className="text-[13px] font-medium text-[#ededed]">
                          Bias-T DC power (+4.5 V)
                        </p>
                        <p className="text-[12px] leading-[18px] text-[#a1a1a6]">
                          Keep Bias-T off for the stock telescopic dipole. Only enable Bias-T when a
                          powered LNA or active GPS patch antenna is connected.
                        </p>
                        <div className="pt-1 flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setBiasPopoverOpen(false)}
                            className="h-8 px-3 rounded-[8px] text-[12px] text-[#a1a1a6] hover:text-[#ededed] bg-[#232325] border border-[#ededed]/[0.08] cursor-pointer"
                          >
                            Cancel
                          </button>
                          {biasT ? (
                            <button
                              type="button"
                              disabled={biasSaving}
                              onClick={() => void handleConfirmBias(false)}
                              className="h-8 px-3 rounded-[8px] text-[12px] font-medium text-[#0f0f10] bg-[#ededed] hover:bg-white cursor-pointer"
                            >
                              Turn Bias-T off
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={biasSaving}
                              onClick={() => void handleConfirmBias(true)}
                              className="h-8 px-3 rounded-[8px] text-[12px] font-medium text-[#0f0f10] bg-[#d99b26] hover:bg-[#e5a934] cursor-pointer"
                            >
                              Enable for powered LNA
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Release for SDR++ */}
              <button
                type="button"
                onClick={onReleaseDongle}
                className="h-8 px-2.5 lg:px-3 rounded-[8px] flex items-center gap-2 text-[12px] font-medium bg-[#19191b] hover:bg-[#232325] text-[#ededed] border border-[#ededed]/[0.1] transition-colors duration-150 cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-[#38a3b8]"
                title="Stop active decoder and release USB interface for SDR++"
              >
                <Power className="w-4 h-4 text-[#85858b] stroke-[1.5]" />
                <span className="hidden md:inline">Release for SDR++</span>
              </button>

              {/* Kick other Hoster sessions */}
              {onKickOtherHosts && (
                <button
                  type="button"
                  onClick={() => void onKickOtherHosts()}
                  className="h-8 px-2.5 rounded-[8px] flex items-center gap-1.5 text-[12px] font-medium bg-[#19191b] hover:bg-[#e5484d]/15 text-[#ededed] hover:text-[#fca5a5] border border-[#ededed]/[0.1] hover:border-[#e5484d]/40 transition-colors duration-150 cursor-pointer whitespace-nowrap"
                  title={`Kick any other Hoster sessions (${activeHostSessions} active)`}
                >
                  <UserX className="w-4 h-4 text-[#d99b26] stroke-[1.5]" />
                  <span className="hidden xl:inline">Kick others</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Inline conflict / status recovery strip */}
      {(conflict || status?.released_for_sdrpp) && (
        <div
          className={`px-4 py-2 border-t flex items-center justify-between gap-4 text-[13px] ${
            conflict === 'device_missing'
              ? 'bg-[#e5484d]/10 border-[#e5484d]/25 text-[#ededed]'
              : conflict
                ? 'bg-[#d99b26]/10 border-[#d99b26]/25 text-[#ededed]'
                : 'bg-[#19191b] border-[#ededed]/[0.08] text-[#a1a1a6]'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle
              className={`w-4 h-4 shrink-0 stroke-[1.5] ${
                conflict === 'device_missing'
                  ? 'text-[#e5484d]'
                  : conflict
                    ? 'text-[#d99b26]'
                    : 'text-[#85858b]'
              }`}
            />
            <span className="leading-[18px] truncate">
              {conflict === 'sdrpp_busy' &&
                'SDR++.app holds the V4L USB interface — stop playback or quit SDR++ before starting a mode'}
              {conflict === 'usb_busy' &&
                (status?.last_error || 'V4L USB interface is held by another process — close it and retry')}
              {conflict === 'device_missing' &&
                'No RTL-SDR Blog V4L detected on USB — connect the dongle and retry'}
              {conflict === 'decoder_error' &&
                (status?.last_error || 'Decoder stopped unexpectedly — check antenna and gain, then retry')}
              {!conflict &&
                status?.released_for_sdrpp &&
                'Dongle released for SDR++ — open SDR++ now, or select a mode above to reclaim it'}
            </span>
          </div>
          {conflict && !isClient && (
            <button
              type="button"
              onClick={onRetry}
              className="h-7 px-3 rounded-[6px] text-[12px] font-medium bg-[#232325] hover:bg-[#2c2c2f] text-[#ededed] border border-[#ededed]/[0.12] shrink-0 cursor-pointer"
            >
              Retry
            </button>
          )}
        </div>
      )}
    </header>
  );
};
