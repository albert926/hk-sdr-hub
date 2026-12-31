import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Layers,
  Leaf,
  MessageSquare,
  MoreHorizontal,
  Orbit,
  Palette,
  Pause,
  Plane,
  Play,
  Power,
  Radar,
  Radio,
  Satellite,
  Server,
  Ship,
  SlidersHorizontal,
  Smartphone,
  Sun,
  Users,
  Zap,
} from 'lucide-react';
import { THEMES, ThemeId } from '../theme';
import { AppMode, HardwareStatus, ViewMode } from '../types';
import { BrowserHostUiState } from '../webusb/browserHostEngine';
import { UserRole } from './RoleStarterModal';

interface TopBarProps {
  status: HardwareStatus | null;
  viewMode: ViewMode;
  busyMode: AppMode | null;
  userRole: UserRole | null;
  theme: ThemeId;
  onChangeTheme: (t: ThemeId) => void;
  onSwitchRole: () => void;
  gainDraft: number;
  onGainDraftChange: (v: number) => void;
  onGainCommit: (v: number) => void;
  onSelectMode: (mode: ViewMode) => void;
  onReleaseDongle: () => void;
  onResume: () => void;
  onToggleBiasT: (enable: boolean) => Promise<void>;
  onToggleEcoMode: (enable: boolean) => Promise<void>;
  onRetry: () => void;
  webUsbSupported: boolean;
  browserHostState: BrowserHostUiState;
  onStartBrowserHost: () => void;
  onStopBrowserHost: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  status,
  viewMode,
  busyMode,
  userRole,
  theme,
  onChangeTheme,
  onSwitchRole,
  gainDraft,
  onGainDraftChange,
  onGainCommit,
  onSelectMode,
  onReleaseDongle,
  onResume,
  onToggleBiasT,
  onToggleEcoMode,
  onRetry,
  webUsbSupported,
  browserHostState,
  onStartBrowserHost,
  onStopBrowserHost,
}) => {
  const [controlsOpen, setControlsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [confirmingBias, setConfirmingBias] = useState(false);
  const [biasSaving, setBiasSaving] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setControlsOpen(false);
        setConfirmingBias(false);
      }
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    if (controlsOpen || moreOpen) {
      document.addEventListener('mousedown', onDocClick);
    }
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [controlsOpen, moreOpen]);

  const activeMode = status?.mode ?? 'idle';
  const dongleConnected = status?.dongle_connected ?? false;
  const biasT = status?.bias_t ?? false;
  const ecoMode = status?.eco_mode ?? false;
  const conflict = status?.usb_conflict ?? null;

  let statusDotColor = 'bg-[#85858b]';
  let statusText = 'Checking';
  if (status) {
    if (status.relay_mode && !status.host_online) {
      statusDotColor = 'bg-[#d99b26]';
      statusText = 'No Hoster';
    } else if (!dongleConnected) {
      statusDotColor = 'bg-[#e5484d]';
      statusText = 'No V4L';
    } else if (conflict === 'sdrpp_busy' || conflict === 'usb_busy') {
      statusDotColor = 'bg-[#d99b26]';
      statusText = status.sdrpp_running ? 'SDR++ active' : 'USB busy';
    } else if (status.released_for_sdrpp) {
      statusDotColor = 'bg-[#85858b]';
      statusText = 'Paused';
    } else if (activeMode !== 'idle') {
      statusDotColor = 'bg-[#4cc38a]';
      statusText = 'Live';
    } else {
      statusDotColor = 'bg-[#4cc38a]';
      statusText = 'Ready';
    }
  }

  const sampleRateLabel = status
    ? status.sample_rate_hz >= 1_000_000
      ? `${(status.sample_rate_hz / 1_000_000).toFixed(1)} MS/s`
      : `${Math.round(status.sample_rate_hz / 1000)} kS/s`
    : '2.4 MS/s';

  const primaryModes: {
    id: ViewMode;
    label: string;
    Icon: React.FC<{ className?: string }>;
  }[] = [
    { id: 'adsb', label: 'ADS-B', Icon: Plane },
    { id: 'ais', label: 'Marine AIS', Icon: Ship },
    { id: 'radio', label: 'Radio', Icon: Radio },
    { id: 'satellite', label: 'Satellites', Icon: Orbit },
  ];

  const moreModes: {
    id: ViewMode;
    label: string;
    desc: string;
    Icon: React.FC<{ className?: string }>;
  }[] = [
    { id: 'scanner', label: 'Band Scanner', desc: 'Wideband RF sweep & peak hunter', Icon: Radar },
    { id: 'gps', label: 'GPS L1', desc: '1575.42 MHz PRN constellation', Icon: Satellite },
    { id: 'chat', label: 'Flipper Chat', desc: 'Sub-GHz GFSK encrypted RX chat', Icon: MessageSquare },
    { id: 'spaceweather', label: 'Space Weather', desc: 'Live NOAA solar flux & HF bands', Icon: Sun },
  ];

  const activeMoreItem = moreModes.find((m) => m.id === viewMode) ?? null;

  const isRunning = activeMode !== 'idle';
  const canTogglePause = Boolean(
    status && (!status.relay_mode || status.host_online || status.dongle_connected)
  );

  const handleConfirmBias = async (next: boolean) => {
    setBiasSaving(true);
    try {
      await onToggleBiasT(next);
      setConfirmingBias(false);
    } finally {
      setBiasSaving(false);
    }
  };

  return (
    <header className="shrink-0 hk-glass-bar border-b z-30 pt-[env(safe-area-inset-top)]">
      <div className="h-14 px-3 md:px-5 flex items-center justify-between gap-3">
        {/* Left: Brand + Role switcher */}
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <div className="w-7 h-7 rounded-lg bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] flex items-center justify-center">
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <circle cx="10" cy="13" r="1.8" fill="var(--hk-text)" />
                <path
                  d="M6.2 10.6a5.4 5.4 0 0 1 7.6 0M3.6 8a9 9 0 0 1 12.8 0"
                  stroke="var(--hk-text)"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
                <path
                  d="M10 14.75V18"
                  stroke="var(--hk-accent)"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                />
              </svg>
            </div>
            <span className="hidden sm:inline text-[14px] font-semibold tracking-tight text-[var(--hk-text)] whitespace-nowrap">
              HK SDR Hub
            </span>
          </div>

          {userRole && (
            <button
              type="button"
              onClick={onSwitchRole}
              title="Switch between Hoster, Client, and Host + Client"
              className="h-7 px-2.5 rounded-full flex items-center gap-1.5 text-[11px] font-medium bg-[var(--hk-surface)] hover:bg-[var(--hk-surface-raised)] text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] border border-[var(--hk-border)] transition-colors cursor-pointer whitespace-nowrap"
            >
              {userRole === 'client' ? (
                <Smartphone className="w-3.5 h-3.5 text-[#4cc38a] stroke-[1.6]" />
              ) : userRole === 'both' ? (
                <Layers className="w-3.5 h-3.5 text-[var(--hk-accent)] stroke-[1.6]" />
              ) : (
                <Server className="w-3.5 h-3.5 text-[var(--hk-accent)] stroke-[1.6]" />
              )}
              <span>
                {userRole === 'client'
                  ? 'Client'
                  : userRole === 'both'
                    ? 'Host + Client'
                    : 'Hoster'}
              </span>
            </button>
          )}
        </div>

        {/* Center: Clean segmented mode switcher + three-dots More categories */}
        <nav
          aria-label="Receiver modes"
          className="hidden md:flex items-center gap-1 p-1 rounded-full bg-[var(--hk-surface)] border border-[var(--hk-border)]"
        >
          {primaryModes.map(({ id, label, Icon }) => {
            const isSelected = viewMode === id;
            const isHardwareRunning = activeMode === id;
            const isLoading = busyMode === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelectMode(id)}
                disabled={busyMode !== null}
                className={`h-7 px-3 rounded-full flex items-center gap-1.5 text-[12px] font-medium transition-all duration-150 cursor-pointer whitespace-nowrap ${
                  isSelected
                    ? 'bg-[var(--hk-surface-raised)] text-[var(--hk-text)] border border-[var(--hk-border-strong)] shadow-xs'
                    : 'text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] border border-transparent'
                } ${isLoading ? 'opacity-60' : ''}`}
              >
                <Icon
                  className={`w-3.5 h-3.5 stroke-[1.6] ${
                    isHardwareRunning
                      ? 'text-[var(--hk-live)]'
                      : isSelected
                        ? 'text-[var(--hk-accent)]'
                        : 'text-[var(--hk-text-muted)]'
                  }`}
                />
                <span>{isLoading ? 'Switching...' : label}</span>
              </button>
            );
          })}

          {/* Three-dots More categories dropdown */}
          <div className="relative" ref={moreRef}>
            <button
              type="button"
              onClick={() => setMoreOpen((o) => !o)}
              aria-expanded={moreOpen}
              aria-label="More receiver categories"
              title="More categories: Band Scanner, GPS L1, Flipper Chat, Space Weather"
              className={`h-7 px-2.5 rounded-full flex items-center gap-1.5 text-[12px] font-medium transition-all duration-150 cursor-pointer whitespace-nowrap ${
                activeMoreItem || moreOpen
                  ? 'bg-[var(--hk-surface-raised)] text-[var(--hk-text)] border border-[var(--hk-border-strong)] shadow-xs'
                  : 'text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] border border-transparent'
              }`}
            >
              {activeMoreItem ? (
                <>
                  <activeMoreItem.Icon
                    className={`w-3.5 h-3.5 stroke-[1.6] ${
                      activeMode === activeMoreItem.id ? 'text-[var(--hk-live)]' : 'text-[var(--hk-accent)]'
                    }`}
                  />
                  <span>{activeMoreItem.label}</span>
                  <MoreHorizontal className="w-3.5 h-3.5 text-[var(--hk-text-muted)]" />
                </>
              ) : (
                <MoreHorizontal className="w-4 h-4" />
              )}
            </button>

            {moreOpen && (
              <div className="absolute right-0 mt-2 w-64 rounded-2xl hk-glass-panel border border-[var(--hk-border-strong)] shadow-2xl p-1.5 z-50 hk-modal-in">
                <div className="px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--hk-text-muted)]">
                  More Tools & Categories
                </div>
                {moreModes.map(({ id, label, desc, Icon }) => {
                  const isSelected = viewMode === id;
                  const isHardwareRunning = activeMode === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      disabled={busyMode !== null}
                      onClick={() => {
                        setMoreOpen(false);
                        onSelectMode(id);
                      }}
                      className={`w-full px-2.5 py-2 rounded-xl flex items-start gap-2.5 text-left cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-[var(--hk-surface-raised)] border border-[var(--hk-border-strong)]'
                          : 'hover:bg-white/[0.05] border border-transparent'
                      }`}
                    >
                      <div className="w-7 h-7 rounded-lg bg-[var(--hk-surface)] border border-[var(--hk-border)] flex items-center justify-center shrink-0 mt-0.5">
                        <Icon
                          className={`w-3.5 h-3.5 ${
                            isHardwareRunning
                              ? 'text-[var(--hk-live)]'
                              : isSelected
                                ? 'text-[var(--hk-accent)]'
                                : 'text-[var(--hk-text-secondary)]'
                          }`}
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold text-[var(--hk-text)] flex items-center gap-1.5">
                          <span>{label}</span>
                          {isHardwareRunning && (
                            <span className="w-1.5 h-1.5 rounded-full bg-[var(--hk-live)]" />
                          )}
                        </div>
                        <div className="text-[11px] text-[var(--hk-text-muted)] leading-snug">{desc}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </nav>

        {/* Right: Compact status pill + Unified Controls & Theme popover */}
        <div className="flex items-center gap-2 shrink-0">
          <div
            className="flex items-center gap-2 px-3 h-8 rounded-full bg-[var(--hk-surface)] border border-[var(--hk-border)] text-[12px]"
            title={`${status?.dongle_name || 'RTL-SDR Blog V4L'} · ${sampleRateLabel}`}
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${statusDotColor}`} />
            <span className="font-medium text-[var(--hk-text)] whitespace-nowrap">{statusText}</span>
            <span className="hidden sm:inline text-[var(--hk-text-muted)] font-mono-num border-l border-[var(--hk-border)] pl-2">
              {gainDraft.toFixed(0)} dB
            </span>
            {typeof status?.connected_clients === 'number' && status.connected_clients > 0 && (
              <span
                className="hidden lg:inline-flex items-center gap-1 text-[var(--hk-text-muted)] font-mono-num border-l border-[var(--hk-border)] pl-2"
                title="Connected clients"
              >
                <Users className="w-3.5 h-3.5" />
                {status.connected_clients}
              </span>
            )}
          </div>

          {canTogglePause && (
            <button
              type="button"
              disabled={busyMode !== null}
              onClick={() => {
                if (isRunning) {
                  onReleaseDongle();
                } else {
                  onResume();
                }
              }}
              title={isRunning ? 'Pause SDR & waterfall to cool down' : 'Resume SDR receiver'}
              aria-label={isRunning ? 'Pause SDR receiver' : 'Resume SDR receiver'}
              className={`h-8 px-2.5 sm:px-3 rounded-full flex items-center gap-1.5 text-[12px] font-medium border transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60 ${
                isRunning
                  ? 'bg-[var(--hk-surface)] hover:bg-[var(--hk-surface-raised)] text-[var(--hk-text)] border-[var(--hk-border)]'
                  : 'bg-[var(--hk-accent)] text-[var(--hk-accent-fg)] border-transparent'
              }`}
            >
              {isRunning ? (
                <>
                  <Pause className="w-3.5 h-3.5 text-[#d99b26] stroke-[1.8]" />
                  <span className="hidden sm:inline">Pause</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-current stroke-[1.6]" />
                  <span>Resume</span>
                </>
              )}
            </button>
          )}

          <div className="relative" ref={popoverRef}>
            <button
              type="button"
              onClick={() => {
                setControlsOpen((o) => !o);
                setConfirmingBias(false);
              }}
              className={`h-8 px-3 rounded-full flex items-center gap-1.5 text-[12px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                controlsOpen || biasT || ecoMode
                  ? 'bg-[var(--hk-surface-raised)] text-[var(--hk-text)] border-[var(--hk-border-strong)]'
                  : 'bg-[var(--hk-surface)] text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] border-[var(--hk-border)]'
              }`}
              aria-expanded={controlsOpen}
              aria-label="Open hardware controls and theme settings"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-[var(--hk-accent)] stroke-[1.6]" />
              <span className="hidden sm:inline">Controls</span>
            </button>

            {controlsOpen && (
              <div
                role="dialog"
                aria-label="Controls and Theme"
                className="absolute right-0 mt-2.5 w-80 p-4 rounded-2xl hk-glass-panel z-50 space-y-4 hk-modal-in"
              >
                {/* Theme Switcher */}
                <div className="space-y-2">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--hk-text-secondary)]">
                    <Palette className="w-3.5 h-3.5 text-[var(--hk-accent)]" />
                    <span>Interface theme</span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {THEMES.map((t) => {
                      const active = theme === t.id;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => onChangeTheme(t.id)}
                          className={`h-8 px-2 rounded-lg text-[11px] font-medium border transition-all cursor-pointer truncate ${
                            active
                              ? 'bg-[var(--hk-accent)] text-[var(--hk-accent-fg)] border-transparent'
                              : 'bg-[var(--hk-surface)] text-[var(--hk-text-secondary)] hover:text-[var(--hk-text)] border-[var(--hk-border)]'
                          }`}
                          title={t.description}
                        >
                          {t.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* RF Gain Slider */}
                <div className="space-y-2 pt-3 border-t border-[var(--hk-border)]">
                  <div className="flex items-center justify-between text-[12px]">
                    <label htmlFor="controls-gain" className="font-medium text-[var(--hk-text-secondary)]">
                      RF Tuner Gain
                    </label>
                    <span className="font-mono-num font-semibold text-[var(--hk-text)]">
                      {gainDraft.toFixed(1)} dB
                    </span>
                  </div>
                  <input
                    id="controls-gain"
                    type="range"
                    min={0}
                    max={49.6}
                    step={0.5}
                    value={gainDraft}
                    onChange={(e) => onGainDraftChange(parseFloat(e.target.value))}
                    onMouseUp={(e) => onGainCommit(parseFloat((e.target as HTMLInputElement).value))}
                    onTouchEnd={(e) => onGainCommit(parseFloat((e.target as HTMLInputElement).value))}
                    onKeyUp={(e) => onGainCommit(parseFloat((e.target as HTMLInputElement).value))}
                    className="hk-slider w-full"
                  />
                  <div className="flex items-center justify-between text-[11px] font-mono-num text-[var(--hk-text-muted)]">
                    <span>{sampleRateLabel}</span>
                    <span>Direct sampling OFF</span>
                  </div>
                </div>

                {/* Eco + Bias-T switches */}
                <div className="space-y-2 pt-3 border-t border-[var(--hk-border)]">
                  <button
                    type="button"
                    onClick={() => void onToggleEcoMode(!ecoMode)}
                    className="w-full px-3 py-2 rounded-xl bg-[var(--hk-surface)] hover:bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] flex items-center justify-between text-[12px] cursor-pointer"
                  >
                    <span className="flex items-center gap-2 font-medium text-[var(--hk-text)]">
                      <Leaf className={`w-4 h-4 ${ecoMode ? 'text-[var(--hk-live)]' : 'text-[var(--hk-text-muted)]'}`} />
                      Eco battery mode
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                        ecoMode
                          ? 'bg-[#4cc38a]/20 text-[var(--hk-live)]'
                          : 'text-[var(--hk-text-muted)]'
                      }`}
                    >
                      {ecoMode ? 'ON' : 'OFF'}
                    </span>
                  </button>

                  {!confirmingBias ? (
                    <button
                      type="button"
                      onClick={() => (biasT ? void handleConfirmBias(false) : setConfirmingBias(true))}
                      disabled={biasSaving}
                      className="w-full px-3 py-2 rounded-xl bg-[var(--hk-surface)] hover:bg-[var(--hk-surface-raised)] border border-[var(--hk-border)] flex items-center justify-between text-[12px] cursor-pointer"
                    >
                      <span className="flex items-center gap-2 font-medium text-[var(--hk-text)]">
                        <Zap className={`w-4 h-4 ${biasT ? 'text-[var(--hk-warn)]' : 'text-[var(--hk-text-muted)]'}`} />
                        Bias-T (+4.5 V)
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                          biasT
                            ? 'bg-[#d99b26]/20 text-[var(--hk-warn)]'
                            : 'text-[var(--hk-text-muted)]'
                        }`}
                      >
                        {biasT ? 'ON (Click to turn off)' : 'OFF'}
                      </span>
                    </button>
                  ) : (
                    <div className="p-3 rounded-xl bg-[#d99b26]/12 border border-[#d99b26]/35 space-y-2">
                      <p className="text-[11px] leading-[16px] text-[var(--hk-text)]">
                        Keep Bias-T off for the stock dipole. Only enable for a powered LNA or active GPS antenna.
                      </p>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmingBias(false)}
                          className="h-7 px-2.5 rounded-lg text-[11px] text-[var(--hk-text-secondary)] bg-[var(--hk-surface)] border border-[var(--hk-border)] cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={biasSaving}
                          onClick={() => void handleConfirmBias(true)}
                          className="h-7 px-2.5 rounded-lg text-[11px] font-semibold bg-[#d99b26] text-[#0f0f10] cursor-pointer"
                        >
                          Enable Bias-T
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Release Dongle */}
                <button
                  type="button"
                  onClick={() => {
                    setControlsOpen(false);
                    onReleaseDongle();
                  }}
                  className="w-full h-9 px-3 rounded-xl flex items-center justify-center gap-2 text-[12px] font-medium bg-[var(--hk-surface)] hover:bg-[var(--hk-surface-raised)] text-[var(--hk-text)] border border-[var(--hk-border)] transition-colors cursor-pointer"
                >
                  <Power className="w-3.5 h-3.5 text-[var(--hk-text-muted)]" />
                  <span>Release Dongle for SDR++</span>
                </button>

                {browserHostState.status === 'hosting' && (
                  <button
                    type="button"
                    onClick={() => {
                      setControlsOpen(false);
                      onStopBrowserHost();
                    }}
                    className="w-full h-9 px-3 rounded-xl flex items-center justify-center gap-2 text-[12px] font-medium bg-[#e5484d]/15 hover:bg-[#e5484d]/25 text-[#e5484d] border border-[#e5484d]/30 transition-colors cursor-pointer"
                  >
                    <Power className="w-3.5 h-3.5" />
                    <span>Stop Browser USB Hosting</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Inline conflict / status recovery strip */}
      {(conflict || status?.released_for_sdrpp || (status?.relay_mode && !status?.host_online)) && (
        <div
          className={`px-4 py-2 border-t border-[var(--hk-border)] flex items-center justify-between gap-4 text-[12px] ${
            conflict === 'device_missing'
              ? 'bg-[#e5484d]/10 text-[var(--hk-text)]'
              : conflict || (status?.relay_mode && !status?.host_online)
                ? 'bg-[#d99b26]/10 text-[var(--hk-text)]'
                : 'bg-[var(--hk-surface)] text-[var(--hk-text-secondary)]'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle
              className={`w-4 h-4 shrink-0 stroke-[1.5] ${
                conflict === 'device_missing'
                  ? 'text-[var(--hk-danger)]'
                  : conflict || (status?.relay_mode && !status?.host_online)
                    ? 'text-[var(--hk-warn)]'
                    : 'text-[var(--hk-text-muted)]'
              }`}
            />
            <span className="truncate">
              {conflict === 'sdrpp_busy' &&
                'SDR++.app holds the V4L USB interface — stop playback or quit SDR++ before starting a mode'}
              {conflict === 'usb_busy' &&
                (status?.last_error || 'V4L USB interface is held by another process — close it and retry')}
              {(conflict === 'host_offline' || (status?.relay_mode && !status?.host_online)) &&
                (browserHostState.error ||
                  status?.last_error ||
                  'No Hoster online — connect your USB V4L directly in Chrome/Edge or run ./start.sh --relay')}
              {conflict === 'device_missing' &&
                !(status?.relay_mode && !status?.host_online) &&
                (status?.last_error || 'No RTL-SDR Blog V4L detected on USB — connect the dongle and retry')}
              {conflict === 'decoder_error' &&
                (status?.last_error || 'Decoder stopped unexpectedly — check antenna and gain, then retry')}
              {!conflict &&
                !(status?.relay_mode && !status?.host_online) &&
                status?.released_for_sdrpp &&
                'SDR & backend paused — dongle idle to stay cool. Press Resume to start receiving.'}
            </span>
          </div>
          {(conflict === 'host_offline' || (status?.relay_mode && !status?.host_online)) ? (
            webUsbSupported ? (
              <button
                type="button"
                onClick={onStartBrowserHost}
                disabled={browserHostState.status === 'connecting'}
                className="h-7 px-3 rounded-lg text-[12px] font-semibold bg-[var(--hk-accent)] text-[var(--hk-accent-fg)] shrink-0 cursor-pointer disabled:opacity-60"
              >
                {browserHostState.status === 'connecting' ? 'Connecting...' : 'Connect USB V4L'}
              </button>
            ) : (
              <button
                type="button"
                onClick={onRetry}
                className="h-7 px-3 rounded-lg text-[12px] font-medium bg-[var(--hk-surface-raised)] text-[var(--hk-text)] border border-[var(--hk-border)] shrink-0 cursor-pointer"
              >
                Retry
              </button>
            )
          ) : conflict ? (
            <button
              type="button"
              onClick={onRetry}
              className="h-7 px-3 rounded-lg text-[12px] font-medium bg-[var(--hk-surface-raised)] text-[var(--hk-text)] border border-[var(--hk-border)] shrink-0 cursor-pointer"
            >
              Retry
            </button>
          ) : (
            status?.released_for_sdrpp && (
              <button
                type="button"
                onClick={onResume}
                disabled={busyMode !== null}
                className="h-7 px-3 rounded-lg text-[12px] font-semibold bg-[var(--hk-accent)] text-[var(--hk-accent-fg)] shrink-0 cursor-pointer disabled:opacity-60"
              >
                Resume
              </button>
            )
          )}
        </div>
      )}
    </header>
  );
};
