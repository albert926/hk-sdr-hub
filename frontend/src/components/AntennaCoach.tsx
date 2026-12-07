import React, { useState } from 'react';
import { Antenna, ArrowUpDown, ChevronDown, ChevronUp, MoveHorizontal } from 'lucide-react';
import { AntennaCoachProfile } from '../types';

interface AntennaCoachProps {
  coach: AntennaCoachProfile | null;
  currentGain: number;
  onApplyRecommendedGain: (gainDb: number) => void;
}

export const AntennaCoach: React.FC<AntennaCoachProps> = ({
  coach,
  currentGain,
  onApplyRecommendedGain,
}) => {
  const [expanded, setExpanded] = useState(false);

  if (!coach) {
    return null;
  }

  const isHorizontal = coach.orientation.toLowerCase().includes('horizontal');
  const legLengthPx = Math.round(12 + Math.max(0.05, Math.min(1, coach.leg_ratio)) * 40);
  const gainMatches = currentGain >= coach.gain_min_db && currentGain <= coach.gain_max_db;

  return (
    <section
      aria-label="Dipole antenna coach"
      className="shrink-0 bg-[var(--hk-surface)] border-t border-[var(--hk-border)]"
    >
      <button
        type="button"
        onClick={() => setExpanded((e) => !e)}
        aria-expanded={expanded}
        className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-[var(--hk-surface-raised)] transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-0">
          <Antenna className="w-4 h-4 text-[var(--hk-accent)] stroke-[1.6] shrink-0" />
          <span className="text-[12px] font-medium text-[var(--hk-text)] truncate">
            {coach.leg_cm_min === coach.leg_cm_max
              ? `~${coach.leg_cm_target} cm`
              : `${coach.leg_cm_min}–${coach.leg_cm_max} cm`}{' '}
            · {coach.orientation}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="text-[11px] font-mono-num text-[var(--hk-text-muted)]">
            {coach.gain_min_db}–{coach.gain_max_db} dB
          </span>
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-[var(--hk-text-muted)]" />
          ) : (
            <ChevronUp className="w-3.5 h-3.5 text-[var(--hk-text-muted)]" />
          )}
        </div>
      </button>

      {expanded && (
        <div className="px-3.5 pb-3.5 pt-1 space-y-2.5 hk-view-enter">
          <div className="flex items-center gap-3 p-2.5 rounded-xl bg-[var(--hk-surface-raised)] border border-[var(--hk-border)]">
            <div className="w-20 h-20 rounded-lg bg-[var(--hk-bg)] border border-[var(--hk-border)] flex items-center justify-center shrink-0">
              <svg
                width="76"
                height="76"
                viewBox="-60 -60 120 120"
                aria-label={`${coach.orientation} dipole diagram`}
              >
                <line x1="-54" y1="0" x2="54" y2="0" stroke="var(--hk-border)" strokeWidth="1" />
                <line x1="0" y1="-54" x2="0" y2="54" stroke="var(--hk-border)" strokeWidth="1" />

                <g
                  style={{
                    transform: isHorizontal ? 'rotate(90deg)' : 'rotate(0deg)',
                    transformOrigin: '0px 0px',
                    transition: 'transform 280ms cubic-bezier(0.22, 1, 0.36, 1)',
                  }}
                >
                  <line
                    x1="0"
                    y1="-6"
                    x2="0"
                    y2={-6 - legLengthPx}
                    stroke="var(--hk-accent)"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                  />
                  <line
                    x1="0"
                    y1="6"
                    x2="0"
                    y2={6 + legLengthPx}
                    stroke="var(--hk-accent)"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                  />
                  <circle cx="0" cy={-6 - legLengthPx} r="2.2" fill="var(--hk-text)" />
                  <circle cx="0" cy={6 + legLengthPx} r="2.2" fill="var(--hk-text)" />
                  <rect
                    x="-5"
                    y="-5"
                    width="10"
                    height="10"
                    rx="2"
                    fill="var(--hk-surface-solid)"
                    stroke="var(--hk-text-secondary)"
                    strokeWidth="1.2"
                  />
                </g>
              </svg>
            </div>

            <div className="flex-1 min-w-0 space-y-1.5">
              <div className="text-[12px] font-medium text-[var(--hk-text)] truncate">
                {coach.label}
              </div>
              <div className="flex items-center gap-1.5 text-[12px] text-[var(--hk-text-secondary)]">
                {isHorizontal ? (
                  <MoveHorizontal className="w-3.5 h-3.5 text-[var(--hk-accent)] shrink-0" />
                ) : (
                  <ArrowUpDown className="w-3.5 h-3.5 text-[var(--hk-accent)] shrink-0" />
                )}
                <span className="font-mono-num">{coach.leg_in} per leg</span>
              </div>

              {!gainMatches && (
                <button
                  type="button"
                  onClick={() => onApplyRecommendedGain(coach.gain_default_db)}
                  className="w-full h-7 px-2.5 rounded-lg text-[11px] font-semibold bg-[var(--hk-accent)] text-[var(--hk-accent-fg)] cursor-pointer"
                >
                  Set gain {coach.gain_default_db} dB
                </button>
              )}
            </div>
          </div>

          <p className="text-[12px] leading-[17px] text-[var(--hk-text-secondary)]">{coach.note}</p>
        </div>
      )}
    </section>
  );
};
