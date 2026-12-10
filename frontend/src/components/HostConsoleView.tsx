import React, { useState } from 'react';
import {
  Check,
  Copy,
  Layers,
  Leaf,
  Power,
  Radio,
  Server,
  Usb,
  Users,
} from 'lucide-react';
import { HardwareStatus } from '../types';
import { BrowserHostUiState } from '../webusb/browserHostEngine';

interface HostConsoleViewProps {
  status: HardwareStatus | null;
  hostBaseUrl: string;
  onSwitchToBoth: () => void;
  onReleaseDongle: () => void;
  onToggleEcoMode: (enable: boolean) => Promise<void>;
  coachNode: React.ReactNode;
  webUsbSupported: boolean;
  browserHostState: BrowserHostUiState;
  onStartBrowserHost: () => void;
  onStopBrowserHost: () => void;
}

function formatFrequency(
  hz: number | null | undefined,
  mode: string,
  chatFreqHz?: number
): string {
  if (mode === 'adsb') return '1090.000 MHz (ADS-B)';
  if (mode === 'ais') return '161.975 / 162.025 MHz (AIS)';
  if (mode === 'gps') return '1575.420 MHz (GPS L1)';
  if (mode === 'chat') {
    const f = chatFreqHz || 433_920_000;
    return `${(f / 1_000_000).toFixed(3)} MHz (Flipper Chat RX)`;
  }
  if (!hz) return 'Standby';
  return `${(hz / 1_000_000).toFixed(3)} MHz`;
}

export const HostConsoleView: React.FC<HostConsoleViewProps> = ({
  status,
  hostBaseUrl,
  onSwitchToBoth,
  onReleaseDongle,
  onToggleEcoMode,
  coachNode,
  webUsbSupported,
  browserHostState,
  onStartBrowserHost,
  onStopBrowserHost,
}) => {
  const [copied, setCopied] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const shareUrl =
    hostBaseUrl ||
    (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8080');
  const relayCmd = `./start.sh --relay ${shareUrl}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCopyCmd = async () => {
    try {
      await navigator.clipboard.writeText(relayCmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const clientCount = status?.connected_clients ?? 1;
  const ecoMode = status?.eco_mode ?? false;
  const sampleRateLabel = status
    ? status.sample_rate_hz >= 1_000_000
      ? `${(status.sample_rate_hz / 1_000_000).toFixed(2)} MS/s`
      : `${Math.round(status.sample_rate_hz / 1000)} kS/s`
    : '2.40 MS/s';

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-[#0f0f10] p-4 md:p-6">
      <div className="max-w-5xl mx-auto space-y-5">
        {/* Header banner */}
        <div className="rounded-[14px] bg-[#141415] border border-[#ededed]/[0.08] p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-[12px] bg-[#38a3b8]/15 border border-[#38a3b8]/35 flex items-center justify-center text-[#38a3b8]">
              <Server className="w-5 h-5 stroke-[1.6]" />
            </div>
            <div>
              <h1 className="text-[18px] font-semibold tracking-tight text-[#ededed]">
                Hoster Hardware Station
              </h1>
              <p className="text-[13px] text-[#a1a1a6]">
                Lightweight host mode — maps &amp; audio UI paused here so Clients control the V4L
                smoothly.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onSwitchToBoth}
            className="h-9 px-4 rounded-[9px] inline-flex items-center gap-2 text-[13px] font-semibold bg-[#38a3b8] hover:bg-[#47b6cc] text-[#0f0f10] transition-colors cursor-pointer whitespace-nowrap"
          >
            <Layers className="w-4 h-4 stroke-[1.8]" />
            <span>Switch to Host + Client</span>
          </button>
        </div>

        {/* Status cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] p-4 space-y-1.5">
            <div className="flex items-center gap-2 text-[12px] text-[#85858b]">
              <Usb className="w-4 h-4 text-[#38a3b8]" />
              <span>Dongle Status</span>
            </div>
            <div className="text-[15px] font-semibold text-[#ededed] flex items-center gap-2">
              <span
                className={`w-2.5 h-2.5 rounded-full ${
                  status?.relay_mode && !status?.host_online
                    ? 'bg-[#d99b26]'
                    : status?.dongle_connected
                      ? 'bg-[#4cc38a]'
                      : 'bg-[#e5484d]'
                }`}
              />
              <span>
                {status?.relay_mode && !status?.host_online
                  ? 'Waiting for Hoster'
                  : status?.dongle_connected
                    ? 'V4L Connected'
                    : 'Disconnected'}
              </span>
            </div>
            <div className="text-[12px] text-[#85858b] truncate">
              {status?.dongle_name || 'RTL-SDR Blog V4L (R828S)'}
            </div>
          </div>

          <div className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] p-4 space-y-1.5">
            <div className="flex items-center gap-2 text-[12px] text-[#85858b]">
              <Radio className="w-4 h-4 text-[#4cc38a]" />
              <span>Active Receiver</span>
            </div>
            <div className="text-[15px] font-semibold text-[#ededed] uppercase">
              {status?.released_for_sdrpp ? 'Released (SDR++)' : status?.mode || 'idle'}
            </div>
            <div className="text-[12px] font-mono-num text-[#a1a1a6] truncate">
              {formatFrequency(status?.active_freq_hz, status?.mode || 'idle', status?.chat_freq_hz)}
            </div>
          </div>

          <div className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] p-4 space-y-1.5">
            <div className="flex items-center gap-2 text-[12px] text-[#85858b]">
              <Users className="w-4 h-4 text-[#a78bfa]" />
              <span>Connected Devices</span>
            </div>
            <div className="text-[20px] font-semibold font-mono-num text-[#ededed]">
              {clientCount}
            </div>
            <div className="text-[12px] text-[#85858b]">Live WebSocket status streams</div>
          </div>

          <div className="rounded-[12px] bg-[#141415] border border-[#ededed]/[0.08] p-4 space-y-1.5">
            <div className="text-[12px] text-[#85858b]">RF Settings</div>
            <div className="text-[15px] font-semibold font-mono-num text-[#ededed]">
              {status ? `${status.gain_db.toFixed(1)} dB · ${sampleRateLabel}` : '28.0 dB'}
            </div>
            <div className="text-[12px] text-[#85858b]">
              Bias-T {status?.bias_t ? 'ON' : 'OFF'} · Direct Sampling OFF
            </div>
          </div>
        </div>

        {/* Browser WebUSB Hoster (when on Relay Hub) */}
        {status?.relay_mode && (
          <div className="rounded-[14px] bg-[#141415] border border-[#38a3b8]/35 p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-2">
                <Usb className="w-4 h-4 text-[#38a3b8]" />
                <h2 className="text-[15px] font-semibold text-[#ededed]">
                  Browser USB Hoster (No Terminal Needed)
                </h2>
              </div>
              {browserHostState.status === 'hosting' ? (
                <p className="text-[13px] text-[#4cc38a]">
                  Hosting {browserHostState.deviceName || 'RTL-SDR Blog V4L'} directly from this
                  browser tab — stops automatically when you close this tab.
                </p>
              ) : webUsbSupported ? (
                <p className="text-[13px] text-[#a1a1a6]">
                  Plug your RTL-SDR Blog V4L into this computer and connect it via Chrome/Edge
                  WebUSB. No ./start.sh command required.
                </p>
              ) : (
                <p className="text-[13px] text-[#d99b26]">
                  WebUSB is unavailable in this browser. Open this page in Chrome, Edge, Brave, or
                  Arc to host directly from the browser.
                </p>
              )}
              {browserHostState.error && (
                <p className="text-[12px] text-[#e5484d]">{browserHostState.error}</p>
              )}
            </div>

            {browserHostState.status === 'hosting' ? (
              <button
                type="button"
                onClick={onStopBrowserHost}
                className="h-9 px-4 rounded-[9px] inline-flex items-center gap-2 text-[13px] font-semibold bg-[#e5484d]/15 hover:bg-[#e5484d]/25 text-[#e5484d] border border-[#e5484d]/35 cursor-pointer whitespace-nowrap"
              >
                <Power className="w-4 h-4" />
                <span>Stop Hosting &amp; Release USB</span>
              </button>
            ) : webUsbSupported ? (
              <button
                type="button"
                onClick={onStartBrowserHost}
                disabled={browserHostState.status === 'connecting'}
                className="h-9 px-4 rounded-[9px] inline-flex items-center gap-2 text-[13px] font-semibold bg-[#38a3b8] hover:bg-[#47b6cc] text-[#0f0f10] cursor-pointer whitespace-nowrap disabled:opacity-60"
              >
                <Usb className="w-4 h-4 stroke-[1.8]" />
                <span>
                  {browserHostState.status === 'connecting'
                    ? 'Connecting USB...'
                    : 'Connect USB V4L in Browser'}
                </span>
              </button>
            ) : null}
          </div>
        )}

        {/* Share URL + Quick Host Controls */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2 rounded-[14px] bg-[#141415] border border-[#ededed]/[0.08] p-5 space-y-4">
            <div className="space-y-1">
              <h2 className="text-[15px] font-semibold text-[#ededed]">
                {status?.relay_mode ? 'Portable / Headless Server CLI (Optional)' : 'Connect from Client'}
              </h2>
              <p className="text-[13px] text-[#a1a1a6]">
                {status?.relay_mode
                  ? status.host_online
                    ? `Hoster "${status.host_name || 'V4L Hoster'}" is streaming live to this relay hub. Open this URL on any phone or browser as Client.`
                    : 'For a portable headless server (e.g. Raspberry Pi) later, run this command where the V4L is plugged in:'
                  : 'Open this URL on your iPhone, iPad, or another browser and select Client to control ADS-B, AIS, Radio & Audio remotely.'}
              </p>
            </div>

            {status?.relay_mode && (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={relayCmd}
                  aria-label="Hoster bridge command"
                  className="flex-1 h-10 px-3 rounded-[9px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[12px] text-[#ededed]"
                />
                <button
                  type="button"
                  onClick={() => void handleCopyCmd()}
                  className="h-10 px-3.5 rounded-[9px] inline-flex items-center gap-2 text-[13px] font-medium bg-[#19191b] hover:bg-[#232325] text-[#ededed] border border-[#ededed]/[0.12] cursor-pointer whitespace-nowrap"
                >
                  {copiedCmd ? (
                    <>
                      <Check className="w-4 h-4 text-[#4cc38a]" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-4 h-4 text-[#a1a1a6]" />
                      <span>Copy Cmd</span>
                    </>
                  )}
                </button>
              </div>
            )}

            <div className="flex items-center gap-2">
              <input
                type="text"
                readOnly
                value={shareUrl}
                aria-label="Hoster URL"
                className="flex-1 h-10 px-3 rounded-[9px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[13px] text-[#ededed]"
              />
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="h-10 px-3.5 rounded-[9px] inline-flex items-center gap-2 text-[13px] font-medium bg-[#19191b] hover:bg-[#232325] text-[#ededed] border border-[#ededed]/[0.12] cursor-pointer whitespace-nowrap"
              >
                {copied ? (
                  <>
                    <Check className="w-4 h-4 text-[#4cc38a]" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-4 h-4 text-[#a1a1a6]" />
                    <span>Copy URL</span>
                  </>
                )}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-[#ededed]/[0.08]">
              <button
                type="button"
                onClick={() => void onToggleEcoMode(!ecoMode)}
                className={`h-9 px-3 rounded-[8px] inline-flex items-center gap-2 text-[12px] font-medium border cursor-pointer ${
                  ecoMode
                    ? 'bg-[#4cc38a]/15 text-[#4cc38a] border-[#4cc38a]/35'
                    : 'bg-[#19191b] text-[#ededed] border-[#ededed]/[0.1] hover:bg-[#232325]'
                }`}
              >
                <Leaf className="w-4 h-4" />
                <span>{ecoMode ? 'Eco Mode: ON' : 'Enable Eco Mode'}</span>
              </button>

              <button
                type="button"
                onClick={onReleaseDongle}
                className="h-9 px-3 rounded-[8px] inline-flex items-center gap-2 text-[12px] font-medium bg-[#19191b] hover:bg-[#232325] text-[#ededed] border border-[#ededed]/[0.1] cursor-pointer"
              >
                <Power className="w-4 h-4 text-[#85858b]" />
                <span>Release Dongle for SDR++</span>
              </button>
            </div>
          </div>

          <div className="rounded-[14px] bg-[#141415] border border-[#ededed]/[0.08] p-4">
            {coachNode}
          </div>
        </div>
      </div>
    </div>
  );
};
