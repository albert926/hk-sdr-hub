import React from 'react';
import { Antenna, ArrowUpDown, MoveHorizontal } from 'lucide-react';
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
  if (!coach) {
    return null;
  }

  const isHorizontal = coach.orientation.toLowerCase().includes('horizontal');
  const legLengthPx = Math.round(12 + Math.max(0.05, Math.min(1, coach.leg_ratio)) * 40);
  const gainMatches =
    currentGain >= coach.gain_min_db && currentGain <= coach.gain_max_db;

  return (
    <section
      aria-label="Dipole antenna coach"
      className="shrink-0 bg-[#141415] border-t border-[#ededed]/[0.08] p-4"
    >
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <Antenna className="w-4 h-4 text-[#38a3b8] stroke-[1.5] shrink-0" />
          <h2 className="text-[13px] font-medium text-[#ededed] truncate">
            Dipole antenna coach
          </h2>
        </div>
        <span className="text-[11px] font-mono-num text-[#a1a1a6] px-2 py-0.5 rounded-[4px] bg-[#19191b] border border-[#ededed]/[0.08] shrink-0">
          {coach.freq_range_mhz}
        </span>
      </div>

      <div className="flex items-center gap-3 p-3 rounded-[10px] bg-[#19191b] border border-[#ededed]/[0.08]">
        <div className="w-24 h-24 rounded-[8px] bg-[#0f0f10] border border-[#ededed]/[0.06] flex items-center justify-center shrink-0">
          <svg
            width="92"
            height="92"
            viewBox="-60 -60 120 120"
            aria-label={`${coach.orientation} dipole diagram`}
          >
            <line x1="-54" y1="0" x2="54" y2="0" stroke="rgba(237,237,237,0.06)" strokeWidth="1" />
            <line x1="0" y1="-54" x2="0" y2="54" stroke="rgba(237,237,237,0.06)" strokeWidth="1" />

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
                stroke="#38a3b8"
                strokeWidth="2.5"
                strokeLinecap="round"
              />
              <line
                x1="0"
                y1="6"
                x2="0"
                y2={6 + legLengthPx}
                stroke="#38a3b8"
                strokeWidth="2.5"
                strokeLinecap="round"
              />
              <circle cx="0" cy={-6 - legLengthPx} r="2.2" fill="#ededed" />
              <circle cx="0" cy={6 + legLengthPx} r="2.2" fill="#ededed" />
              <rect
                x="-5"
                y="-5"
                width="10"
                height="10"
                rx="2"
                fill="#232325"
                stroke="#a1a1a6"
                strokeWidth="1.2"
              />
            </g>
          </svg>
        </div>

        <div className="flex-1 min-w-0 space-y-2">
          <div className="text-[12px] font-medium text-[#ededed] truncate">{coach.label}</div>

          <div className="grid grid-cols-2 gap-x-2 gap-y-1.5 text-[12px]">
            <div>
              <div className="text-[11px] text-[#85858b]">Leg length</div>
              <div className="font-mono-num text-[#ededed]">
                {coach.leg_cm_min === coach.leg_cm_max
                  ? `~${coach.leg_cm_target} cm`
                  : `${coach.leg_cm_min}–${coach.leg_cm_max} cm`}
              </div>
              <div className="text-[11px] font-mono-num text-[#85858b]">{coach.leg_in}</div>
            </div>

            <div>
              <div className="text-[11px] text-[#85858b]">Orientation</div>
              <div className="flex items-center gap-1 text-[#ededed]">
                {isHorizontal ? (
                  <MoveHorizontal className="w-4 h-4 text-[#38a3b8] stroke-[1.5] shrink-0" />
                ) : (
                  <ArrowUpDown className="w-4 h-4 text-[#38a3b8] stroke-[1.5] shrink-0" />
                )}
                <span className="truncate">{coach.orientation}</span>
              </div>
              <div className="text-[11px] font-mono-num text-[#85858b]">
                Gain {coach.gain_min_db}–{coach.gain_max_db} dB
              </div>
            </div>
          </div>

          {!gainMatches && (
            <button
              type="button"
              onClick={() => onApplyRecommendedGain(coach.gain_default_db)}
              className="w-full h-7 px-2.5 rounded-[6px] text-[12px] font-medium bg-[#232325] hover:bg-[#2c2c2f] text-[#ededed] border border-[#ededed]/[0.1] transition-colors duration-150 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38a3b8]"
            >
              Set gain to {coach.gain_default_db} dB
            </button>
          )}
        </div>
      </div>

      <p className="mt-2.5 text-[12px] leading-[17px] text-[#a1a1a6]">{coach.note}</p>

      <div className="mt-2 flex items-center justify-between text-[11px] font-mono-num text-[#85858b]">
        <span>Direct sampling off</span>
        <span>
          {coach.upconverter_active ? 'V4L 28.8 MHz upconverter' : 'R828S direct path'}
        </span>
      </div>
    </section>
  );
};
