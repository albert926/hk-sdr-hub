import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  KeyRound,
  Lock,
  Server,
  ShieldAlert,
  Smartphone,
  Waves,
} from 'lucide-react';
import { api, setHostToken } from '../api';
import { HardwareStatus } from '../types';

export type UserRole = 'host' | 'client';

interface RoleStarterModalProps {
  status: HardwareStatus | null;
  authNotice?: string | null;
  onHostAuthenticated: (activeSessions: number) => void;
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

export const RoleStarterModal: React.FC<RoleStarterModalProps> = ({
  status,
  authNotice,
  onHostAuthenticated,
  onSelectRole,
}) => {
  const [showHostAuth, setShowHostAuth] = useState(Boolean(authNotice));
  const [password, setPassword] = useState('');
  const [kickOthers, setKickOthers] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const hostLabel =
    typeof window !== 'undefined' && window.location.host ? window.location.host : 'sdr.local';
  const modeLabel = formatModeLabel(status);
  const dongleLive = Boolean(status?.dongle_connected && status.mode !== 'idle');

  const handleHostLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim()) {
      setErrorMsg('Enter your Hoster Master Password.');
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await api.loginHost(password, kickOthers);
      setHostToken(res.token);
      onHostAuthenticated(res.active_host_sessions);
      onSelectRole('host');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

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

        {authNotice && (
          <div className="flex items-start gap-2.5 p-3 rounded-[10px] bg-[#d99b26]/12 border border-[#d99b26]/35 text-[12px] text-[#ededed]">
            <AlertTriangle className="w-4 h-4 text-[#d99b26] shrink-0 mt-0.5" />
            <span>{authNotice}</span>
          </div>
        )}

        {!showHostAuth ? (
          <>
            <div className="space-y-1">
              <h1
                id="role-starter-title"
                className="text-[20px] sm:text-[22px] font-semibold tracking-tight text-[#ededed]"
              >
                How are you connecting?
              </h1>
              <p className="text-[13px] leading-[20px] text-[#a1a1a6]">
                Choose your role for this session. Hoster control is protected by your Master
                Password.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              {/* Hoster Card */}
              <button
                type="button"
                onClick={() => {
                  setErrorMsg(null);
                  setShowHostAuth(true);
                }}
                className="group text-left p-4 sm:p-5 rounded-[14px] bg-[#19191b] hover:bg-[#1f2226] border border-[#ededed]/[0.1] hover:border-[#38a3b8]/60 transition-all duration-200 active:scale-[0.99] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38a3b8] flex flex-col justify-between gap-4"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="w-10 h-10 rounded-[10px] bg-[#38a3b8]/15 border border-[#38a3b8]/30 flex items-center justify-center text-[#38a3b8]">
                      <Server className="w-5 h-5 stroke-[1.6]" />
                    </div>
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[#38a3b8]/15 text-[#38a3b8] border border-[#38a3b8]/30">
                      <KeyRound className="w-3 h-3" />
                      Master Password
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    <div className="text-[16px] font-semibold text-[#ededed] group-hover:text-white">
                      Hoster
                    </div>
                    <p className="text-[13px] leading-[19px] text-[#a1a1a6]">
                      Control the RTL-SDR V4L directly — switch modes (ADS-B / AIS / Radio / GPS),
                      adjust gain &amp; squelch, kick other sessions, or release for SDR++.
                    </p>
                  </div>
                </div>
                <div className="text-[12px] font-medium text-[#38a3b8] flex items-center justify-between pt-2 border-t border-[#ededed]/[0.06]">
                  <span>Hardware + Map + Audio</span>
                  <span className="transition-transform duration-200 group-hover:translate-x-0.5">
                    Unlock Hoster →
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
                      <Lock className="w-3 h-3" />
                      Read-Only View
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    <div className="text-[16px] font-semibold text-[#ededed] group-hover:text-white">
                      Client
                    </div>
                    <p className="text-[13px] leading-[19px] text-[#a1a1a6]">
                      Watch live aircraft &amp; ship maps, listen to the Hoster&apos;s radio audio
                      &amp; waterfall, and inspect targets — no password needed.
                    </p>
                  </div>
                </div>
                <div className="text-[12px] font-medium text-[#4cc38a] flex items-center justify-between pt-2 border-t border-[#ededed]/[0.06]">
                  <span>iPhone / iPad / Public Viewer</span>
                  <span className="transition-transform duration-200 group-hover:translate-x-0.5">
                    Join as Client →
                  </span>
                </div>
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleHostLogin} className="space-y-4 hk-view-enter">
            <div className="flex items-center justify-between gap-3">
              <div className="space-y-1">
                <h1
                  id="role-starter-title"
                  className="text-[19px] font-semibold tracking-tight text-[#ededed]"
                >
                  Unlock Hoster Control
                </h1>
                <p className="text-[13px] text-[#a1a1a6]">
                  Stored in <code className="font-mono-num text-[#ededed]">.hk_sdr_host_password</code>{' '}
                  on the server.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowHostAuth(false);
                  setErrorMsg(null);
                }}
                className="h-8 px-2.5 rounded-[8px] flex items-center gap-1.5 text-[12px] text-[#a1a1a6] hover:text-[#ededed] bg-[#19191b] border border-[#ededed]/[0.1] cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Back
              </button>
            </div>

            <div className="space-y-2">
              <label htmlFor="host-master-password" className="block text-[12px] font-medium text-[#a1a1a6]">
                Master Password
              </label>
              <input
                id="host-master-password"
                type="password"
                autoFocus
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter Master Password"
                className="w-full h-10 px-3 rounded-[9px] bg-[#0f0f10] border border-[#ededed]/[0.14] focus:border-[#38a3b8] focus:outline-none text-[14px] text-[#ededed] placeholder:text-[#85858b]"
              />
            </div>

            <label className="flex items-center gap-2.5 p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={kickOthers}
                onChange={(e) => setKickOthers(e.target.checked)}
                className="accent-[#38a3b8] w-4 h-4 rounded"
              />
              <ShieldAlert className="w-4 h-4 text-[#d99b26] shrink-0" />
              <span className="text-[12px] text-[#ededed]">
                Kick any other active Hoster sessions / bots when signing in
              </span>
            </label>

            {errorMsg && (
              <div className="p-2.5 rounded-[8px] bg-[#e5484d]/12 border border-[#e5484d]/35 text-[12px] text-[#fca5a5]">
                {errorMsg}
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => onSelectRole('client')}
                className="h-9 px-3.5 rounded-[9px] text-[13px] font-medium text-[#a1a1a6] hover:text-[#ededed] bg-[#19191b] border border-[#ededed]/[0.1] cursor-pointer"
              >
                Continue as Client instead
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="h-9 px-4 rounded-[9px] text-[13px] font-semibold bg-[#38a3b8] hover:bg-[#47b6cc] text-[#0f0f10] transition-colors cursor-pointer disabled:opacity-60"
              >
                {submitting ? 'Verifying...' : 'Unlock Hoster'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
