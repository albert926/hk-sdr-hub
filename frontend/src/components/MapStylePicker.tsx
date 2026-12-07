import React, { useEffect, useRef, useState } from 'react';
import { Check, Layers, X } from 'lucide-react';
import { MAP_STYLES, MapStyleId, getMapStyle } from '../mapStyles';

interface MapStylePickerProps {
  styleId: MapStyleId;
  onChangeStyle: (id: MapStyleId) => void;
  showSeamarks?: boolean;
  onToggleSeamarks?: () => void;
  showRings?: boolean;
  onToggleRings?: () => void;
  showTrails?: boolean;
  onToggleTrails?: () => void;
}

export const MapStylePicker: React.FC<MapStylePickerProps> = ({
  styleId,
  onChangeStyle,
  showSeamarks,
  onToggleSeamarks,
  showRings,
  onToggleRings,
  showTrails,
  onToggleTrails,
}) => {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    if (open) {
      document.addEventListener('mousedown', onDocDown);
      document.addEventListener('keydown', onEsc);
    }
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onEsc);
    };
  }, [open]);

  const current = getMapStyle(styleId);

  return (
    <div className="relative" ref={boxRef}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={`h-8 px-2.5 rounded-[8px] border flex items-center gap-1.5 text-[12px] cursor-pointer transition-colors ${
          open
            ? 'bg-[#232325] text-[#ededed] border-[#38a3b8]/60'
            : 'bg-[#141415]/92 hover:bg-[#19191b] text-[#ededed] border-[#ededed]/[0.1]'
        }`}
        title="Choose map mode and overlays"
      >
        <Layers className="w-4 h-4 text-[#38a3b8] stroke-[1.5]" />
        <span>{current.label}</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Map modes and overlays"
          className="absolute bottom-10 left-0 w-[340px] p-4 rounded-[12px] bg-[#141415] border border-[#ededed]/[0.14] shadow-2xl z-[600] space-y-3"
        >
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium text-[#ededed]">Map modes</span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="w-6 h-6 rounded-[6px] hover:bg-[#232325] flex items-center justify-center text-[#85858b] hover:text-[#ededed] cursor-pointer"
              aria-label="Close map modes"
            >
              <X className="w-4 h-4 stroke-[1.5]" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {MAP_STYLES.map((style) => {
              const selected = style.id === styleId;
              return (
                <button
                  key={style.id}
                  type="button"
                  onClick={() => onChangeStyle(style.id)}
                  className={`p-2 rounded-[8px] text-left border transition-colors cursor-pointer ${
                    selected
                      ? 'bg-[#232325] border-[#38a3b8]/60'
                      : 'bg-[#19191b] hover:bg-[#232325] border-[#ededed]/[0.08]'
                  }`}
                >
                  <div
                    className="h-9 rounded-[6px] mb-1.5 relative overflow-hidden border border-[#ededed]/[0.08]"
                    style={{ backgroundColor: style.swatchBg }}
                  >
                    <svg width="100%" height="100%" viewBox="0 0 120 36" preserveAspectRatio="none">
                      <path
                        d="M0 24 Q 35 12, 68 20 T 120 14"
                        fill="none"
                        stroke={style.swatchAccent}
                        strokeWidth="1.5"
                        strokeOpacity="0.6"
                      />
                      <circle cx="62" cy="18" r="2.5" fill={style.swatchAccent} />
                    </svg>
                    {selected && (
                      <span className="absolute top-1 right-1 w-4 h-4 rounded-full bg-[#38a3b8] text-[#0f0f10] flex items-center justify-center">
                        <Check className="w-3 h-3 stroke-[2.2]" />
                      </span>
                    )}
                  </div>
                  <div className="text-[12px] font-medium text-[#ededed] truncate">
                    {style.label}
                  </div>
                  <div className="text-[11px] text-[#85858b] truncate">{style.subtitle}</div>
                </button>
              );
            })}
          </div>

          {(onToggleSeamarks || onToggleRings || onToggleTrails) && (
            <div className="pt-2 border-t border-[#ededed]/[0.08] space-y-1.5">
              <div className="text-[11px] text-[#85858b]">Overlays</div>
              <div className="flex flex-wrap gap-1.5">
                {onToggleRings && (
                  <button
                    type="button"
                    onClick={onToggleRings}
                    className={`h-7 px-2.5 rounded-[6px] text-[12px] border cursor-pointer ${
                      showRings
                        ? 'bg-[#38a3b8]/15 text-[#38a3b8] border-[#38a3b8]/45'
                        : 'bg-[#19191b] text-[#a1a1a6] border-[#ededed]/[0.08]'
                    }`}
                  >
                    Range rings
                  </button>
                )}
                {onToggleSeamarks && (
                  <button
                    type="button"
                    onClick={onToggleSeamarks}
                    className={`h-7 px-2.5 rounded-[6px] text-[12px] border cursor-pointer ${
                      showSeamarks
                        ? 'bg-[#38a3b8]/15 text-[#38a3b8] border-[#38a3b8]/45'
                        : 'bg-[#19191b] text-[#a1a1a6] border-[#ededed]/[0.08]'
                    }`}
                  >
                    OpenSeaMap
                  </button>
                )}
                {onToggleTrails && (
                  <button
                    type="button"
                    onClick={onToggleTrails}
                    className={`h-7 px-2.5 rounded-[6px] text-[12px] border cursor-pointer ${
                      showTrails
                        ? 'bg-[#38a3b8]/15 text-[#38a3b8] border-[#38a3b8]/45'
                        : 'bg-[#19191b] text-[#a1a1a6] border-[#ededed]/[0.08]'
                    }`}
                  >
                    Trails
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
