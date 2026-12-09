import React, { useEffect, useRef } from 'react';
import {
  Crosshair,
  Layers,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  X,
} from 'lucide-react';
import { MapTimelineDetail, RecordedTrackDetail, TrackPoint } from '../types';

type RoutePlaybackBarProps =
  | {
      mode: 'single';
      track: RecordedTrackDetail;
      cursorIndex: number;
      playing: boolean;
      speedMult: number;
      follow: boolean;
      onTogglePlay: () => void;
      onSeek: (idx: number) => void;
      onChangeSpeed: (mult: number) => void;
      onToggleFollow: () => void;
      onClose: () => void;
    }
  | {
      mode: 'map';
      timeline: MapTimelineDetail;
      currentTs: number;
      activeCount: number;
      playing: boolean;
      speedMult: number;
      onTogglePlay: () => void;
      onSeekTs: (ts: number) => void;
      onChangeSpeed: (mult: number) => void;
      onClose: () => void;
    };

const SINGLE_SPEED_OPTIONS = [1, 5, 15, 60, 200];
const MAP_SPEED_OPTIONS = [1, 10, 30, 60, 300, 600];

export const RoutePlaybackBar: React.FC<RoutePlaybackBarProps> = (props) => {
  const { playing, speedMult, onTogglePlay, onChangeSpeed, onClose } = props;

  // Timer for single-target sequential point playback
  useEffect(() => {
    if (props.mode !== 'single' || !playing) return;
    const pts = props.track.points;
    if (pts.length < 2) return;
    const idx = Math.max(0, Math.min(pts.length - 1, props.cursorIndex));
    if (idx >= pts.length - 1) return;

    const realDtMs = Math.max(250, (pts[idx + 1].ts - pts[idx].ts) * 1000);
    const delayMs = Math.max(35, Math.min(900, Math.round(realDtMs / speedMult)));

    const timer = window.setTimeout(() => {
      if (idx + 1 >= pts.length - 1) {
        props.onSeek(pts.length - 1);
        onTogglePlay();
      } else {
        props.onSeek(idx + 1);
      }
    }, delayMs);

    return () => window.clearTimeout(timer);
  }, [
    props.mode,
    playing,
    speedMult,
    props.mode === 'single' ? props.cursorIndex : 0,
    props.mode === 'single' ? props.track : null,
  ]);

  // Smooth wall-clock timer for whole-map multi-target replay
  const mapCurTsRef = useRef(props.mode === 'map' ? props.currentTs : 0);
  if (props.mode === 'map') {
    mapCurTsRef.current = props.currentTs;
  }

  useEffect(() => {
    if (props.mode !== 'map' || !playing) return;
    const { start_ts, end_ts } = props.timeline;
    if (end_ts <= start_ts) return;

    let lastWall = performance.now();
    const id = window.setInterval(() => {
      const nowWall = performance.now();
      const dtSec = Math.min(0.25, (nowWall - lastWall) / 1000);
      lastWall = nowWall;
      const nextTs = mapCurTsRef.current + dtSec * speedMult;
      if (nextTs >= end_ts) {
        props.onSeekTs(end_ts);
        onTogglePlay();
      } else {
        props.onSeekTs(nextTs);
      }
    }, 80);

    return () => window.clearInterval(id);
  }, [
    props.mode,
    playing,
    speedMult,
    props.mode === 'map' ? props.timeline.start_ts : 0,
    props.mode === 'map' ? props.timeline.end_ts : 0,
  ]);

  if (props.mode === 'map') {
    const { timeline, currentTs, activeCount, onSeekTs } = props;
    const span = Math.max(1, timeline.end_ts - timeline.start_ts);
    const sliderMax = 1000;
    const sliderVal = Math.max(
      0,
      Math.min(sliderMax, Math.round(((currentTs - timeline.start_ts) / span) * sliderMax))
    );

    return (
      <div className="absolute bottom-14 left-3 right-3 md:right-[360px] z-[520] p-3 rounded-2xl hk-glass-panel space-y-2.5 hk-modal-in">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex items-center gap-2">
            <span className="px-2 py-0.5 rounded-[5px] bg-[#d99b26]/20 text-[#d99b26] text-[10px] font-semibold uppercase tracking-wide flex items-center gap-1">
              <Layers className="w-3 h-3" />
              <span>Whole Map Replay</span>
            </span>
            <span className="text-[12px] font-mono-num text-[#ededed] truncate">
              {activeCount} / {timeline.target_count} visible
            </span>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-[7px] bg-[#19191b] hover:bg-[#232325] border border-[#ededed]/[0.08] text-[#a1a1a6] hover:text-[#ededed] flex items-center justify-center cursor-pointer"
            title="Exit whole-map replay"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onSeekTs(timeline.start_ts)}
            className="w-7 h-7 rounded-[7px] bg-[#19191b] hover:bg-[#232325] text-[#ededed] flex items-center justify-center cursor-pointer shrink-0"
            title="Jump to start"
          >
            <SkipBack className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              if (!playing && currentTs >= timeline.end_ts) {
                onSeekTs(timeline.start_ts);
              }
              onTogglePlay();
            }}
            className="w-8 h-7 rounded-[7px] bg-[#d99b26] hover:opacity-95 text-[#0f0f10] flex items-center justify-center cursor-pointer shrink-0"
            title={playing ? 'Pause' : 'Play'}
          >
            {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => onSeekTs(timeline.end_ts)}
            className="w-7 h-7 rounded-[7px] bg-[#19191b] hover:bg-[#232325] text-[#ededed] flex items-center justify-center cursor-pointer shrink-0"
            title="Jump to end"
          >
            <SkipForward className="w-3.5 h-3.5" />
          </button>

          <input
            type="range"
            min={0}
            max={sliderMax}
            value={sliderVal}
            onChange={(e) => {
              const frac = Number(e.target.value) / sliderMax;
              onSeekTs(timeline.start_ts + frac * span);
            }}
            className="flex-1 min-w-0 accent-[#d99b26] cursor-pointer"
          />

          <select
            value={speedMult}
            onChange={(e) => onChangeSpeed(Number(e.target.value))}
            className="h-7 px-1.5 rounded-[7px] bg-[#19191b] border border-[#ededed]/[0.1] text-[11px] font-mono-num text-[#ededed] cursor-pointer"
            title="Replay speed"
          >
            {MAP_SPEED_OPTIONS.map((sp) => (
              <option key={sp} value={sp}>
                {sp}x
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-num text-[#a1a1a6]">
          <span className="text-[#ededed]">
            {new Date(currentTs * 1000).toLocaleString()}
          </span>
          <span>
            Window: {new Date(timeline.start_ts * 1000).toLocaleTimeString()} –{' '}
            {new Date(timeline.end_ts * 1000).toLocaleTimeString()}
          </span>
        </div>
      </div>
    );
  }

  // Single-target playback bar
  const { track, cursorIndex, follow, onSeek, onToggleFollow } = props;
  const pts = track.points;
  const clampedIdx = Math.max(0, Math.min(pts.length - 1, cursorIndex));
  const pt: TrackPoint | undefined = pts[clampedIdx];
  if (!pt) return null;

  return (
    <div className="absolute bottom-14 left-3 right-3 md:right-[360px] z-[520] p-3 rounded-2xl hk-glass-panel space-y-2.5 hk-modal-in">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex items-center gap-2">
          <span className="px-2 py-0.5 rounded-[5px] bg-[#38a3b8]/20 text-[#38a3b8] text-[10px] font-semibold uppercase tracking-wide">
            Playback
          </span>
          <span className="text-[13px] font-medium text-[#ededed] truncate">
            {track.name}
          </span>
          <span className="text-[11px] font-mono-num text-[#85858b] shrink-0">
            {clampedIdx + 1}/{pts.length} pts
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleFollow}
            className={`h-7 px-2 rounded-[7px] text-[11px] border flex items-center gap-1 cursor-pointer ${
              follow
                ? 'bg-[#38a3b8]/20 border-[#38a3b8]/50 text-[#38a3b8]'
                : 'bg-[#19191b] border-[#ededed]/[0.08] text-[#a1a1a6]'
            }`}
            title="Auto-pan map with playback marker"
          >
            <Crosshair className="w-3 h-3" />
            <span>Follow</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-[7px] bg-[#19191b] hover:bg-[#232325] border border-[#ededed]/[0.08] text-[#a1a1a6] hover:text-[#ededed] flex items-center justify-center cursor-pointer"
            title="Close route playback"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onSeek(0)}
          className="w-7 h-7 rounded-[7px] bg-[#19191b] hover:bg-[#232325] text-[#ededed] flex items-center justify-center cursor-pointer shrink-0"
          title="Jump to start"
        >
          <SkipBack className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => {
            if (!playing && clampedIdx >= pts.length - 1) {
              onSeek(0);
            }
            onTogglePlay();
          }}
          className="w-8 h-7 rounded-[7px] bg-[#38a3b8] hover:opacity-95 text-[#0f0f10] flex items-center justify-center cursor-pointer shrink-0"
          title={playing ? 'Pause' : 'Play'}
        >
          {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
        </button>
        <button
          type="button"
          onClick={() => onSeek(pts.length - 1)}
          className="w-7 h-7 rounded-[7px] bg-[#19191b] hover:bg-[#232325] text-[#ededed] flex items-center justify-center cursor-pointer shrink-0"
          title="Jump to end"
        >
          <SkipForward className="w-3.5 h-3.5" />
        </button>

        <input
          type="range"
          min={0}
          max={Math.max(0, pts.length - 1)}
          value={clampedIdx}
          onChange={(e) => onSeek(Number(e.target.value))}
          className="flex-1 min-w-0 accent-[#38a3b8] cursor-pointer"
        />

        <select
          value={speedMult}
          onChange={(e) => onChangeSpeed(Number(e.target.value))}
          className="h-7 px-1.5 rounded-[7px] bg-[#19191b] border border-[#ededed]/[0.1] text-[11px] font-mono-num text-[#ededed] cursor-pointer"
          title="Playback speed"
        >
          {SINGLE_SPEED_OPTIONS.map((sp) => (
            <option key={sp} value={sp}>
              {sp}x
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] font-mono-num text-[#a1a1a6]">
        <span className="text-[#ededed]">
          {new Date(pt.ts * 1000).toLocaleString()}
        </span>
        <div className="flex flex-wrap items-center gap-3">
          <span>
            {pt.lat.toFixed(5)}, {pt.lon.toFixed(5)}
          </span>
          <span>{pt.speed_kt !== null ? `${pt.speed_kt.toFixed(1)} kt` : '— kt'}</span>
          {track.kind === 'adsb' ? (
            <span>{pt.alt_ft !== null ? `${Math.round(pt.alt_ft).toLocaleString()} ft` : '— ft'}</span>
          ) : (
            pt.status_text && <span className="text-[#38a3b8]">{pt.status_text}</span>
          )}
          <span>{pt.heading_deg !== null ? `${Math.round(pt.heading_deg)}°` : '—°'}</span>
        </div>
      </div>
    </div>
  );
};
