import React, { useEffect, useState } from 'react';
import {
  Bell,
  CheckCheck,
  Clock,
  Eye,
  EyeOff,
  History,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import {
  AlertEvent,
  RecordedTrackSummary,
  TrackKind,
  WatchRule,
} from '../types';

export interface WatchDraftPrefill {
  target_id: string;
  label: string;
  nonce: number;
}

interface TrackerDrawerSectionProps {
  kind: TrackKind;
  tab: 'watch' | 'history';
  prefill?: WatchDraftPrefill | null;
  alertRefreshTick: number;
  activePlaybackId: string | null;
  wholeMapActive?: boolean;
  onPlayTrack: (targetId: string, sinceHours: number) => void;
  onPlayWholeMap: (sinceHours: number, watchedOnly: boolean) => void;
  onSelectTarget?: (targetId: string) => void;
}

function formatAge(ts: number): string {
  if (!ts) return '—';
  const diff = Math.max(0, Math.round(Date.now() / 1000 - ts));
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(ts * 1000).toLocaleDateString();
}

function formatEventTag(eventType: string): { label: string; color: string } {
  switch (eventType) {
    case 'started_moving':
      return { label: 'Moving', color: '#4cc38a' };
    case 'stopped_moving':
      return { label: 'Stopped', color: '#d99b26' };
    case 'appeared':
      return { label: 'Appeared', color: '#38a3b8' };
    case 'alt_below':
      return { label: 'Low Alt', color: '#d99b26' };
    case 'alt_above':
      return { label: 'High Alt', color: '#7cc4d3' };
    case 'speed_below':
      return { label: 'Slow', color: '#d99b26' };
    case 'speed_above':
      return { label: 'Fast', color: '#38a3b8' };
    case 'near_receiver':
      return { label: 'Nearby', color: '#4cc38a' };
    default:
      return { label: eventType, color: '#a1a1a6' };
  }
}

export const TrackerDrawerSection: React.FC<TrackerDrawerSectionProps> = ({
  kind,
  tab,
  prefill,
  alertRefreshTick,
  activePlaybackId,
  wholeMapActive = false,
  onPlayTrack,
  onPlayWholeMap,
  onSelectTarget,
}) => {
  const defaultMoveKt = kind === 'ais' ? '0.5' : '20';
  const defaultWebhookUrl =
    kind === 'ais'
      ? 'https://chat.youreallyneedalife.fyi/hookshot/webhook/e0688be8-4ff0-4b2d-b03b-939ae8da80b8'
      : 'https://chat.youreallyneedalife.fyi/hookshot/webhook/18c82b89-6670-4261-ae52-8b7841bf3634';

  const [rules, setRules] = useState<WatchRule[]>([]);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [tracks, setTracks] = useState<RecordedTrackSummary[]>([]);
  const [loading, setLoading] = useState(false);

  const [showForm, setShowForm] = useState(false);
  const [targetId, setTargetId] = useState('*');
  const [label, setLabel] = useState('');
  const [alertMove, setAlertMove] = useState(true);
  const [alertStop, setAlertStop] = useState(true);
  const [alertAppear, setAlertAppear] = useState(true);
  const [moveSpeedKt, setMoveSpeedKt] = useState(defaultMoveKt);
  const [minAltFt, setMinAltFt] = useState('');
  const [maxAltFt, setMaxAltFt] = useState('');
  const [minSpeedKt, setMinSpeedKt] = useState('');
  const [maxSpeedKt, setMaxSpeedKt] = useState('');
  const [maxDistNm, setMaxDistNm] = useState('');
  const [webhookUrl, setWebhookUrl] = useState(defaultWebhookUrl);
  const [savingRule, setSavingRule] = useState(false);

  const [sinceHours, setSinceHours] = useState<number>(24);
  const [watchedOnly, setWatchedOnly] = useState<boolean>(false);

  const refreshWatchData = async () => {
    try {
      const [rulesRes, alertsRes] = await Promise.all([
        api.getWatchRules(kind),
        api.getTrackerAlerts(kind, 80),
      ]);
      setRules(rulesRes.rules || []);
      setAlerts(alertsRes.alerts || []);
    } catch {
      // ignore transient errors
    }
  };

  const refreshTracks = async () => {
    setLoading(true);
    try {
      const res = await api.getRecordedTracks(kind, watchedOnly, sinceHours, 120);
      setTracks(res.tracks || []);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (tab === 'watch') {
      void refreshWatchData();
    } else {
      void refreshTracks();
    }
  }, [tab, kind, sinceHours, watchedOnly, alertRefreshTick]);

  useEffect(() => {
    setWebhookUrl(defaultWebhookUrl);
  }, [defaultWebhookUrl]);

  useEffect(() => {
    if (!prefill) return;
    setTargetId(prefill.target_id);
    setLabel(prefill.label);
    setAlertMove(true);
    setAlertStop(true);
    setAlertAppear(true);
    setWebhookUrl(defaultWebhookUrl);
    setShowForm(true);
  }, [prefill?.nonce, defaultWebhookUrl]);

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingRule(true);
    try {
      const numOrNull = (s: string) => {
        const trimmed = s.trim();
        if (!trimmed) return null;
        const n = Number(trimmed);
        return Number.isFinite(n) ? n : null;
      };
      await api.saveWatchRule({
        kind,
        target_id: targetId.trim() || '*',
        label: label.trim() || (targetId.trim() === '*' ? `All ${kind.toUpperCase()}` : targetId.trim()),
        enabled: true,
        alert_on_move: alertMove,
        alert_on_stop: alertStop,
        alert_on_appear: alertAppear,
        move_speed_kt: numOrNull(moveSpeedKt) ?? (kind === 'ais' ? 0.5 : 20),
        min_alt_ft: kind === 'adsb' ? numOrNull(minAltFt) : null,
        max_alt_ft: kind === 'adsb' ? numOrNull(maxAltFt) : null,
        min_speed_kt: numOrNull(minSpeedKt),
        max_speed_kt: numOrNull(maxSpeedKt),
        max_dist_nm: numOrNull(maxDistNm),
        webhook_url: webhookUrl.trim(),
      });
      setShowForm(false);
      await refreshWatchData();
    } finally {
      setSavingRule(false);
    }
  };

  const handleToggleRule = async (rule: WatchRule) => {
    await api.saveWatchRule({ ...rule, enabled: !rule.enabled });
    await refreshWatchData();
  };

  const handleDeleteRule = async (id: string) => {
    await api.deleteWatchRule(id);
    await refreshWatchData();
  };

  const handleAckAlerts = async () => {
    await api.ackTrackerAlerts(kind);
    await refreshWatchData();
  };

  const handleClearAlerts = async () => {
    await api.clearTrackerAlerts(kind);
    await refreshWatchData();
  };

  const handleDeleteTrack = async (tid: string) => {
    await api.deleteTrack(kind, tid);
    await refreshTracks();
  };

  if (tab === 'watch') {
    const unreadCount = alerts.filter((a) => !a.acknowledged).length;
    return (
      <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[12px] text-[#a1a1a6]">
            Runs on server 24/7 even when this tab is closed.
          </div>
          <button
            type="button"
            onClick={() => setShowForm((s) => !s)}
            className="h-7 px-2.5 rounded-[7px] bg-[#232325] hover:bg-[#2c2c30] border border-[#ededed]/[0.1] text-[12px] text-[#ededed] flex items-center gap-1 shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-[#38a3b8]" />
            <span>{showForm ? 'Cancel' : 'Add rule'}</span>
          </button>
        </div>

        {showForm && (
          <form
            onSubmit={(e) => void handleSaveRule(e)}
            className="p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.1] space-y-2.5 text-[12px]"
          >
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-[11px] text-[#85858b]">
                  {kind === 'ais' ? 'MMSI / Ship or *' : 'ICAO / Callsign or *'}
                </span>
                <input
                  type="text"
                  value={targetId}
                  onChange={(e) => setTargetId(e.target.value)}
                  placeholder={kind === 'ais' ? '477123400 or *' : 'CPA101 or *'}
                  className="w-full h-7 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[#ededed] focus:outline-none focus:border-[#38a3b8]"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#85858b]">Rule label</span>
                <input
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="My Target"
                  className="w-full h-7 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] text-[#ededed] focus:outline-none focus:border-[#38a3b8]"
                />
              </label>
            </div>

            <div className="flex flex-wrap gap-x-3 gap-y-1.5 text-[11px] text-[#ededed]">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={alertMove}
                  onChange={(e) => setAlertMove(e.target.checked)}
                  className="accent-[#38a3b8]"
                />
                <span>Starts moving</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={alertStop}
                  onChange={(e) => setAlertStop(e.target.checked)}
                  className="accent-[#38a3b8]"
                />
                <span>Stops moving</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={alertAppear}
                  onChange={(e) => setAlertAppear(e.target.checked)}
                  className="accent-[#38a3b8]"
                />
                <span>Appears</span>
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-[11px] text-[#85858b]">Move threshold (kt)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={moveSpeedKt}
                  onChange={(e) => setMoveSpeedKt(e.target.value)}
                  className="w-full h-7 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[#ededed]"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#85858b]">Within distance (nm)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="optional"
                  value={maxDistNm}
                  onChange={(e) => setMaxDistNm(e.target.value)}
                  className="w-full h-7 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[#ededed]"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#85858b]">Min speed (kt)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="optional"
                  value={minSpeedKt}
                  onChange={(e) => setMinSpeedKt(e.target.value)}
                  className="w-full h-7 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[#ededed]"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#85858b]">Max speed (kt)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="optional"
                  value={maxSpeedKt}
                  onChange={(e) => setMaxSpeedKt(e.target.value)}
                  className="w-full h-7 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[#ededed]"
                />
              </label>
              {kind === 'adsb' && (
                <>
                  <label className="space-y-1">
                    <span className="text-[11px] text-[#85858b]">Min alt (ft)</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="e.g. 3000"
                      value={minAltFt}
                      onChange={(e) => setMinAltFt(e.target.value)}
                      className="w-full h-7 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[#ededed]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-[#85858b]">Max alt (ft)</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="e.g. 35000"
                      value={maxAltFt}
                      onChange={(e) => setMaxAltFt(e.target.value)}
                      className="w-full h-7 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] font-mono-num text-[#ededed]"
                    />
                  </label>
                </>
              )}
            </div>

            <label className="block space-y-1">
              <span className="text-[11px] text-[#85858b]">Push webhook (Discord / ntfy.sh / URL, optional)</span>
              <input
                type="url"
                placeholder="https://ntfy.sh/my-topic or Discord webhook"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                className="w-full h-7 px-2 rounded-[6px] bg-[#0f0f10] border border-[#ededed]/[0.1] text-[#ededed]"
              />
            </label>

            <button
              type="submit"
              disabled={savingRule}
              className="w-full h-7 rounded-[7px] bg-[#38a3b8] hover:opacity-95 text-[#0f0f10] font-semibold cursor-pointer disabled:opacity-50"
            >
              {savingRule ? 'Saving...' : 'Save watch rule'}
            </button>
          </form>
        )}

        {/* Active watch rules */}
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-[#85858b]">
            Watch rules ({rules.length})
          </div>
          {rules.length === 0 ? (
            <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.06] text-[12px] text-[#85858b]">
              No {kind.toUpperCase()} rules yet. Click a target on the map and press <strong className="text-[#ededed]">Watch</strong>, or click <strong className="text-[#ededed]">Add rule</strong> above.
            </div>
          ) : (
            rules.map((r) => {
              const conds: string[] = [];
              if (r.alert_on_move) conds.push(`Move >=${r.move_speed_kt}kt`);
              if (r.alert_on_stop) conds.push(`Stop <${r.move_speed_kt}kt`);
              if (r.alert_on_appear) conds.push('Appear');
              if (r.min_alt_ft !== null) conds.push(`Alt <=${r.min_alt_ft}ft`);
              if (r.max_alt_ft !== null) conds.push(`Alt >=${r.max_alt_ft}ft`);
              if (r.min_speed_kt !== null) conds.push(`Spd <=${r.min_speed_kt}kt`);
              if (r.max_speed_kt !== null) conds.push(`Spd >=${r.max_speed_kt}kt`);
              if (r.max_dist_nm !== null) conds.push(`<=${r.max_dist_nm}nm`);
              return (
                <div
                  key={r.id}
                  className="p-2.5 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08] flex items-start justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium text-[#ededed] truncate flex items-center gap-1.5">
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          r.enabled ? 'bg-[#4cc38a]' : 'bg-[#85858b]'
                        }`}
                      />
                      <span className="truncate">{r.label}</span>
                      <span className="text-[11px] font-mono-num text-[#85858b]">
                        ({r.target_id})
                      </span>
                    </div>
                    <div className="text-[11px] text-[#a1a1a6] mt-0.5 truncate">
                      {conds.join(' · ') || 'No triggers enabled'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {r.target_id !== '*' && (
                      <button
                        type="button"
                        onClick={() => onPlayTrack(r.target_id, sinceHours)}
                        title="Playback recorded route"
                        className="w-6 h-6 rounded-[6px] bg-[#232325] hover:bg-[#2c2c30] text-[#38a3b8] flex items-center justify-center cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleToggleRule(r)}
                      title={r.enabled ? 'Pause rule' : 'Enable rule'}
                      className="w-6 h-6 rounded-[6px] bg-[#232325] hover:bg-[#2c2c30] text-[#a1a1a6] flex items-center justify-center cursor-pointer"
                    >
                      {r.enabled ? <Eye className="w-3 h-3 text-[#4cc38a]" /> : <EyeOff className="w-3 h-3" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteRule(r.id)}
                      title="Delete rule"
                      className="w-6 h-6 rounded-[6px] bg-[#232325] hover:bg-[#2c2c30] text-[#a1a1a6] hover:text-[#e05d5d] flex items-center justify-center cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Triggered alerts log */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-wider text-[#85858b] flex items-center gap-1">
              <Bell className="w-3 h-3" />
              <span>Alerts ({unreadCount} unread)</span>
            </span>
            {alerts.length > 0 && (
              <div className="flex items-center gap-1.5 text-[11px]">
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleAckAlerts()}
                    className="text-[#38a3b8] hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <CheckCheck className="w-3 h-3" />
                    <span>Mark read</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleClearAlerts()}
                  className="text-[#85858b] hover:text-[#ededed] cursor-pointer"
                >
                  Clear
                </button>
              </div>
            )}
          </div>

          {alerts.length === 0 ? (
            <div className="p-3 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.06] text-[12px] text-[#85858b]">
              No triggered alerts yet.
            </div>
          ) : (
            <div className="space-y-1.5">
              {alerts.map((ev) => {
                const tag = formatEventTag(ev.event_type);
                return (
                  <div
                    key={ev.id}
                    className={`p-2.5 rounded-[10px] border text-[12px] ${
                      ev.acknowledged
                        ? 'bg-[#141415] border-[#ededed]/[0.06] text-[#a1a1a6]'
                        : 'bg-[#19191b] border-[#38a3b8]/40 text-[#ededed]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="px-1.5 py-0.5 rounded-[4px] text-[10px] font-medium"
                        style={{
                          backgroundColor: `${tag.color}22`,
                          color: tag.color,
                        }}
                      >
                        {tag.label}
                      </span>
                      <span className="text-[11px] font-mono-num text-[#85858b]">
                        {new Date(ev.ts * 1000).toLocaleTimeString()}
                      </span>
                    </div>
                    <div className="mt-1 leading-[17px]">{ev.message}</div>
                    <div className="mt-1.5 flex items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        onClick={() => onPlayTrack(ev.target_id, 24)}
                        className="text-[#38a3b8] hover:underline flex items-center gap-1 cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                        <span>Play route</span>
                      </button>
                      {onSelectTarget && (
                        <button
                          type="button"
                          onClick={() => onSelectTarget(ev.target_id)}
                          className="text-[#a1a1a6] hover:text-[#ededed] cursor-pointer"
                        >
                          Inspect live
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  // History & Playback tab
  return (
    <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1 bg-[#141415] p-0.5 rounded-[8px] border border-[#ededed]/[0.08]">
          {[
            { label: '1h', hrs: 1 },
            { label: '6h', hrs: 6 },
            { label: '24h', hrs: 24 },
            { label: '7d', hrs: 168 },
            { label: 'All', hrs: 0 },
          ].map((opt) => (
            <button
              key={opt.label}
              type="button"
              onClick={() => setSinceHours(opt.hrs)}
              className={`px-2 py-1 rounded-[6px] text-[11px] font-mono-num cursor-pointer ${
                sinceHours === opt.hrs
                  ? 'bg-[#232325] text-[#ededed]'
                  : 'text-[#85858b] hover:text-[#ededed]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => void refreshTracks()}
          className="h-7 px-2 rounded-[7px] bg-[#19191b] hover:bg-[#232325] border border-[#ededed]/[0.08] text-[#a1a1a6] hover:text-[#ededed] flex items-center gap-1 text-[11px] cursor-pointer"
          title="Refresh recorded tracks"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <label className="flex items-center justify-between px-2.5 py-1.5 rounded-[8px] bg-[#141415] border border-[#ededed]/[0.06] text-[12px] text-[#a1a1a6] cursor-pointer">
        <span>Watched targets only</span>
        <input
          type="checkbox"
          checked={watchedOnly}
          onChange={(e) => setWatchedOnly(e.target.checked)}
          className="accent-[#38a3b8]"
        />
      </label>

      {tracks.length > 0 && (
        <button
          type="button"
          onClick={() => onPlayWholeMap(sinceHours, watchedOnly)}
          className={`w-full h-8 px-3 rounded-[9px] text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
            wholeMapActive
              ? 'bg-[#d99b26] text-[#0f0f10]'
              : 'bg-[#38a3b8] hover:opacity-95 text-[#0f0f10]'
          }`}
        >
          <Play className="w-3.5 h-3.5" />
          <span>
            {wholeMapActive
              ? 'Replaying whole map'
              : `Play whole map (${tracks.length} ${kind === 'ais' ? 'vessels' : 'aircraft'})`}
          </span>
        </button>
      )}

      {tracks.length === 0 ? (
        <div className="p-4 rounded-[10px] bg-[#141415] border border-[#ededed]/[0.06] text-[12px] text-[#85858b] space-y-1.5">
          <div className="flex items-center gap-1.5 text-[#ededed] font-medium">
            <History className="w-4 h-4 text-[#85858b]" />
            <span>No saved routes in this window</span>
          </div>
          <p>
            Routes are automatically recorded on the server whenever {kind.toUpperCase()} receives positions — even with your browser closed.
          </p>
        </div>
      ) : (
        <div className="space-y-1.5">
          {tracks.map((tr) => {
            const isPlayingThis = activePlaybackId === tr.target_id;
            return (
              <div
                key={tr.target_id}
                className={`p-2.5 rounded-[10px] border transition-colors ${
                  isPlayingThis
                    ? 'bg-[#38a3b8]/12 border-[#38a3b8]/50'
                    : 'bg-[#19191b] border-[#ededed]/[0.08]'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium text-[#ededed] truncate flex items-center gap-1.5">
                      {tr.watched && (
                        <span className="w-1.5 h-1.5 rounded-full bg-[#4cc38a] shrink-0" title="Watched" />
                      )}
                      <span className="truncate">{tr.name}</span>
                    </div>
                    <div className="text-[11px] font-mono-num text-[#85858b] truncate">
                      {tr.target_id} · {tr.point_count} pts
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => onPlayTrack(tr.target_id, sinceHours)}
                      className="h-7 px-2 rounded-[6px] bg-[#38a3b8] hover:opacity-95 text-[#0f0f10] text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <Play className="w-3 h-3" />
                      <span>Play</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteTrack(tr.target_id)}
                      title="Delete saved track"
                      className="w-7 h-7 rounded-[6px] bg-[#232325] hover:bg-[#2c2c30] text-[#85858b] hover:text-[#e05d5d] flex items-center justify-center cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
                <div className="mt-1.5 flex items-center justify-between text-[11px] font-mono-num text-[#a1a1a6]">
                  <span className="flex items-center gap-1">
                    <Clock className="w-3 h-3 text-[#85858b]" />
                    <span>{formatAge(tr.last_seen)}</span>
                  </span>
                  <span>
                    {tr.last_speed_kt !== null ? `${tr.last_speed_kt.toFixed(1)} kt` : '—'}
                    {kind === 'adsb' && tr.last_alt_ft !== null
                      ? ` · ${Math.round(tr.last_alt_ft).toLocaleString()} ft`
                      : ''}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
