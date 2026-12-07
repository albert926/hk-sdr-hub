import React, { useEffect, useRef, useState } from 'react';
import { WaterfallFrame } from '../types';

interface WaterfallCanvasProps {
  frame: WaterfallFrame | null;
  activeFreqHz: number;
  bandwidthHz: number;
  ecoMode: boolean;
  isRadioActive: boolean;
  onTuneFrequency: (freqHz: number) => void;
}

// Precompute 256-entry RGB color LUT aligned to graphite + harbor-cyan palette
const WATERFALL_LUT = (() => {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let r = 15;
    let g = 15;
    let b = 16;
    if (t < 0.35) {
      const k = t / 0.35;
      r = Math.round(15 + k * (20 - 15));
      g = Math.round(15 + k * (44 - 15));
      b = Math.round(16 + k * (52 - 16));
    } else if (t < 0.72) {
      const k = (t - 0.35) / 0.37;
      r = Math.round(20 + k * (56 - 20));
      g = Math.round(44 + k * (163 - 44));
      b = Math.round(52 + k * (184 - 52));
    } else {
      const k = (t - 0.72) / 0.28;
      r = Math.round(56 + k * (237 - 56));
      g = Math.round(163 + k * (237 - 163));
      b = Math.round(184 + k * (237 - 184));
    }
    lut[i * 3] = r;
    lut[i * 3 + 1] = g;
    lut[i * 3 + 2] = b;
  }
  return lut;
})();

export const WaterfallCanvas: React.FC<WaterfallCanvasProps> = ({
  frame,
  activeFreqHz,
  bandwidthHz,
  ecoMode,
  isRadioActive,
  onTuneFrequency,
}) => {
  const specCanvasRef = useRef<HTMLCanvasElement>(null);
  const wfCanvasRef = useRef<HTMLCanvasElement>(null);
  const rowImageRef = useRef<ImageData | null>(null);
  const [hoverFreqHz, setHoverFreqHz] = useState<number | null>(null);

  const centerHz = frame?.center_hz ?? activeFreqHz;
  const spanHz = frame?.span_hz ?? (ecoMode ? 256_000 : 1_024_000);
  const startHz = centerHz - spanHz / 2;
  const endHz = centerHz + spanHz / 2;

  // Draw spectrum line + push 1px scrolling row onto waterfall canvas
  useEffect(() => {
    const bins = frame?.bins;
    const specCanvas = specCanvasRef.current;
    const wfCanvas = wfCanvasRef.current;
    if (!specCanvas || !wfCanvas || !bins || bins.length === 0) return;

    const sCtx = specCanvas.getContext('2d');
    const wCtx = wfCanvas.getContext('2d');
    if (!sCtx || !wCtx) return;

    const w = specCanvas.width;
    const h = specCanvas.height;

    // 1. Spectrum trace
    sCtx.fillStyle = '#0f0f10';
    sCtx.fillRect(0, 0, w, h);

    // Horizontal dB gridlines
    sCtx.strokeStyle = 'rgba(237, 237, 237, 0.06)';
    sCtx.lineWidth = 1;
    for (let g = 1; g < 4; g++) {
      const gy = Math.round((h * g) / 4) + 0.5;
      sCtx.beginPath();
      sCtx.moveTo(0, gy);
      sCtx.lineTo(w, gy);
      sCtx.stroke();
    }

    // Passband highlight centered on tuned frequency
    const bwPx = Math.max(4, Math.min(w, (bandwidthHz / spanHz) * w));
    const centerPx = w / 2;
    sCtx.fillStyle = 'rgba(56, 163, 184, 0.14)';
    sCtx.fillRect(centerPx - bwPx / 2, 0, bwPx, h);

    sCtx.strokeStyle = 'rgba(56, 163, 184, 0.55)';
    sCtx.beginPath();
    sCtx.moveTo(centerPx + 0.5, 0);
    sCtx.lineTo(centerPx + 0.5, h);
    sCtx.stroke();

    // FFT trace
    sCtx.strokeStyle = '#38a3b8';
    sCtx.lineWidth = 1.5;
    sCtx.beginPath();
    for (let x = 0; x < w; x++) {
      const binIdx = Math.min(bins.length - 1, Math.floor((x / w) * bins.length));
      const v = bins[binIdx] / 255;
      const y = h - 4 - v * (h - 10);
      if (x === 0) sCtx.moveTo(x, y);
      else sCtx.lineTo(x, y);
    }
    sCtx.stroke();

    // 2. Waterfall scroll down by 1px and draw new row at y=0
    const wfW = wfCanvas.width;
    const wfH = wfCanvas.height;
    wCtx.drawImage(wfCanvas, 0, 0, wfW, wfH - 1, 0, 1, wfW, wfH - 1);

    if (!rowImageRef.current || rowImageRef.current.width !== wfW) {
      rowImageRef.current = wCtx.createImageData(wfW, 1);
    }
    const img = rowImageRef.current;
    const d = img.data;
    for (let x = 0; x < wfW; x++) {
      const binIdx = Math.min(bins.length - 1, Math.floor((x / wfW) * bins.length));
      const val = Math.max(0, Math.min(255, bins[binIdx] | 0));
      const lutIdx = val * 3;
      const p = x * 4;
      d[p] = WATERFALL_LUT[lutIdx];
      d[p + 1] = WATERFALL_LUT[lutIdx + 1];
      d[p + 2] = WATERFALL_LUT[lutIdx + 2];
      d[p + 3] = 255;
    }
    wCtx.putImageData(img, 0, 0);
  }, [frame, bandwidthHz, spanHz]);

  const freqFromEvent = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(startHz + ratio * spanHz);
  };

  return (
    <div className="shrink-0 px-4 md:px-6 pt-3 pb-2 bg-[#141415] border-b border-[#ededed]/[0.08]">
      <div className="flex items-center justify-between gap-2 mb-1.5 text-[12px]">
        <div className="flex items-center gap-2">
          <span className="font-medium text-[#ededed]">RF spectrum & waterfall</span>
          <span className="text-[11px] font-mono-num text-[#85858b]">
            {(spanHz / 1000).toFixed(0)} kHz span{ecoMode ? ' · Eco' : ''}
          </span>
        </div>
        <span className="font-mono-num text-[12px] text-[#a1a1a6]">
          {hoverFreqHz !== null
            ? `Click to tune ${(hoverFreqHz / 1_000_000).toFixed(3)} MHz`
            : isRadioActive
              ? `${(centerHz / 1_000_000).toFixed(3)} MHz center`
              : 'Select any channel to start waterfall'}
        </span>
      </div>

      <div
        className="rounded-[10px] overflow-hidden border border-[#ededed]/[0.08] bg-[#0f0f10] cursor-crosshair select-none"
        onMouseMove={(e) => setHoverFreqHz(freqFromEvent(e))}
        onMouseLeave={() => setHoverFreqHz(null)}
        onClick={(e) => {
          const targetHz = freqFromEvent(e);
          if (targetHz >= 500_000 && targetHz <= 1_766_000_000) {
            onTuneFrequency(targetHz);
          }
        }}
        title="Click anywhere on the spectrum or waterfall to tune"
      >
        <canvas
          ref={specCanvasRef}
          width={640}
          height={56}
          className="w-full h-14 block border-b border-[#ededed]/[0.06]"
        />
        <canvas
          ref={wfCanvasRef}
          width={640}
          height={96}
          className="w-full h-24 block"
        />
      </div>

      <div className="flex items-center justify-between text-[11px] font-mono-num text-[#85858b] mt-1">
        <span>{(startHz / 1_000_000).toFixed(3)} MHz</span>
        <span className="text-[#38a3b8]">{(centerHz / 1_000_000).toFixed(3)} MHz</span>
        <span>{(endHz / 1_000_000).toFixed(3)} MHz</span>
      </div>
    </div>
  );
};
