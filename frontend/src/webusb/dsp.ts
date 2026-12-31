/**
 * Pure TypeScript / TypedArray DSP engines for in-browser RTL-SDR Blog V4L hosting:
 * - WebRadioDsp: Waterfall FFT + WFM (50us HK de-emphasis) / NFM / AM / USB / LSB -> PCM16
 * - WebAdsbDecoder: 1090 MHz Mode-S preamble + PPM + CRC-24 + CPR position + DF17/4/5
 * - WebAisDecoder: Dual-channel 161.975 & 162.025 MHz GMSK / NRZI / HDLC / CRC-16 + Msg 1/2/3/5/18/19/24
 * - WebGpsScanner: 1575.42 MHz GPS L1 PRN 1..32 FFT Gold-code acquisition
 * - measureFmHopPower: FM band FFT peak power scanner
 */

import {
  AdsbSnapshot,
  AircraftRecord,
  AisSnapshot,
  FlipperChatMessage,
  FlipperChatSnapshot,
  FlipperEncryptionMode,
  FlipperRawPacket,
  FmNetwork,
  FmTransmitter,
  GpsSatellite,
  GpsSnapshot,
  VesselRecord,
  WaterfallFrame,
} from '../types';

export function fft(re: Float32Array, im: Float32Array, inverse = false): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wRe = 1.0;
      let wIm = 0.0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    const invN = 1.0 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

export function haversineNm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rNm = 3440.065;
  const toRad = Math.PI / 180;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  const dp = (lat2 - lat1) * toRad;
  const dl = (lon2 - lon1) * toRad;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * rNm * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export function initialBearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  const dl = (lon2 - lon1) * toRad;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

class RealBiquad {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  configureLowpass(fc: number, fs: number, q = 0.7071): void {
    const w0 = (2 * Math.PI * Math.min(fc, fs * 0.45)) / fs;
    const cosw0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = ((1 - cosw0) / 2) / a0;
    this.b1 = (1 - cosw0) / a0;
    this.b2 = ((1 - cosw0) / 2) / a0;
    this.a1 = (-2 * cosw0) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  configureHighpass(fc: number, fs: number, q = 0.7071): void {
    const w0 = (2 * Math.PI * Math.min(fc, fs * 0.45)) / fs;
    const cosw0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = ((1 + cosw0) / 2) / a0;
    this.b1 = -(1 + cosw0) / a0;
    this.b2 = ((1 + cosw0) / 2) / a0;
    this.a1 = (-2 * cosw0) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  reset(): void {
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
  }

  processSample(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

class ComplexBiquad {
  outR = 0;
  outI = 0;
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private xr1 = 0;
  private xr2 = 0;
  private yr1 = 0;
  private yr2 = 0;
  private xi1 = 0;
  private xi2 = 0;
  private yi1 = 0;
  private yi2 = 0;

  configureLowpass(fc: number, fs: number, q = 0.7071): void {
    const w0 = (2 * Math.PI * Math.min(fc, fs * 0.45)) / fs;
    const cosw0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = ((1 - cosw0) / 2) / a0;
    this.b1 = (1 - cosw0) / a0;
    this.b2 = ((1 - cosw0) / 2) / a0;
    this.a1 = (-2 * cosw0) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  reset(): void {
    this.outR = this.outI = 0;
    this.xr1 = this.xr2 = this.yr1 = this.yr2 = 0;
    this.xi1 = this.xi2 = this.yi1 = this.yi2 = 0;
  }

  process(re: number, im: number): void {
    const yr =
      this.b0 * re + this.b1 * this.xr1 + this.b2 * this.xr2 - this.a1 * this.yr1 - this.a2 * this.yr2;
    this.xr2 = this.xr1;
    this.xr1 = re;
    this.yr2 = this.yr1;
    this.yr1 = yr;

    const yi =
      this.b0 * im + this.b1 * this.xi1 + this.b2 * this.xi2 - this.a1 * this.yi1 - this.a2 * this.yi2;
    this.xi2 = this.xi1;
    this.xi1 = im;
    this.yi2 = this.yi1;
    this.yi1 = yi;

    this.outR = yr;
    this.outI = yi;
  }
}

function makeHannWindow(n: number): { win: Float32Array; norm: number } {
  const win = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
    win[i] = w;
    sum += w;
  }
  return { win, norm: sum };
}

export interface RadioProcessResult {
  pcmBytes: Uint8Array;
  rmsDb: number;
  spectrum: number[];
  waterfall: WaterfallFrame | null;
}

export class WebRadioDsp {
  centerHz: number;
  demodMode: string;
  bandwidthHz: number;
  squelchDb: number;
  readonly ecoMode: boolean;
  readonly iqRate: number;
  readonly audioRate: number;
  readonly fftSize: number;
  readonly blockIqSamples: number;

  private wfWindow: Float32Array;
  private wfWindowNorm: number;
  private wfFftRe: Float32Array;
  private wfFftIm: Float32Array;
  private wfPowerAvg: Float32Array;

  private audioSpecWin: Float32Array;
  private audioSpecRe: Float32Array;
  private audioSpecIm: Float32Array;
  private audioSpecEdges: Float32Array;

  private stage2Lp = new ComplexBiquad();
  private nbChanLp = new ComplexBiquad();
  private wfmAudioLp = new RealBiquad();
  private hp32k = new RealBiquad();
  private ssbHp = new RealBiquad();
  private ssbLp = new RealBiquad();

  private deempAlpha: number;
  private deempState = 0;
  private prevWfmRe = 1;
  private prevWfmIm = 0;
  private prevNfmRe = 1;
  private prevNfmIm = 0;
  private bfoPhase = 0;
  private frameCounter = 0;

  private base256Re: Float32Array;
  private base256Im: Float32Array;
  private demod256: Float32Array;
  private nb32Re: Float32Array;
  private nb32Im: Float32Array;
  private demod32: Float32Array;
  private audioWork: Float32Array;

  constructor(
    centerHz: number,
    demodMode: string,
    bandwidthHz: number,
    squelchDb: number,
    ecoMode = false
  ) {
    this.centerHz = Math.round(centerHz);
    this.demodMode = demodMode.toUpperCase();
    this.bandwidthHz = Math.round(bandwidthHz);
    this.squelchDb = squelchDb;
    this.ecoMode = ecoMode;

    this.iqRate = ecoMode ? 256_000 : 1_024_000;
    this.audioRate = ecoMode ? 24_000 : 48_000;
    this.fftSize = ecoMode ? 128 : 256;
    this.blockIqSamples = ecoMode ? 16_384 : 65_536;

    const wf = makeHannWindow(this.fftSize);
    this.wfWindow = wf.win;
    this.wfWindowNorm = wf.norm;
    this.wfFftRe = new Float32Array(this.fftSize);
    this.wfFftIm = new Float32Array(this.fftSize);
    this.wfPowerAvg = new Float32Array(this.fftSize);

    const specN = 512;
    this.audioSpecWin = makeHannWindow(specN).win;
    this.audioSpecRe = new Float32Array(specN);
    this.audioSpecIm = new Float32Array(specN);
    this.audioSpecEdges = new Float32Array(25);
    const fMin = 80.0;
    const fMax = Math.min(11_500.0, this.audioRate * 0.48);
    const ratio = fMax / fMin;
    for (let i = 0; i <= 24; i++) {
      this.audioSpecEdges[i] = fMin * Math.pow(ratio, i / 24);
    }

    this.stage2Lp.configureLowpass(14_000, 256_000);
    this.wfmAudioLp.configureLowpass(ecoMode ? 11_000 : 16_000, 256_000);
    this.hp32k.configureHighpass(120, 32_000);
    this.ssbHp.configureHighpass(250, 32_000);

    const dtWfm = 1.0 / 256_000.0;
    this.deempAlpha = dtWfm / (50e-6 + dtWfm);

    const n256 = this.blockIqSamples / (this.iqRate === 1_024_000 ? 4 : 1);
    this.base256Re = new Float32Array(n256);
    this.base256Im = new Float32Array(n256);
    this.demod256 = new Float32Array(n256);
    const n32 = n256 / 8;
    this.nb32Re = new Float32Array(n32);
    this.nb32Im = new Float32Array(n32);
    this.demod32 = new Float32Array(n32);
    this.audioWork = new Float32Array(Math.ceil((n256 * 3) / 16) + 16);

    this.rebuildChannelFilter();
  }

  private rebuildChannelFilter(): void {
    const bw = Math.max(2400, Math.min(28_000, this.bandwidthHz));
    const halfBw = Math.min(14_000, Math.max(1400, bw * 0.55));
    this.nbChanLp.configureLowpass(halfBw, 32_000);
    const ssbHi = Math.min(13_500, Math.max(2200, bw));
    this.ssbLp.configureLowpass(ssbHi, 32_000);
    this.bfoPhase = 0;
  }

  updateDemodParams(demodMode: string, bandwidthHz: number, squelchDb: number): void {
    const modeU = demodMode.toUpperCase();
    const bw = Math.round(bandwidthHz);
    const changed = modeU !== this.demodMode || bw !== this.bandwidthHz;
    this.demodMode = modeU;
    this.bandwidthHz = bw;
    this.squelchDb = squelchDb;
    if (changed) {
      this.rebuildChannelFilter();
    }
  }

  processUint8Iq(raw: Uint8Array): RadioProcessResult {
    const iqCount = raw.length >> 1;
    if (iqCount < 4) {
      return { pcmBytes: new Uint8Array(0), rmsDb: -90, spectrum: new Array(24).fill(0), waterfall: null };
    }

    let meanI = 0;
    let meanQ = 0;
    for (let i = 0; i < iqCount; i++) {
      meanI += (raw[i * 2] - 127.5) / 128.0;
      meanQ += (raw[i * 2 + 1] - 127.5) / 128.0;
    }
    meanI /= iqCount;
    meanQ /= iqCount;

    // 1. Waterfall FFT
    this.frameCounter++;
    let wfFrame: WaterfallFrame | null = null;
    const emitWf = !this.ecoMode || this.frameCounter % 2 === 0;
    if (emitWf && iqCount >= this.fftSize) {
      const nSegs = Math.min(4, Math.floor(iqCount / this.fftSize));
      this.wfPowerAvg.fill(0);
      const fftN = this.fftSize;
      const half = fftN >> 1;

      for (let s = 0; s < nSegs; s++) {
        const base = s * fftN;
        for (let k = 0; k < fftN; k++) {
          const idx = base + k;
          const re = ((raw[idx * 2] - 127.5) / 128.0 - meanI) * this.wfWindow[k];
          const im = ((raw[idx * 2 + 1] - 127.5) / 128.0 - meanQ) * this.wfWindow[k];
          this.wfFftRe[k] = re;
          this.wfFftIm[k] = im;
        }
        fft(this.wfFftRe, this.wfFftIm, false);
        const invNormSq = 1.0 / (this.wfWindowNorm * this.wfWindowNorm);
        for (let k = 0; k < fftN; k++) {
          const shifted = (k + half) % fftN;
          const pr = this.wfFftRe[k];
          const pi = this.wfFftIm[k];
          this.wfPowerAvg[shifted] += (pr * pr + pi * pi) * invNormSq;
        }
      }

      const bins = new Array<number>(fftN);
      for (let k = 0; k < fftN; k++) {
        const db = 10.0 * Math.log10(this.wfPowerAvg[k] / nSegs + 1e-12);
        const scaled = Math.max(0, Math.min(255, Math.round(((db + 75.0) / 70.0) * 255.0)));
        bins[k] = scaled;
      }
      wfFrame = {
        type: 'waterfall',
        center_hz: this.centerHz,
        span_hz: this.iqRate,
        bandwidth_hz: this.bandwidthHz,
        min_db: -75,
        max_db: -5,
        bins,
      };
    }

    // 2. Decimate to 256 kHz base IQ (zero-allocation 4-sample sum for 1.024 MS/s -> 256 kS/s)
    const n256 = this.iqRate === 1_024_000 ? Math.floor(iqCount / 4) : iqCount;
    if (this.base256Re.length < n256) {
      this.base256Re = new Float32Array(n256);
      this.base256Im = new Float32Array(n256);
      this.demod256 = new Float32Array(n256);
    }
    const inv512 = 1.0 / 512.0;
    const meanI4 = meanI;
    const meanQ4 = meanQ;
    if (this.iqRate === 1_024_000) {
      for (let i = 0; i < n256; i++) {
        const p = i * 8;
        const sumR = raw[p] + raw[p + 2] + raw[p + 4] + raw[p + 6] - 510.0;
        const sumI = raw[p + 1] + raw[p + 3] + raw[p + 5] + raw[p + 7] - 510.0;
        this.base256Re[i] = sumR * inv512 - meanI4;
        this.base256Im[i] = sumI * inv512 - meanQ4;
      }
    } else {
      for (let i = 0; i < n256; i++) {
        this.base256Re[i] = (raw[i * 2] - 127.5) / 128.0 - meanI4;
        this.base256Im[i] = (raw[i * 2 + 1] - 127.5) / 128.0 - meanQ4;
      }
    }

    // 3. Demodulate
    let outLen = 0;
    if (this.demodMode === 'WFM') {
      let pwrSum = 0;
      let prevR = this.prevWfmRe;
      let prevI = this.prevWfmIm;
      for (let i = 0; i < n256; i++) {
        const r = this.base256Re[i];
        const im = this.base256Im[i];
        pwrSum += r * r + im * im;
        const prodR = r * prevR + im * prevI;
        const prodI = im * prevR - r * prevI;
        prevR = r;
        prevI = im;
        let d = Math.atan2(prodI, prodR) * 0.55;
        this.deempState = this.deempState + this.deempAlpha * (d - this.deempState);
        d = this.wfmAudioLp.processSample(this.deempState);
        this.demod256[i] = d;
      }
      this.prevWfmRe = prevR;
      this.prevWfmIm = prevI;

      const chanDb = 10.0 * Math.log10(pwrSum / n256 + 1e-12);
      const mutedBySquelch = this.squelchDb > -85.0 && chanDb < this.squelchDb;

      // Resample 256k -> 48k (3/16) or 24k (3/32)
      const step = this.ecoMode ? 32 / 3 : 16 / 3;
      outLen = Math.floor(n256 / step);
      if (this.audioWork.length < outLen) {
        this.audioWork = new Float32Array(outLen);
      }
      if (mutedBySquelch) {
        this.audioWork.fill(0, 0, outLen);
      } else {
        for (let i = 0; i < outLen; i++) {
          const pos = i * step;
          const idx = Math.floor(pos);
          const frac = pos - idx;
          const s0 = this.demod256[idx];
          const s1 = idx + 1 < n256 ? this.demod256[idx + 1] : s0;
          this.audioWork[i] = s0 + frac * (s1 - s0);
        }
      }
    } else {
      const n32 = Math.floor(n256 / 8);
      if (this.nb32Re.length < n32) {
        this.nb32Re = new Float32Array(n32);
        this.nb32Im = new Float32Array(n32);
        this.demod32 = new Float32Array(n32);
      }
      let pwrSum = 0;
      for (let i = 0; i < n32; i++) {
        const b = i * 8;
        let outR = 0;
        let outI = 0;
        for (let k = 0; k < 8; k++) {
          this.stage2Lp.process(this.base256Re[b + k], this.base256Im[b + k]);
          if (k === 7) {
            this.nbChanLp.process(this.stage2Lp.outR, this.stage2Lp.outI);
            outR = this.nbChanLp.outR;
            outI = this.nbChanLp.outI;
          }
        }
        this.nb32Re[i] = outR;
        this.nb32Im[i] = outI;
        pwrSum += outR * outR + outI * outI;
      }
      const chanDb = 10.0 * Math.log10(pwrSum / n32 + 1e-12);

      if (this.demodMode === 'AM') {
        let sqSum = 0;
        for (let i = 0; i < n32; i++) {
          const env = Math.hypot(this.nb32Re[i], this.nb32Im[i]);
          const hp = this.hp32k.processSample(env);
          this.demod32[i] = hp;
          sqSum += hp * hp;
        }
        const agc = Math.min(12.0, 0.25 / Math.max(0.02, Math.sqrt(sqSum / n32 + 1e-9)));
        for (let i = 0; i < n32; i++) {
          this.demod32[i] *= agc;
        }
      } else if (this.demodMode === 'USB' || this.demodMode === 'LSB') {
        const bfoHz = this.demodMode === 'USB' ? 1500.0 : -1500.0;
        const dPhase = (2.0 * Math.PI * bfoHz) / 32_000.0;
        let phase = this.bfoPhase;
        let sqSum = 0;
        for (let i = 0; i < n32; i++) {
          const c = Math.cos(phase);
          const s = Math.sin(phase);
          phase += dPhase;
          const shifted = this.nb32Re[i] * c - this.nb32Im[i] * s;
          const bp = this.ssbLp.processSample(this.ssbHp.processSample(shifted));
          this.demod32[i] = bp;
          sqSum += bp * bp;
        }
        this.bfoPhase = phase % (2.0 * Math.PI);
        const agc = Math.min(16.0, 0.25 / Math.max(0.01, Math.sqrt(sqSum / n32 + 1e-9)));
        for (let i = 0; i < n32; i++) {
          this.demod32[i] *= agc;
        }
      } else {
        // NFM
        let prevR = this.prevNfmRe;
        let prevI = this.prevNfmIm;
        for (let i = 0; i < n32; i++) {
          const r = this.nb32Re[i];
          const im = this.nb32Im[i];
          const prodR = r * prevR + im * prevI;
          const prodI = im * prevR - r * prevI;
          prevR = r;
          prevI = im;
          this.demod32[i] = this.hp32k.processSample(Math.atan2(prodI, prodR) * 0.45);
        }
        this.prevNfmRe = prevR;
        this.prevNfmIm = prevI;
      }

      const mutedBySquelch = this.squelchDb > -85.0 && chanDb < this.squelchDb;
      const step = this.ecoMode ? 4 / 3 : 2 / 3; // 32k -> 24k or 48k
      outLen = Math.floor(n32 / step);
      if (this.audioWork.length < outLen) {
        this.audioWork = new Float32Array(outLen);
      }
      if (mutedBySquelch) {
        this.audioWork.fill(0, 0, outLen);
      } else {
        for (let i = 0; i < outLen; i++) {
          const pos = i * step;
          const idx = Math.floor(pos);
          const frac = pos - idx;
          const s0 = this.demod32[idx];
          const s1 = idx + 1 < n32 ? this.demod32[idx + 1] : s0;
          this.audioWork[i] = s0 + frac * (s1 - s0);
        }
      }
    }

    // Soft limiter + RMS + PCM16
    const pcm = new Int16Array(outLen);
    let rmsSum = 0;
    for (let i = 0; i < outLen; i++) {
      const s = Math.tanh(this.audioWork[i]);
      this.audioWork[i] = s;
      rmsSum += s * s;
      pcm[i] = Math.max(-32768, Math.min(32767, Math.round(s * 32767.0)));
    }
    const rms = Math.sqrt(rmsSum / Math.max(1, outLen) + 1e-12);
    const rmsDb = Math.round(Math.max(-90, Math.min(0, 20 * Math.log10(rms + 1e-12))) * 10) / 10;

    // 24-bar audio spectrum
    const bars = new Array<number>(24).fill(0);
    const specN = 512;
    if (outLen >= specN) {
      const start = outLen - specN;
      for (let i = 0; i < specN; i++) {
        this.audioSpecRe[i] = this.audioWork[start + i] * this.audioSpecWin[i];
        this.audioSpecIm[i] = 0;
      }
      fft(this.audioSpecRe, this.audioSpecIm, false);
      const scale = 1.0 / (specN * 0.5);
      const binHz = this.audioRate / specN;
      for (let b = 0; b < 24; b++) {
        const kStart = Math.max(1, Math.floor(this.audioSpecEdges[b] / binHz));
        const kEnd = Math.min(specN >> 1, Math.ceil(this.audioSpecEdges[b + 1] / binHz));
        let maxMag = 0;
        for (let k = kStart; k < kEnd; k++) {
          const m = Math.hypot(this.audioSpecRe[k], this.audioSpecIm[k]) * scale;
          if (m > maxMag) maxMag = m;
        }
        const db = 20 * Math.log10(maxMag + 1e-6);
        bars[b] = Math.round(Math.max(0, Math.min(1, (db + 65.0) / 55.0)) * 1000) / 1000;
      }
    }

    return {
      pcmBytes: new Uint8Array(pcm.buffer),
      rmsDb,
      spectrum: bars,
      waterfall: wfFrame,
    };
  }
}

// =============================================================================
// ADS-B 1090 MHz Mode-S Decoder (2.0 MS/s uint8 IQ -> AdsbSnapshot)
// =============================================================================

const MODES_POLY = 0xfff409;
const MODES_CHARSET = '#ABCDEFGHIJKLMNOPQRSTUVWXYZ##### ###############0123456789######';

function createMagLut(): Uint16Array {
  const lut = new Uint16Array(65536);
  for (let i = 0; i < 256; i++) {
    for (let q = 0; q < 256; q++) {
      const di = i - 127.5;
      const dq = q - 127.5;
      lut[(i << 8) | q] = Math.round(Math.hypot(di, dq) * 256);
    }
  }
  return lut;
}

const MAG_LUT = createMagLut();

function modesChecksum(bytes: Uint8Array, bitLen: number): number {
  let crc = 0;
  const nBytes = bitLen >> 3;
  for (let i = 0; i < nBytes - 3; i++) {
    crc ^= bytes[i] << 16;
    for (let b = 0; b < 8; b++) {
      if (crc & 0x800000) {
        crc = ((crc << 1) ^ MODES_POLY) & 0xffffff;
      } else {
        crc = (crc << 1) & 0xffffff;
      }
    }
  }
  const rem = ((bytes[nBytes - 3] << 16) | (bytes[nBytes - 2] << 8) | bytes[nBytes - 1]) >>> 0;
  return (crc ^ rem) & 0xffffff;
}

function buildCrc1BitTable(bitLen: number): Map<number, number> {
  const map = new Map<number, number>();
  const nBytes = bitLen >> 3;
  const buf = new Uint8Array(nBytes);
  for (let bit = 0; bit < bitLen; bit++) {
    buf.fill(0);
    buf[bit >> 3] = 0x80 >> (bit & 7);
    const syn = modesChecksum(buf, bitLen);
    if (syn !== 0 && !map.has(syn)) {
      map.set(syn, bit);
    }
  }
  return map;
}

const CRC_SYNDROME_112 = buildCrc1BitTable(112);
const CRC_SYNDROME_56 = buildCrc1BitTable(56);

function cprNl(lat: number): number {
  if (Math.abs(lat) >= 87.0) return 1;
  const nz = 15;
  const a = 1 - Math.cos(Math.PI / (2 * nz));
  const b = Math.cos((Math.PI / 180) * Math.abs(lat)) ** 2;
  const nl = Math.floor((2 * Math.PI) / Math.acos(1 - a / b));
  return Math.max(1, nl);
}

function decodeCprGlobal(
  latEven: number,
  lonEven: number,
  latOdd: number,
  lonOdd: number,
  isOdd: boolean
): [number, number] | null {
  const dLat0 = 360.0 / 60.0;
  const dLat1 = 360.0 / 59.0;
  const yz0 = latEven / 131072.0;
  const yz1 = latOdd / 131072.0;
  const xz0 = lonEven / 131072.0;
  const xz1 = lonOdd / 131072.0;

  const j = Math.floor(59 * yz0 - 60 * yz1 + 0.5);
  let rlat0 = dLat0 * (((j % 60) + 60) % 60 + yz0);
  let rlat1 = dLat1 * (((j % 59) + 59) % 59 + yz1);
  if (rlat0 >= 270) rlat0 -= 360;
  if (rlat1 >= 270) rlat1 -= 360;

  if (cprNl(rlat0) !== cprNl(rlat1)) return null;
  const lat = isOdd ? rlat1 : rlat0;
  const nl = cprNl(lat);
  const ni = Math.max(1, isOdd ? nl - 1 : nl);
  const dLon = 360.0 / ni;
  const m = Math.floor(xz0 * (nl - 1) - xz1 * nl + 0.5);
  const xz = isOdd ? xz1 : xz0;
  let lon = dLon * (((m % ni) + ni) % ni + xz);
  if (lon > 180) lon -= 360;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return [lat, lon];
}

function decodeCprLocal(refLat: number, refLon: number, cprLat: number, cprLon: number, isOdd: boolean): [number, number] | null {
  const dLat = 360.0 / (isOdd ? 59.0 : 60.0);
  const yz = cprLat / 131072.0;
  const j = Math.floor(refLat / dLat) + Math.floor(0.5 + ((refLat % dLat + dLat) % dLat) / dLat - yz);
  const lat = dLat * (j + yz);
  const nl = Math.max(1, cprNl(lat) - (isOdd ? 1 : 0));
  const dLon = 360.0 / nl;
  const xz = cprLon / 131072.0;
  const m = Math.floor(refLon / dLon) + Math.floor(0.5 + ((refLon % dLon + dLon) % dLon) / dLon - xz);
  let lon = dLon * (m + xz);
  if (lon > 180) lon -= 360;
  if (Math.abs(lat - refLat) > 2.5 || Math.abs(lon - refLon) > 2.5) return null;
  return [lat, lon];
}

function decodeGillhamAlt(ac13: number): number | null {
  // Mode C / AC 13-bit altitude (bit 6 = M, bit 4 = Q)
  const qBit = (ac13 >> 4) & 1;
  if (!qBit) return null;
  const n = ((ac13 & 0x1f80) >> 2) | ((ac13 & 0x0020) >> 1) | (ac13 & 0x000f);
  return n * 25 - 1000;
}

interface InternalAircraft {
  hex: string;
  callsign: string | null;
  lat: number | null;
  lon: number | null;
  alt_ft: number | null;
  alt_label: string | null;
  gs_kt: number | null;
  track_deg: number | null;
  vrate_fpm: number | null;
  squawk: string | null;
  rssi_dbfs: number | null;
  messages: number;
  category: string | null;
  lastSeenMs: number;
  trail: [number, number][];
  evenCpr?: { lat: number; lon: number; ts: number };
  oddCpr?: { lat: number; lon: number; ts: number };
}

export class WebAdsbDecoder {
  private refLat = 22.3193;
  private refLon = 114.1694;
  private totalMessages = 0;
  private msgTimestamps: number[] = [];
  private aircraft = new Map<string, InternalAircraft>();
  private running = false;
  private magBuf = new Uint16Array(0);
  private frameBytes = new Uint8Array(14);

  setReferenceLocation(lat: number, lon: number): void {
    this.refLat = lat;
    this.refLon = lon;
  }

  setRunning(running: boolean): void {
    this.running = running;
  }

  processBuffer(raw: Uint8Array): void {
    const nSamples = raw.length >> 1;
    if (nSamples < 256) return;
    if (this.magBuf.length < nSamples) {
      this.magBuf = new Uint16Array(nSamples);
    }
    const mag = this.magBuf;
    for (let i = 0; i < nSamples; i++) {
      mag[i] = MAG_LUT[(raw[i * 2] << 8) | raw[i * 2 + 1]];
    }

    const nowMs = Date.now();
    const limit = nSamples - 242;
    const bytes = this.frameBytes;

    for (let i = 0; i < limit; i++) {
      // Preamble at 2.0 MS/s: pulses at 0, 2, 7, 9; lows at 1, 3, 4, 5, 6, 8, 10..15
      const m0 = mag[i];
      const m2 = mag[i + 2];
      const m7 = mag[i + 7];
      const m9 = mag[i + 9];
      if (m0 <= mag[i + 1] || m2 <= mag[i + 3] || m7 <= mag[i + 8] || m9 <= mag[i + 10]) {
        continue;
      }
      const high = m0 + m2 + m7 + m9;
      if (high < 6000) continue;
      const low = (mag[i + 1] + mag[i + 3] + mag[i + 4] + mag[i + 5] + mag[i + 6] + mag[i + 8]) / 6;
      if (high < low * 6.5) continue;
      const quietTail = (mag[i + 11] + mag[i + 12] + mag[i + 13] + mag[i + 14]) / 4;
      if (quietTail * 2 > high * 0.5) continue;

      const msgStart = i + 16;
      bytes.fill(0);
      let sigSum = 0;
      for (let b = 0; b < 112; b++) {
        const a = mag[msgStart + b * 2];
        const c = mag[msgStart + b * 2 + 1];
        if (a > c) {
          bytes[b >> 3] |= 0x80 >> (b & 7);
          sigSum += a;
        } else {
          sigSum += c;
        }
      }

      const df = (bytes[0] >> 3) & 0x1f;
      const bitLen = df === 17 || df === 18 || df === 16 || df === 20 || df === 21 ? 112 : df === 4 || df === 5 || df === 11 ? 56 : 0;
      if (!bitLen) continue;

      let syn = modesChecksum(bytes, bitLen);
      if (syn !== 0 && (df === 17 || df === 18 || df === 11)) {
        const table = bitLen === 112 ? CRC_SYNDROME_112 : CRC_SYNDROME_56;
        const fixBit = table.get(syn);
        if (fixBit !== undefined) {
          bytes[fixBit >> 3] ^= 0x80 >> (fixBit & 7);
          syn = 0;
        }
      }

      if (df === 17 || df === 18 || df === 11) {
        if (syn !== 0) continue;
      } else {
        // DF4/5/20/21 XOR ICAO onto CRC; check if recovered ICAO is already known
        const icaoGuess = syn.toString(16).toUpperCase().padStart(6, '0');
        if (!this.aircraft.has(icaoGuess)) continue;
      }

      const rssi = Math.round((20 * Math.log10(sigSum / bitLen / (128 * 256) + 1e-6)) * 10) / 10;
      this.ingestValidFrame(bytes, df, syn, rssi, nowMs);
      i += 16 + bitLen * 2 - 1;
    }
  }

  private ingestValidFrame(bytes: Uint8Array, df: number, crcRemainder: number, rssi: number, nowMs: number): void {
    const icaoNum =
      df === 17 || df === 18 || df === 11
        ? (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]
        : crcRemainder;
    const hex = icaoNum.toString(16).toUpperCase().padStart(6, '0');

    this.totalMessages++;
    this.msgTimestamps.push(nowMs);

    let ac = this.aircraft.get(hex);
    if (!ac) {
      ac = {
        hex,
        callsign: null,
        lat: null,
        lon: null,
        alt_ft: null,
        alt_label: null,
        gs_kt: null,
        track_deg: null,
        vrate_fpm: null,
        squawk: null,
        rssi_dbfs: rssi,
        messages: 0,
        category: null,
        lastSeenMs: nowMs,
        trail: [],
      };
      this.aircraft.set(hex, ac);
    }

    ac.messages++;
    ac.lastSeenMs = nowMs;
    ac.rssi_dbfs = rssi;

    if (df === 4 || df === 20) {
      const ac13 = ((bytes[2] & 0x1f) << 8) | bytes[3];
      const alt = decodeGillhamAlt(ac13);
      if (alt !== null) {
        ac.alt_ft = alt;
        ac.alt_label = String(alt);
      }
    } else if (df === 5 || df === 21) {
      const id13 = ((bytes[2] & 0x1f) << 8) | bytes[3];
      const a = ((id13 >> 7) & 4) | ((id13 >> 10) & 2) | ((id13 >> 13) & 1);
      const b = ((id13 >> 1) & 4) | ((id13 >> 4) & 2) | ((id13 >> 7) & 1);
      const c = ((id13 >> 8) & 4) | ((id13 >> 11) & 2) | ((id13 >> 14) & 1);
      const d = (id13 & 1) | ((id13 >> 2) & 2) | ((id13 >> 4) & 4);
      ac.squawk = `${a}${b}${c}${d}`.slice(0, 4);
    } else if (df === 17 || df === 18) {
      const tc = (bytes[4] >> 3) & 0x1f;
      if (tc >= 1 && tc <= 4) {
        const ca = bytes[4] & 0x07;
        ac.category = `A${Math.max(0, 4 - tc) * 0 + ca}`;
        if (tc === 4) ac.category = `A${ca}`;
        else if (tc === 3) ac.category = `B${ca}`;
        else if (tc === 2) ac.category = `C${ca}`;
        const c1 = (bytes[5] >> 2) & 0x3f;
        const c2 = ((bytes[5] & 0x03) << 4) | ((bytes[6] >> 4) & 0x0f);
        const c3 = ((bytes[6] & 0x0f) << 2) | ((bytes[7] >> 6) & 0x03);
        const c4 = bytes[7] & 0x3f;
        const c5 = (bytes[8] >> 2) & 0x3f;
        const c6 = ((bytes[8] & 0x03) << 4) | ((bytes[9] >> 4) & 0x0f);
        const c7 = ((bytes[9] & 0x0f) << 2) | ((bytes[10] >> 6) & 0x03);
        const c8 = bytes[10] & 0x3f;
        const cs = [c1, c2, c3, c4, c5, c6, c7, c8]
          .map((idx) => MODES_CHARSET[idx] || ' ')
          .join('')
          .trim();
        if (cs) ac.callsign = cs;
      } else if (tc >= 9 && tc <= 18) {
        const alt12 = (bytes[5] << 4) | ((bytes[6] >> 4) & 0x0f);
        const qBit = (alt12 >> 4) & 1;
        if (qBit) {
          const n = ((alt12 & 0xfe0) >> 1) | (alt12 & 0x0f);
          const alt = n * 25 - 1000;
          ac.alt_ft = alt;
          ac.alt_label = String(alt);
        }
        const fFlag = ((bytes[6] >> 2) & 1) === 1;
        const cprLat = ((bytes[6] & 0x03) << 15) | (bytes[7] << 7) | ((bytes[8] >> 1) & 0x7f);
        const cprLon = ((bytes[8] & 0x01) << 16) | (bytes[9] << 8) | bytes[10];
        if (fFlag) {
          ac.oddCpr = { lat: cprLat, lon: cprLon, ts: nowMs };
        } else {
          ac.evenCpr = { lat: cprLat, lon: cprLon, ts: nowMs };
        }

        let pos: [number, number] | null = null;
        if (ac.evenCpr && ac.oddCpr && Math.abs(ac.evenCpr.ts - ac.oddCpr.ts) < 15_000) {
          pos = decodeCprGlobal(ac.evenCpr.lat, ac.evenCpr.lon, ac.oddCpr.lat, ac.oddCpr.lon, fFlag);
        } else {
          pos = decodeCprLocal(this.refLat, this.refLon, cprLat, cprLon, fFlag);
        }
        if (pos) {
          const [lat, lon] = pos;
          ac.lat = Math.round(lat * 100000) / 100000;
          ac.lon = Math.round(lon * 100000) / 100000;
          const last = ac.trail[ac.trail.length - 1];
          if (!last || Math.abs(last[0] - ac.lat) > 0.0005 || Math.abs(last[1] - ac.lon) > 0.0005) {
            ac.trail.push([ac.lat, ac.lon]);
            if (ac.trail.length > 80) ac.trail.shift();
          }
        }
      } else if (tc === 19) {
        const sub = bytes[4] & 0x07;
        if (sub === 1 || sub === 2) {
          const ewSign = (bytes[5] >> 2) & 1 ? -1 : 1;
          const ewVel = ((bytes[5] & 0x03) << 8) | bytes[6];
          const nsSign = (bytes[7] >> 7) & 1 ? -1 : 1;
          const nsVel = ((bytes[7] & 0x7f) << 3) | ((bytes[8] >> 5) & 0x07);
          if (ewVel > 0 && nsVel > 0) {
            const vx = ewSign * (ewVel - 1) * (sub === 2 ? 4 : 1);
            const vy = nsSign * (nsVel - 1) * (sub === 2 ? 4 : 1);
            ac.gs_kt = Math.round(Math.hypot(vx, vy) * 10) / 10;
            ac.track_deg = Math.round((((Math.atan2(vx, vy) * 180) / Math.PI) + 360) % 360 * 10) / 10;
          }
        }
        const vrSign = (bytes[8] >> 3) & 1 ? -1 : 1;
        const vr = ((bytes[8] & 0x07) << 6) | ((bytes[9] >> 2) & 0x3f);
        if (vr > 0) {
          ac.vrate_fpm = vrSign * (vr - 1) * 64;
        }
      }
    }
  }

  snapshot(): AdsbSnapshot {
    const nowMs = Date.now();
    while (this.msgTimestamps.length > 0 && nowMs - this.msgTimestamps[0] > 5000) {
      this.msgTimestamps.shift();
    }
    for (const [hex, ac] of this.aircraft.entries()) {
      if (nowMs - ac.lastSeenMs > 90_000) {
        this.aircraft.delete(hex);
      }
    }

    const list: AircraftRecord[] = [];
    let withPos = 0;
    for (const ac of this.aircraft.values()) {
      let distNm: number | null = null;
      let bearing: number | null = null;
      if (ac.lat !== null && ac.lon !== null) {
        withPos++;
        distNm = Math.round(haversineNm(this.refLat, this.refLon, ac.lat, ac.lon) * 10) / 10;
        bearing = Math.round(initialBearing(this.refLat, this.refLon, ac.lat, ac.lon));
      }
      list.push({
        hex: ac.hex,
        callsign: ac.callsign,
        lat: ac.lat,
        lon: ac.lon,
        alt_ft: ac.alt_ft,
        alt_label: ac.alt_label,
        gs_kt: ac.gs_kt,
        track_deg: ac.track_deg,
        vrate_fpm: ac.vrate_fpm,
        squawk: ac.squawk,
        rssi_dbfs: ac.rssi_dbfs,
        dist_nm: distNm,
        bearing_deg: bearing,
        seen_s: Math.round(((nowMs - ac.lastSeenMs) / 1000) * 10) / 10,
        messages: ac.messages,
        category: ac.category,
        trail: ac.trail,
      });
    }

    list.sort((a, b) => {
      if ((a.lat === null) !== (b.lat === null)) return a.lat === null ? 1 : -1;
      return (a.dist_nm ?? 9999) - (b.dist_nm ?? 9999);
    });

    return {
      running: this.running,
      now: nowMs / 1000,
      messages: this.totalMessages,
      msg_rate: Math.round((this.msgTimestamps.length / 5.0) * 10) / 10,
      aircraft_count: list.length,
      with_pos_count: withPos,
      aircraft: list,
    };
  }
}

// =============================================================================
// Marine AIS Dual-Channel Decoder (960 kS/s centered @ 162.000 MHz -> AisSnapshot)
// =============================================================================

const AIS_SIXBIT =
  '@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_ !"#$%&\'()*+,-./0123456789:;<=>?';

function getBitsUnsigned(bits: Uint8Array, start: number, len: number): number {
  let val = 0;
  for (let i = 0; i < len; i++) {
    val = (val << 1) | bits[start + i];
  }
  return val >>> 0;
}

function getBitsSigned(bits: Uint8Array, start: number, len: number): number {
  let val = getBitsUnsigned(bits, start, len);
  const signMask = 1 << (len - 1);
  if (val & signMask) {
    val -= 1 << len;
  }
  return val;
}

function getSixBitText(bits: Uint8Array, start: number, chars: number): string {
  let out = '';
  for (let i = 0; i < chars; i++) {
    const code = getBitsUnsigned(bits, start + i * 6, 6);
    out += AIS_SIXBIT[code] || ' ';
  }
  return out.replace(/@+/g, '').trim();
}

function classifyVessel(shiptype: number | null): VesselRecord['vessel_class'] {
  if (shiptype === null) return 'other';
  if (shiptype === 30) return 'fishing';
  if ((shiptype >= 31 && shiptype <= 34) || shiptype === 50 || shiptype === 52) return 'tug_pilot';
  if (shiptype === 36 || shiptype === 37) return 'pleasure';
  if (shiptype >= 40 && shiptype <= 49) return 'hsc';
  if (shiptype >= 60 && shiptype <= 69) return 'passenger';
  if (shiptype >= 70 && shiptype <= 79) return 'cargo';
  if (shiptype >= 80 && shiptype <= 89) return 'tanker';
  return 'other';
}

function crc16HdlcOk(bytes: Uint8Array, len: number): boolean {
  let crc = 0xffff;
  for (let i = 0; i < len; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) {
      if (crc & 1) crc = (crc >>> 1) ^ 0x8408;
      else crc >>>= 1;
    }
  }
  return (crc ^ 0xffff) === 0xf0b8 || crc === 0xf0b8;
}

class HdlcPhaseTracker {
  private prevNrzi = 1;
  private ones = 0;
  private shiftReg = 0;
  private inFrame = false;
  private frameBits = new Uint8Array(640);
  private frameBitCount = 0;

  pushSample(discVal: number, onPacket: (payloadBytes: Uint8Array, bitCount: number) => void): void {
    const nrzi = discVal >= 0 ? 1 : 0;
    const bit = nrzi === this.prevNrzi ? 1 : 0;
    this.prevNrzi = nrzi;

    this.shiftReg = ((this.shiftReg << 1) | bit) & 0xff;
    if (this.shiftReg === 0x7e) {
      if (this.inFrame && this.frameBitCount >= 120) {
        const bitCount = this.frameBitCount - 7; // exclude trailing flag bits already pushed
        if (bitCount >= 112 && bitCount % 8 === 0) {
          const byteLen = bitCount >> 3;
          const bytes = new Uint8Array(byteLen);
          for (let i = 0; i < byteLen; i++) {
            let b = 0;
            for (let k = 0; k < 8; k++) {
              b |= this.frameBits[i * 8 + k] << k; // LSB first in HDLC
            }
            bytes[i] = b;
          }
          if (crc16HdlcOk(bytes, byteLen)) {
            onPacket(bytes.subarray(0, byteLen - 2), (byteLen - 2) * 8);
          }
        }
      }
      this.inFrame = true;
      this.frameBitCount = 0;
      this.ones = 0;
      return;
    }

    if (!this.inFrame) return;

    if (bit === 1) {
      this.ones++;
      if (this.ones > 6) {
        // HDLC abort
        this.inFrame = false;
        this.frameBitCount = 0;
        this.ones = 0;
        return;
      }
      if (this.frameBitCount < this.frameBits.length) {
        this.frameBits[this.frameBitCount++] = 1;
      }
    } else {
      if (this.ones === 5) {
        // Destuff stuffed zero
        this.ones = 0;
        return;
      }
      this.ones = 0;
      if (this.frameBitCount < this.frameBits.length) {
        this.frameBits[this.frameBitCount++] = 0;
      }
    }
  }
}

class AisChannelDemod {
  private readonly channelName: 'A' | 'B';
  private ncoRe = 1;
  private ncoIm = 0;
  private readonly ncoStepRe: number;
  private readonly ncoStepIm: number;
  private lp1 = new ComplexBiquad();
  private lp2 = new ComplexBiquad();
  private prevR = 1;
  private prevI = 0;
  private sampleIdx = 0;
  private phases: HdlcPhaseTracker[];
  private recentDedup = new Map<string, number>();

  constructor(channelName: 'A' | 'B', offsetHz: number, iqRate = 960_000) {
    this.channelName = channelName;
    const ncoStep = (-2.0 * Math.PI * offsetHz) / iqRate;
    this.ncoStepRe = Math.cos(ncoStep);
    this.ncoStepIm = Math.sin(ncoStep);
    this.lp1.configureLowpass(48_000, iqRate);
    this.lp2.configureLowpass(9_600, iqRate / 5);
    this.phases = [
      new HdlcPhaseTracker(),
      new HdlcPhaseTracker(),
      new HdlcPhaseTracker(),
      new HdlcPhaseTracker(),
      new HdlcPhaseTracker(),
    ];
  }

  processBlock(
    iqRe: Float32Array,
    iqIm: Float32Array,
    n: number,
    onFrame: (channel: 'A' | 'B', bits: Uint8Array, bitCount: number, signalDb: number) => void
  ): void {
    let pwrSum = 0;
    let pwrCount = 0;
    let dec5Count = 0;
    let d5R = 0;
    let d5I = 0;
    let dec4Count = 0;
    let d4R = 0;
    let d4I = 0;
    let c = this.ncoRe;
    let s = this.ncoIm;
    const sr = this.ncoStepRe;
    const si = this.ncoStepIm;

    for (let i = 0; i < n; i++) {
      const nextC = c * sr - s * si;
      const nextS = c * si + s * sr;
      c = nextC;
      s = nextS;
      const mxR = iqRe[i] * c - iqIm[i] * s;
      const mxI = iqRe[i] * s + iqIm[i] * c;

      this.lp1.process(mxR, mxI);
      d5R += this.lp1.outR;
      d5I += this.lp1.outI;
      dec5Count++;
      if (dec5Count < 5) continue;
      dec5Count = 0;

      this.lp2.process(d5R * 0.2, d5I * 0.2);
      d5R = 0;
      d5I = 0;
      d4R += this.lp2.outR;
      d4I += this.lp2.outI;
      dec4Count++;
      if (dec4Count < 4) continue;
      dec4Count = 0;

      const sR = d4R * 0.25;
      const sI = d4I * 0.25;
      d4R = 0;
      d4I = 0;
      pwrSum += sR * sR + sI * sI;
      pwrCount++;

      const prodR = sR * this.prevR + sI * this.prevI;
      const prodI = sI * this.prevR - sR * this.prevI;
      this.prevR = sR;
      this.prevI = sI;
      const disc = Math.atan2(prodI, prodR);

      const phaseIdx = this.sampleIdx % 5;
      this.sampleIdx++;
      const sigDb = Math.round(10 * Math.log10(pwrSum / Math.max(1, pwrCount) + 1e-12) * 10) / 10;

      this.phases[phaseIdx].pushSample(disc, (payloadBytes, bitCount) => {
        const key = Array.from(payloadBytes.subarray(0, 6)).join(',');
        const now = Date.now();
        const prev = this.recentDedup.get(key);
        if (prev && now - prev < 150) return;
        this.recentDedup.set(key, now);
        if (this.recentDedup.size > 64) {
          for (const [k, ts] of this.recentDedup.entries()) {
            if (now - ts > 500) this.recentDedup.delete(k);
          }
        }
        const bits = new Uint8Array(bitCount);
        for (let bi = 0; bi < bitCount; bi++) {
          bits[bi] = (payloadBytes[bi >> 3] >> (7 - (bi & 7))) & 1;
        }
        onFrame(this.channelName, bits, bitCount, sigDb);
      });
    }
    const mag = Math.hypot(c, s) || 1;
    this.ncoRe = c / mag;
    this.ncoIm = s / mag;
  }
}

export class WebAisDecoder {
  private refLat = 22.29;
  private refLon = 114.17;
  private chA = new AisChannelDemod('A', -25_000, 960_000);
  private chB = new AisChannelDemod('B', 25_000, 960_000);
  private vessels = new Map<string, VesselRecord & { lastSeenMs: number }>();
  private msgCount = 0;
  private running = false;
  private iqReBuf = new Float32Array(0);
  private iqImBuf = new Float32Array(0);

  setReferenceLocation(lat: number, lon: number): void {
    this.refLat = lat;
    this.refLon = lon;
  }

  setRunning(running: boolean): void {
    this.running = running;
  }

  processBuffer(raw: Uint8Array): void {
    const n = raw.length >> 1;
    if (n < 64) return;
    if (this.iqReBuf.length < n) {
      this.iqReBuf = new Float32Array(n);
      this.iqImBuf = new Float32Array(n);
    }
    const re = this.iqReBuf;
    const im = this.iqImBuf;
    for (let i = 0; i < n; i++) {
      re[i] = (raw[i * 2] - 127.5) / 128.0;
      im[i] = (raw[i * 2 + 1] - 127.5) / 128.0;
    }
    const handle = (ch: 'A' | 'B', bits: Uint8Array, bitCount: number, signalDb: number) => {
      this.ingestBits(ch, bits, bitCount, signalDb);
    };
    this.chA.processBlock(re, im, n, handle);
    this.chB.processBlock(re, im, n, handle);
  }

  private ingestBits(channel: 'A' | 'B', bits: Uint8Array, bitCount: number, signalDb: number): void {
    if (bitCount < 40) return;
    const msgType = getBitsUnsigned(bits, 0, 6);
    const mmsiNum = getBitsUnsigned(bits, 8, 30);
    if (!mmsiNum) return;
    const mmsi = String(mmsiNum).padStart(9, '0');
    const nowMs = Date.now();
    this.msgCount++;

    let v = this.vessels.get(mmsi);
    if (!v) {
      v = {
        mmsi,
        imo: null,
        shipname: null,
        callsign: null,
        shiptype: null,
        shiptype_text: null,
        vessel_class: 'other',
        destination: null,
        status_text: null,
        eta: null,
        draught_m: null,
        length_m: null,
        beam_m: null,
        lat: null,
        lon: null,
        sog_kt: null,
        cog_deg: null,
        heading_deg: null,
        channel,
        signal_db: signalDb,
        dist_nm: null,
        msg_count: 0,
        age_s: 0,
        trail: [],
        lastSeenMs: nowMs,
      };
      this.vessels.set(mmsi, v);
    }

    v.msg_count++;
    v.lastSeenMs = nowMs;
    v.channel = channel;
    v.signal_db = signalDb;

    const applyPos = (lonRaw: number, latRaw: number) => {
      const lon = lonRaw / 600_000.0;
      const lat = latRaw / 600_000.0;
      if (lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && !(lat === 0 && lon === 0)) {
        v!.lat = Math.round(lat * 100000) / 100000;
        v!.lon = Math.round(lon * 100000) / 100000;
        v!.dist_nm = Math.round(haversineNm(this.refLat, this.refLon, lat, lon) * 10) / 10;
        const last = v!.trail[v!.trail.length - 1];
        if (!last || Math.abs(last[0] - v!.lat) > 0.0002 || Math.abs(last[1] - v!.lon) > 0.0002) {
          v!.trail.push([v!.lat, v!.lon]);
          if (v!.trail.length > 60) v!.trail.shift();
        }
      }
    };

    if ((msgType === 1 || msgType === 2 || msgType === 3) && bitCount >= 168) {
      const sogRaw = getBitsUnsigned(bits, 50, 10);
      if (sogRaw < 1023) v.sog_kt = Math.round((sogRaw / 10) * 10) / 10;
      const lonRaw = getBitsSigned(bits, 61, 28);
      const latRaw = getBitsSigned(bits, 89, 27);
      applyPos(lonRaw, latRaw);
      const cogRaw = getBitsUnsigned(bits, 116, 12);
      if (cogRaw < 3600) v.cog_deg = Math.round((cogRaw / 10) * 10) / 10;
      const hdg = getBitsUnsigned(bits, 128, 9);
      if (hdg < 360) v.heading_deg = hdg;
    } else if (msgType === 5 && bitCount >= 424) {
      const imo = getBitsUnsigned(bits, 40, 30);
      if (imo > 0) v.imo = imo;
      const cs = getSixBitText(bits, 70, 7);
      if (cs) v.callsign = cs;
      const name = getSixBitText(bits, 112, 20);
      if (name) v.shipname = name;
      const st = getBitsUnsigned(bits, 232, 8);
      v.shiptype = st;
      v.vessel_class = classifyVessel(st);
      const bow = getBitsUnsigned(bits, 240, 9);
      const stern = getBitsUnsigned(bits, 249, 9);
      const port = getBitsUnsigned(bits, 258, 6);
      const stbd = getBitsUnsigned(bits, 264, 6);
      if (bow + stern > 0) v.length_m = bow + stern;
      if (port + stbd > 0) v.beam_m = port + stbd;
      const draught = getBitsUnsigned(bits, 294, 8);
      if (draught > 0) v.draught_m = Math.round((draught / 10) * 10) / 10;
      const dest = getSixBitText(bits, 302, 20);
      if (dest) v.destination = dest;
    } else if ((msgType === 18 || msgType === 19) && bitCount >= 168) {
      const sogRaw = getBitsUnsigned(bits, 46, 10);
      if (sogRaw < 1023) v.sog_kt = Math.round((sogRaw / 10) * 10) / 10;
      const lonRaw = getBitsSigned(bits, 57, 28);
      const latRaw = getBitsSigned(bits, 85, 27);
      applyPos(lonRaw, latRaw);
      const cogRaw = getBitsUnsigned(bits, 112, 12);
      if (cogRaw < 3600) v.cog_deg = Math.round((cogRaw / 10) * 10) / 10;
      const hdg = getBitsUnsigned(bits, 124, 9);
      if (hdg < 360) v.heading_deg = hdg;
      if (msgType === 19 && bitCount >= 312) {
        const name = getSixBitText(bits, 143, 20);
        if (name) v.shipname = name;
        const st = getBitsUnsigned(bits, 263, 8);
        v.shiptype = st;
        v.vessel_class = classifyVessel(st);
      }
    } else if (msgType === 24 && bitCount >= 160) {
      const part = getBitsUnsigned(bits, 38, 2);
      if (part === 0) {
        const name = getSixBitText(bits, 40, 20);
        if (name) v.shipname = name;
      } else if (part === 1 && bitCount >= 168) {
        const st = getBitsUnsigned(bits, 40, 8);
        v.shiptype = st;
        v.vessel_class = classifyVessel(st);
        const cs = getSixBitText(bits, 90, 7);
        if (cs) v.callsign = cs;
      }
    }
  }

  snapshot(): AisSnapshot {
    const nowMs = Date.now();
    for (const [mmsi, v] of this.vessels.entries()) {
      if (nowMs - v.lastSeenMs > 1_800_000) {
        this.vessels.delete(mmsi);
      }
    }

    const list: VesselRecord[] = [];
    let withPos = 0;
    for (const v of this.vessels.values()) {
      if (v.lat !== null && v.lon !== null) withPos++;
      const { lastSeenMs, ...rest } = v;
      list.push({
        ...rest,
        age_s: Math.round((Math.max(0, nowMs - lastSeenMs) / 1000) * 10) / 10,
      });
    }

    list.sort((a, b) => {
      if ((a.lat === null) !== (b.lat === null)) return a.lat === null ? 1 : -1;
      return (a.dist_nm ?? 9999) - (b.dist_nm ?? 9999);
    });

    return {
      running: this.running,
      now: nowMs / 1000,
      messages: this.msgCount,
      vessel_count: list.length,
      with_pos_count: withPos,
      channels: ['161.975 MHz (87B/A)', '162.025 MHz (88B/B)'],
      vessels: list,
    };
  }
}

// =============================================================================
// GPS L1 C/A PRN 1..32 Gold-code FFT Acquisition (1575.42 MHz @ 2.048 MS/s)
// =============================================================================

export const GPS_L1_HZ = 1_575_420_000;
export const GPS_SAMPLE_RATE = 2_048_000;

const G2_TAPS: Record<number, [number, number]> = {
  1: [2, 6], 2: [3, 7], 3: [4, 8], 4: [5, 9], 5: [1, 9], 6: [2, 10], 7: [1, 8], 8: [2, 9],
  9: [3, 10], 10: [2, 3], 11: [3, 4], 12: [5, 6], 13: [6, 7], 14: [7, 8], 15: [8, 9], 16: [9, 10],
  17: [1, 4], 18: [2, 5], 19: [3, 6], 20: [4, 7], 21: [5, 8], 22: [6, 9], 23: [1, 3], 24: [4, 6],
  25: [5, 7], 26: [6, 8], 27: [7, 9], 28: [8, 10], 29: [1, 6], 30: [2, 7], 31: [3, 8], 32: [4, 9],
};

interface PrnFftConj {
  re: Float32Array;
  im: Float32Array;
}

const PRN_FFT_CONJ: Map<number, PrnFftConj> = (() => {
  const map = new Map<number, PrnFftConj>();
  for (let prn = 1; prn <= 32; prn++) {
    const [t1, t2] = G2_TAPS[prn];
    const g1 = new Uint8Array(10).fill(1);
    const g2 = new Uint8Array(10).fill(1);
    const chips = new Float32Array(1023);
    for (let idx = 0; idx < 1023; idx++) {
      const cG1 = g1[9];
      const cG2 = g2[t1 - 1] ^ g2[t2 - 1];
      chips[idx] = cG1 ^ cG2 ? -1.0 : 1.0;

      const fb1 = g1[2] ^ g1[9];
      for (let k = 9; k > 0; k--) g1[k] = g1[k - 1];
      g1[0] = fb1;

      const fb2 = g2[1] ^ g2[2] ^ g2[5] ^ g2[7] ^ g2[8] ^ g2[9];
      for (let k = 9; k > 0; k--) g2[k] = g2[k - 1];
      g2[0] = fb2;
    }

    const re = new Float32Array(2048);
    const im = new Float32Array(2048);
    for (let i = 0; i < 2048; i++) {
      re[i] = chips[Math.floor((i * 1023) / 2048)];
    }
    fft(re, im, false);
    for (let i = 0; i < 2048; i++) {
      im[i] = -im[i];
    }
    map.set(prn, { re, im });
  }
  return map;
})();

export async function acquireGpsL1Snapshot(
  raw: Uint8Array,
  biasT: boolean,
  ecoMode: boolean,
  running: boolean
): Promise<GpsSnapshot> {
  const epochLen = 2048;
  const totalSamples = raw.length >> 1;
  const nEpochs = Math.min(ecoMode ? 4 : 8, Math.floor(totalSamples / epochLen));
  if (nEpochs < 1) {
    throw new Error('Insufficient IQ samples for GPS L1 acquisition');
  }

  const usedSamples = nEpochs * epochLen;
  const iqRe = new Float32Array(usedSamples);
  const iqIm = new Float32Array(usedSamples);
  let meanI = 0;
  let meanQ = 0;
  for (let i = 0; i < usedSamples; i++) {
    const r = (raw[i * 2] - 127.5) / 128.0;
    const q = (raw[i * 2 + 1] - 127.5) / 128.0;
    iqRe[i] = r;
    iqIm[i] = q;
    meanI += r;
    meanQ += q;
  }
  meanI /= usedSamples;
  meanQ /= usedSamples;
  let varI = 0;
  for (let i = 0; i < usedSamples; i++) {
    iqRe[i] -= meanI;
    iqIm[i] -= meanQ;
    varI += iqRe[i] * iqRe[i];
  }
  const noiseStd = Math.round(Math.sqrt(varI / usedSamples) * 10000) / 10000;

  // 64-bin L1 spectral profile
  const specN = 64;
  const spWin = makeHannWindow(specN).win;
  const spRe = new Float32Array(specN);
  const spIm = new Float32Array(specN);
  for (let i = 0; i < specN; i++) {
    spRe[i] = iqRe[i] * spWin[i];
    spIm[i] = iqIm[i] * spWin[i];
  }
  fft(spRe, spIm, false);
  const l1Spectrum = new Array<number>(specN);
  for (let k = 0; k < specN; k++) {
    const shifted = (k + 32) % specN;
    const mag = Math.hypot(spRe[k], spIm[k]) / specN;
    const db = 10 * Math.log10(mag * mag + 1e-12);
    l1Spectrum[shifted] = Math.round(Math.max(0, Math.min(1, (db + 70.0) / 60.0)) * 1000) / 1000;
  }

  const dopplers: number[] = [];
  if (ecoMode) {
    for (let f = -4000; f <= 4000; f += 1000) dopplers.push(f);
  } else {
    for (let f = -5000; f <= 5000; f += 500) dopplers.push(f);
  }

  // Precompute carrier-stripped FFTs for each doppler & epoch
  const dopplerEpochRe: Float32Array[][] = [];
  const dopplerEpochIm: Float32Array[][] = [];
  for (let d = 0; d < dopplers.length; d++) {
    const fD = dopplers[d];
    const dStep = (-2.0 * Math.PI * fD) / GPS_SAMPLE_RATE;
    const epReList: Float32Array[] = [];
    const epImList: Float32Array[] = [];
    for (let e = 0; e < nEpochs; e++) {
      const re = new Float32Array(epochLen);
      const im = new Float32Array(epochLen);
      const base = e * epochLen;
      for (let k = 0; k < epochLen; k++) {
        const ang = dStep * k;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        re[k] = iqRe[base + k] * c - iqIm[base + k] * s;
        im[k] = iqRe[base + k] * s + iqIm[base + k] * c;
      }
      fft(re, im, false);
      epReList.push(re);
      epImList.push(im);
    }
    dopplerEpochRe.push(epReList);
    dopplerEpochIm.push(epImList);
  }

  const prodRe = new Float32Array(epochLen);
  const prodIm = new Float32Array(epochLen);
  const metricVec = new Float32Array(epochLen);
  const threshold = ecoMode ? 4.2 : 3.8;
  const p2Threshold = 1.55;
  const satellites: GpsSatellite[] = [];

  for (let prn = 1; prn <= 32; prn++) {
    const conj = PRN_FFT_CONJ.get(prn)!;
    let bestMetric = 0;
    let bestP2 = 0;
    let bestDoppler = 0;
    let bestPhase = 0;

    for (let d = 0; d < dopplers.length; d++) {
      metricVec.fill(0);
      for (let e = 0; e < nEpochs; e++) {
        const dRe = dopplerEpochRe[d][e];
        const dIm = dopplerEpochIm[d][e];
        for (let k = 0; k < epochLen; k++) {
          prodRe[k] = dRe[k] * conj.re[k] - dIm[k] * conj.im[k];
          prodIm[k] = dRe[k] * conj.im[k] + dIm[k] * conj.re[k];
        }
        fft(prodRe, prodIm, true);
        for (let k = 0; k < epochLen; k++) {
          metricVec[k] += prodRe[k] * prodRe[k] + prodIm[k] * prodIm[k];
        }
      }

      let peakIdx = 0;
      let peakVal = 0;
      let sumVal = 0;
      for (let k = 0; k < epochLen; k++) {
        const v = metricVec[k] / nEpochs;
        metricVec[k] = v;
        sumVal += v;
        if (v > peakVal) {
          peakVal = v;
          peakIdx = k;
        }
      }
      const meanVal = sumVal / epochLen + 1e-12;
      const ratio = peakVal / meanVal;
      if (ratio > bestMetric) {
        bestMetric = ratio;
        bestDoppler = dopplers[d];
        bestPhase = peakIdx;
        let secVal = 1e-12;
        for (let k = 0; k < epochLen; k++) {
          const dist = Math.min(Math.abs(k - peakIdx), epochLen - Math.abs(k - peakIdx));
          if (dist > 4 && metricVec[k] > secVal) {
            secVal = metricVec[k];
          }
        }
        bestP2 = peakVal / secVal;
      }
    }

    satellites.push({
      prn,
      snr_ratio: Math.round(bestMetric * 100) / 100,
      doppler_hz: bestDoppler,
      code_phase: bestPhase,
      detected: bestMetric >= threshold && bestP2 >= p2Threshold,
    });

    if (prn % 4 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  satellites.sort((a, b) => {
    if (a.detected !== b.detected) return a.detected ? -1 : 1;
    if (b.snr_ratio !== a.snr_ratio) return b.snr_ratio - a.snr_ratio;
    return a.prn - b.prn;
  });

  const detected = satellites.filter((s) => s.detected).length;
  let fixStatus = '';
  let note = '';
  if (detected >= 4) {
    fixStatus = `Acquired ${detected} GPS L1 PRNs (nav ready)`;
    note = '4+ GPS L1 satellites acquired on 1575.42 MHz.';
  } else if (detected > 0) {
    fixStatus = `Weak lock (${detected} PRN${detected !== 1 ? 's' : ''})`;
    note = 'Move active GPS antenna closer to open sky (4+ PRNs needed for 3D fix).';
  } else if (!biasT) {
    fixStatus = '0 SVs (Bias-T is off)';
    note =
      'V4L tuned cleanly to 1575.42 MHz, but passive dipole / unpowered LNA cannot see -130 dBm GPS. Connect an active GPS patch antenna and enable Bias-T, or use Browser GPS on the map.';
  } else {
    fixStatus = '0 SVs acquired indoors';
    note =
      'Bias-T is on, but no GPS L1 PRNs cleared threshold. Place the active GPS patch outdoors with clear sky view.';
  }

  return {
    running,
    scanning: false,
    timestamp: Date.now() / 1000,
    center_hz: GPS_L1_HZ,
    detected_count: detected,
    noise_floor_std: noiseStd,
    bias_t_enabled: biasT,
    fix_status: fixStatus,
    note,
    l1_spectrum: l1Spectrum,
    satellites,
  };
}

// =============================================================================
// FM Band Scanner FFT Helper (2.4 MS/s hops across 87.5-108.0 MHz)
// =============================================================================

export function measureFmHopPower(
  raw: Uint8Array,
  centerHz: number,
  sampleRate: number,
  targetFreqsHz: number[],
  outMap: Record<number, number>
): void {
  const nFft = 4096;
  const totalIq = Math.min(nFft * 8, raw.length >> 1);
  const nSegs = Math.floor(totalIq / nFft);
  if (nSegs < 1) return;

  let meanI = 0;
  let meanQ = 0;
  for (let i = 0; i < nSegs * nFft; i++) {
    meanI += (raw[i * 2] - 127.5) / 128.0;
    meanQ += (raw[i * 2 + 1] - 127.5) / 128.0;
  }
  meanI /= nSegs * nFft;
  meanQ /= nSegs * nFft;

  const { win, norm } = makeHannWindow(nFft);
  const re = new Float32Array(nFft);
  const im = new Float32Array(nFft);
  const pwrAvg = new Float32Array(nFft);
  const half = nFft >> 1;

  for (let s = 0; s < nSegs; s++) {
    const base = s * nFft;
    for (let k = 0; k < nFft; k++) {
      const idx = base + k;
      re[k] = ((raw[idx * 2] - 127.5) / 128.0 - meanI) * win[k];
      im[k] = ((raw[idx * 2 + 1] - 127.5) / 128.0 - meanQ) * win[k];
    }
    fft(re, im, false);
    const invNormSq = 1.0 / (norm * norm);
    for (let k = 0; k < nFft; k++) {
      const shifted = (k + half) % nFft;
      pwrAvg[shifted] += (re[k] * re[k] + im[k] * im[k]) * invNormSq;
    }
  }

  const pwrDb = new Float32Array(nFft);
  for (let k = 0; k < nFft; k++) {
    pwrDb[k] = 10 * Math.log10(pwrAvg[k] / nSegs + 1e-12);
  }

  const binHz = sampleRate / nFft;
  for (const fHz of targetFreqsHz) {
    if (Math.abs(fHz - centerHz) <= 1_050_000) {
      let peakDb = -120;
      for (let k = 0; k < nFft; k++) {
        const binFreq = centerHz + (k - half) * binHz;
        if (Math.abs(binFreq - fHz) <= 95_000) {
          if (pwrDb[k] > peakDb) peakDb = pwrDb[k];
        }
      }
      const rounded = Math.round(peakDb * 10) / 10;
      if (outMap[fHz] === undefined || rounded > outMap[fHz]) {
        outMap[fHz] = rounded;
      }
    }
  }
}

// =============================================================================
// Local FM Network Ranking (matches backend/config.py get_fm_networks_sorted)
// =============================================================================

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rKm = 6371.0;
  const toRad = Math.PI / 180;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  const dp = (lat2 - lat1) * toRad;
  const dl = (lon2 - lon1) * toRad;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2.0 * rKm * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0.0, 1.0 - a)));
}

export function rankFmNetworksLocal(
  networks: FmNetwork[],
  userLat: number,
  userLon: number,
  measuredDb: Record<number, number> = {}
): FmNetwork[] {
  const enriched = networks.map((net) => {
    const txWithRank = net.transmitters.map((tx) => {
      const distKm = Math.round(haversineKm(userLat, userLon, tx.lat, tx.lon) * 10) / 10;
      const erpKw = Math.max(0.05, tx.erp_kw || 3.0);
      const rawScore = 10.0 * Math.log10(erpKw * 1000.0) - 20.0 * Math.log10(Math.max(0.8, distKm));
      const estPct = Math.max(5, Math.min(100, Math.round((rawScore + 5.0) * 2.1)));
      const meas = measuredDb[tx.frequency_hz] ?? null;
      let measPct: number | null = null;
      let rankScore: number;
      let bars: number;
      if (meas !== null) {
        measPct = Math.max(0, Math.min(100, Math.round(((meas + 65.0) / 60.0) * 100.0)));
        rankScore = meas;
        bars = Math.max(1, Math.min(5, 1 + Math.floor(measPct / 22)));
      } else {
        rankScore = estPct;
        bars = Math.max(1, Math.min(5, 1 + Math.floor(estPct / 22)));
      }
      const nextTx: FmTransmitter = {
        ...tx,
        distance_km: distKm,
        est_strength_pct: estPct,
        measured_dbfs: meas !== null ? Math.round(meas * 10) / 10 : null,
        measured_pct: measPct,
        signal_bars: bars,
      };
      return { tx: nextTx, rank: rankScore };
    });

    txWithRank.sort((a, b) => b.rank - a.rank || a.tx.distance_km - b.tx.distance_km);
    const sortedTx = txWithRank.map((item) => item.tx);
    const best = sortedTx[0] ?? null;
    const bestRank = txWithRank[0]?.rank ?? -999;

    const nextNet: FmNetwork = {
      ...net,
      best_tx: best,
      transmitters: sortedTx,
    };
    return { net: nextNet, rank: bestRank };
  });

  enriched.sort((a, b) => b.rank - a.rank);
  return enriched.map((item) => item.net);
}

// =============================================================================
// Long-Range Flipper Zero Sub-GHz Chat Decoder (CC1101 GFSK 9.993 kbaud)
// =============================================================================

export const CHAT_IQ_RATE = 256_000;
export const CHAT_OFFSET_HZ = -64_000;
const CHAT_BB_RATE = 128_000;
const CHAT_BAUD = 9992.98095703125;
const CHAT_SPS = CHAT_BB_RATE / CHAT_BAUD;
const CHAT_MAX_LEN = 62;
const CHAT_MAX_HISTORY = 200;
const CHAT_BURST_MS = 250;

function crc16Cc1101(data: Uint8Array, length: number): number {
  let crc = 0xffff;
  for (let i = 0; i < length; i++) {
    crc ^= (data[i] & 0xff) << 8;
    for (let b = 0; b < 8; b++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x8005) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

function bytesToHex(bytes: Uint8Array, maxLen = bytes.length): string {
  const n = Math.min(bytes.length, maxLen);
  let out = '';
  for (let i = 0; i < n; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/[\s:-]/g, '');
  if (clean.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error('Hex key must be 64 hexadecimal characters (32 bytes / 256 bits).');
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export class WebFlipperChatDecoder {
  centerHz = 433_920_000;
  longRange = true;
  running = false;

  encryptionMode: FlipperEncryptionMode = 'none';
  private aesCryptoKey: CryptoKey | null = null;
  keyFingerprint: string | null = null;

  private readonly fftSize = 256;
  private readonly hann = makeHannWindow(256);
  private ncoPhaseIdx = 0;

  private lp1 = new ComplexBiquad();
  private lp2 = new ComplexBiquad();
  private lp3 = new ComplexBiquad();
  private prevBbR = 1;
  private prevBbI = 0;
  private maTail = new Float32Array(10);

  private demodBuf = new Float32Array(0);
  private envBuf = new Float32Array(0);

  private readonly syncOffsets: Int32Array;
  private readonly syncSpan: number;
  private readonly syncTemplate: Float32Array;
  private readonly syncBitsPm: Int8Array;
  private readonly maxPacketSamples: number;

  private messages: FlipperChatMessage[] = [];
  private packets: FlipperRawPacket[] = [];
  private rawLockedPayloads = new Map<number, Uint8Array>();
  private replayCounters = new Map<string, number>();
  private msgSeq = 0;
  private pktSeq = 0;

  private burstChunks: Uint8Array[] = [];
  private burstLastMs = 0;
  private burstFreqHz = 433_920_000;
  private burstRssiSum = 0;
  private burstSnrSum = 0;
  private burstCfoSum = 0;
  private burstPktCount = 0;
  private burstFec = false;

  private packetsRx = 0;
  private crcOk = 0;
  private fecRecoveredCount = 0;
  private decryptedCount = 0;
  private lockedCount = 0;
  private plaintextCount = 0;
  private replayCount = 0;
  private lastRssiDb: number | null = null;
  private lastSnrDb: number | null = null;
  private lastCfoHz: number | null = null;
  private noiseFloorDb = -75.0;
  private peakDb = -75.0;

  constructor(centerHz = 433_920_000, longRange = true) {
    this.centerHz = centerHz;
    this.longRange = longRange;
    this.configureFilter();

    const header = [0xaa, 0xaa, 0x46, 0x4c, 0x46, 0x4c];
    this.syncBitsPm = new Int8Array(48);
    const rawTpl = new Float32Array(48);
    let mean = 0;
    for (let i = 0; i < header.length; i++) {
      for (let b = 0; b < 8; b++) {
        const bit = (header[i] >> (7 - b)) & 1;
        const val = bit ? 1 : -1;
        const idx = i * 8 + b;
        this.syncBitsPm[idx] = val;
        rawTpl[idx] = val;
        mean += val;
      }
    }
    mean /= 48;
    let normSq = 0;
    for (let i = 0; i < 48; i++) {
      rawTpl[i] -= mean;
      normSq += rawTpl[i] * rawTpl[i];
    }
    const invNorm = 1 / Math.sqrt(normSq);
    this.syncTemplate = new Float32Array(48);
    for (let i = 0; i < 48; i++) {
      this.syncTemplate[i] = rawTpl[i] * invNorm;
    }

    this.syncOffsets = new Int32Array(48);
    for (let i = 0; i < 48; i++) {
      this.syncOffsets[i] = Math.round(i * CHAT_SPS);
    }
    this.syncSpan = this.syncOffsets[47] + 1;
    this.maxPacketSamples = Math.ceil((48 + (1 + CHAT_MAX_LEN + 2) * 8) * CHAT_SPS) + 32;
  }

  private configureFilter(): void {
    const fc = this.longRange ? 32_000 : 48_000;
    this.lp1.configureLowpass(fc, CHAT_IQ_RATE, 0.5176);
    this.lp2.configureLowpass(fc, CHAT_IQ_RATE, 0.7071);
    this.lp3.configureLowpass(fc, CHAT_IQ_RATE, 1.9319);
    this.lp1.reset();
    this.lp2.reset();
    this.lp3.reset();
  }

  resetStream(centerHz: number, longRange: boolean): void {
    this.centerHz = centerHz;
    if (this.longRange !== longRange) {
      this.longRange = longRange;
    }
    this.configureFilter();
    this.ncoPhaseIdx = 0;
    this.prevBbR = 1;
    this.prevBbI = 0;
    this.maTail.fill(0);
    this.demodBuf = new Float32Array(0);
    this.envBuf = new Float32Array(0);
    this.running = true;
  }

  setLongRange(longRange: boolean): void {
    if (this.longRange !== longRange) {
      this.longRange = longRange;
      this.configureFilter();
    }
  }

  async updateCrypto(mode: FlipperEncryptionMode, secret = ''): Promise<void> {
    const trimmed = secret.trim();
    if (mode === 'none' || !trimmed) {
      this.encryptionMode = 'none';
      this.aesCryptoKey = null;
      this.keyFingerprint = null;
      return;
    }
    let keyBytes: Uint8Array;
    if (mode === 'password') {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
      keyBytes = new Uint8Array(digest);
    } else if (mode === 'hex') {
      keyBytes = hexToBytes(trimmed);
    } else {
      throw new Error(`Unsupported encryption mode: ${mode}`);
    }

    const keyCopy = new Uint8Array(keyBytes);
    this.aesCryptoKey = await crypto.subtle.importKey(
      'raw',
      keyCopy,
      { name: 'AES-GCM' },
      false,
      ['decrypt']
    );
    const fpDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', keyCopy));
    this.keyFingerprint = bytesToHex(fpDigest, 4);
    this.encryptionMode = mode;
    await this.retroactiveUnlock();
  }

  clear(): void {
    this.messages = [];
    this.packets = [];
    this.rawLockedPayloads.clear();
    this.replayCounters.clear();
    this.burstChunks = [];
    this.burstPktCount = 0;
    this.packetsRx = 0;
    this.crcOk = 0;
    this.fecRecoveredCount = 0;
    this.decryptedCount = 0;
    this.lockedCount = 0;
    this.plaintextCount = 0;
    this.replayCount = 0;
    this.lastRssiDb = null;
    this.lastSnrDb = null;
    this.lastCfoHz = null;
  }

  private sampleInterp(arr: Float32Array, pos: number): number {
    const idx = Math.floor(pos);
    if (idx < 0) return arr[0];
    if (idx + 1 >= arr.length) return arr[arr.length - 1];
    const frac = pos - idx;
    return arr[idx] * (1 - frac) + arr[idx + 1] * frac;
  }

  private tryDecodeAt(
    basePos: number
  ): { payload: Uint8Array; fecRecovered: boolean; rssiDb: number; snrDb: number; cfoHz: number; endPos: number } | null {
    if (basePos + 8 * CHAT_SPS >= this.demodBuf.length) return null;
    const syncStart = basePos - 48 * CHAT_SPS;
    if (syncStart < 0) return null;

    const syncVals = new Float64Array(48);
    let posSum = 0;
    let posCnt = 0;
    let negSum = 0;
    let negCnt = 0;
    for (let k = 0; k < 48; k++) {
      const v = this.sampleInterp(this.demodBuf, syncStart + k * CHAT_SPS);
      syncVals[k] = v;
      if (this.syncBitsPm[k] > 0) {
        posSum += v;
        posCnt++;
      } else {
        negSum += v;
        negCnt++;
      }
    }
    const meanPos = posSum / Math.max(1, posCnt);
    const meanNeg = negSum / Math.max(1, negCnt);
    const dcBias = 0.5 * (meanPos + meanNeg);
    const devAmp = 0.5 * (meanPos - meanNeg);
    if (devAmp <= 0.08) return null;

    let noiseSq = 0;
    for (let k = 0; k < 48; k++) {
      const exp = dcBias + this.syncBitsPm[k] * devAmp;
      const err = syncVals[k] - exp;
      noiseSq += err * err;
    }
    const noiseVar = noiseSq / 48;
    const snrDb = 10 * Math.log10(Math.max(1e-6, (devAmp * devAmp) / Math.max(1e-6, noiseVar)));
    const cfoHz = dcBias * (CHAT_BB_RATE / (2 * Math.PI));

    const timingOffsets = this.longRange ? [0, -0.35, 0.35] : [0];
    for (const dt of timingOffsets) {
      const bit0Pos = basePos + dt;
      if (bit0Pos + 8 * CHAT_SPS >= this.demodBuf.length) continue;

      let pktLen = 0;
      const lenSoft = new Float64Array(8);
      for (let k = 0; k < 8; k++) {
        const sv = this.sampleInterp(this.demodBuf, bit0Pos + k * CHAT_SPS) - dcBias;
        lenSoft[k] = Math.abs(sv);
        pktLen = (pktLen << 1) | (sv > 0 ? 1 : 0);
      }

      const candidates: [number, number][] = [[pktLen, -1]];
      if ((pktLen < 1 || pktLen > CHAT_MAX_LEN) && this.longRange) {
        const lenIdx = [0, 1, 2, 3, 4, 5, 6, 7].sort((a, b) => lenSoft[a] - lenSoft[b]).slice(0, 3);
        for (const fi of lenIdx) {
          const alt = pktLen ^ (1 << (7 - fi));
          if (alt >= 1 && alt <= CHAT_MAX_LEN) {
            candidates.push([alt, fi]);
          }
        }
      }

      for (const [candLen, preFlip] of candidates) {
        if (candLen < 1 || candLen > CHAT_MAX_LEN) continue;
        const totalBits = (1 + candLen + 2) * 8;
        const endPos = bit0Pos + (totalBits - 1) * CHAT_SPS;
        if (endPos >= this.demodBuf.length) continue;

        const softVals = new Float64Array(totalBits);
        const bits = new Uint8Array(totalBits);
        for (let k = 0; k < totalBits; k++) {
          const sv = this.sampleInterp(this.demodBuf, bit0Pos + k * CHAT_SPS) - dcBias;
          softVals[k] = sv;
          bits[k] = sv > 0 ? 1 : 0;
        }
        if (preFlip >= 0) bits[preFlip] ^= 1;

        const packBytes = (): Uint8Array => {
          const out = new Uint8Array(1 + candLen + 2);
          for (let i = 0; i < out.length; i++) {
            let v = 0;
            const bBase = i * 8;
            for (let j = 0; j < 8; j++) v = (v << 1) | bits[bBase + j];
            out[i] = v;
          }
          return out;
        };

        let frame = packBytes();
        let rxCrc = (frame[1 + candLen] << 8) | frame[2 + candLen];
        let fecRecovered = preFlip >= 0;

        if (crc16Cc1101(frame, 1 + candLen) !== rxCrc) {
          if (!this.longRange) continue;
          const indices = new Int32Array(totalBits);
          for (let i = 0; i < totalBits; i++) indices[i] = i;
          indices.sort((a, b) => Math.abs(softVals[a]) - Math.abs(softVals[b]));
          let recovered = false;
          const lim = Math.min(16, totalBits);
          for (let p = 0; p < lim; p++) {
            const bi = indices[p];
            bits[bi] ^= 1;
            const testFrame = packBytes();
            const testCrc = (testFrame[1 + candLen] << 8) | testFrame[2 + candLen];
            if (testFrame[0] === candLen && crc16Cc1101(testFrame, 1 + candLen) === testCrc) {
              frame = testFrame;
              rxCrc = testCrc;
              recovered = true;
              fecRecovered = true;
              break;
            }
            bits[bi] ^= 1;
          }
          if (!recovered) continue;
        }

        const payload = frame.slice(1, 1 + candLen);
        const sIdx = Math.max(0, Math.floor(syncStart));
        const eIdx = Math.min(this.envBuf.length, Math.floor(endPos) + 1);
        let pwrSum = 0;
        for (let i = sIdx; i < eIdx; i++) pwrSum += this.envBuf[i];
        const meanPwr = eIdx > sIdx ? pwrSum / (eIdx - sIdx) : 1e-9;
        const rssiDb = Math.max(-95, Math.min(0, 10 * Math.log10(Math.max(1e-12, meanPwr))));

        return {
          payload,
          fecRecovered,
          rssiDb: Math.round(rssiDb * 10) / 10,
          snrDb: Math.round(snrDb * 10) / 10,
          cfoHz: Math.round(cfoHz * 10) / 10,
          endPos,
        };
      }
    }
    return null;
  }

  private splitSenderAndText(line: string): { sender: string; text: string } {
    const cleaned = line
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g, '')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .replace(/[\r\n\0]+$/g, '')
      .trim();
    const colon = cleaned.indexOf(':');
    if (colon > 0 && colon <= 28) {
      const prefix = cleaned.slice(0, colon).trim();
      const rest = cleaned.slice(colon + 1).trimStart();
      if (prefix.length > 0 && /^[\x20-\x7e]+$/.test(prefix)) {
        return { sender: prefix, text: rest };
      }
    }
    return { sender: 'Flipper Peer', text: cleaned };
  }

  private looksPrintableText(raw: Uint8Array): boolean {
    if (raw.length === 0) return false;
    let ok = 0;
    for (let i = 0; i < raw.length; i++) {
      const b = raw[i];
      if (b === 9 || b === 10 || b === 13 || b === 27 || (b >= 32 && b <= 126)) ok++;
    }
    return ok / raw.length >= 0.85;
  }

  private async tryDecryptEsubghz(
    raw: Uint8Array
  ): Promise<{ text: string; runIdHex: string; counter: number; replayWarn: boolean } | null> {
    if (!this.aesCryptoKey) return null;

    // Layout A: run_id(8) || counter(4 BE) || iv(12) || tag(16) || ciphertext(>=1)
    if (raw.length >= 41) {
      const runId = raw.slice(0, 8);
      const ctrBytes = raw.slice(8, 12);
      const iv = raw.slice(12, 24);
      const tag = raw.slice(24, 40);
      const ct = raw.slice(40);
      const combined = new Uint8Array(ct.length + tag.length);
      combined.set(ct, 0);
      combined.set(tag, ct.length);
      const aad = new Uint8Array(12);
      aad.set(runId, 0);
      aad.set(ctrBytes, 8);
      try {
        const ptBuf = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
          this.aesCryptoKey,
          combined
        );
        const runHex = bytesToHex(runId);
        const counter =
          ((ctrBytes[0] << 24) | (ctrBytes[1] << 16) | (ctrBytes[2] << 8) | ctrBytes[3]) >>> 0;
        const prev = this.replayCounters.get(runHex);
        const replayWarn = prev !== undefined && counter <= prev;
        if (prev === undefined || counter > prev) {
          this.replayCounters.set(runHex, counter);
        }
        const text = new TextDecoder().decode(ptBuf).replace(/[\r\n\0]+$/g, '').trim();
        return { text, runIdHex: runHex, counter, replayWarn };
      } catch {
        // try fallback layout
      }
    }

    // Layout B: iv(12) || tag(16) || ciphertext, run_id(8)||counter(4) inside plaintext
    if (raw.length >= 29) {
      const iv = raw.slice(0, 12);
      const tag = raw.slice(12, 28);
      const ct = raw.slice(28);
      const combined = new Uint8Array(ct.length + tag.length);
      combined.set(ct, 0);
      combined.set(tag, ct.length);
      try {
        const ptBytes = new Uint8Array(
          await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv, tagLength: 128 },
            this.aesCryptoKey,
            combined
          )
        );
        if (ptBytes.length > 12) {
          const runId = ptBytes.slice(0, 8);
          const runHex = bytesToHex(runId);
          const counter =
            ((ptBytes[8] << 24) | (ptBytes[9] << 16) | (ptBytes[10] << 8) | ptBytes[11]) >>> 0;
          const prev = this.replayCounters.get(runHex);
          const replayWarn = prev !== undefined && counter <= prev;
          if (prev === undefined || counter > prev) {
            this.replayCounters.set(runHex, counter);
          }
          const text = new TextDecoder().decode(ptBytes.slice(12)).replace(/[\r\n\0]+$/g, '').trim();
          return { text, runIdHex: runHex, counter, replayWarn };
        }
        const text = new TextDecoder().decode(ptBytes).replace(/[\r\n\0]+$/g, '').trim();
        return { text, runIdHex: '', counter: 0, replayWarn: false };
      } catch {
        // invalid tag
      }
    }

    return null;
  }

  private pushMessage(msg: FlipperChatMessage): void {
    this.messages.push(msg);
    if (this.messages.length > CHAT_MAX_HISTORY) {
      const dropped = this.messages.shift();
      if (dropped) this.rawLockedPayloads.delete(dropped.id);
    }
  }

  private async emitMessage(
    raw: Uint8Array,
    freqHz: number,
    rssiDb: number,
    snrDb: number,
    cfoHz: number,
    pktCount: number,
    fecRecovered: boolean,
    tsSec: number
  ): Promise<void> {
    if (raw.length === 0) return;

    if (this.aesCryptoKey) {
      const dec = await this.tryDecryptEsubghz(raw);
      if (dec) {
        const { sender, text } = this.splitSenderAndText(dec.text);
        this.msgSeq++;
        this.decryptedCount++;
        if (dec.replayWarn) this.replayCount++;
        this.pushMessage({
          id: this.msgSeq,
          ts: tsSec,
          sender,
          text,
          status: 'decrypted',
          frequency_hz: freqHz,
          rssi_db: rssiDb,
          snr_db: snrDb,
          cfo_hz: cfoHz,
          packet_count: pktCount,
          fec_recovered: fecRecovered,
          replay_warning: dec.replayWarn,
          run_id: dec.runIdHex || null,
          counter: dec.runIdHex ? dec.counter : null,
          raw_hex: bytesToHex(raw, 64),
          byte_len: raw.length,
        });
        return;
      }
    }

    if (this.looksPrintableText(raw)) {
      const decoded = new TextDecoder().decode(raw);
      const lines = decoded.split(/\r?\n/).filter((ln) => ln.replace(/\0/g, '').trim().length > 0);
      for (const ln of lines) {
        const { sender, text } = this.splitSenderAndText(ln);
        this.msgSeq++;
        this.plaintextCount++;
        this.pushMessage({
          id: this.msgSeq,
          ts: tsSec,
          sender,
          text,
          status: 'plaintext',
          frequency_hz: freqHz,
          rssi_db: rssiDb,
          snr_db: snrDb,
          cfo_hz: cfoHz,
          packet_count: pktCount,
          fec_recovered: fecRecovered,
          replay_warning: false,
          run_id: null,
          counter: null,
          raw_hex: bytesToHex(raw, 64),
          byte_len: raw.length,
        });
      }
      return;
    }

    this.msgSeq++;
    const msgId = this.msgSeq;
    this.lockedCount++;
    this.rawLockedPayloads.set(msgId, raw);
    const runPreview = raw.length >= 12 ? bytesToHex(raw, 8) : null;
    const ctrPreview =
      raw.length >= 12 ? ((raw[8] << 24) | (raw[9] << 16) | (raw[10] << 8) | raw[11]) >>> 0 : null;
    this.pushMessage({
      id: msgId,
      ts: tsSec,
      sender: 'Encrypted Node',
      text: this.aesCryptoKey
        ? 'Encrypted payload — key did not match GCM tag.'
        : 'Encrypted esubghz_chat message — enter password or hex key to unlock.',
      status: 'locked',
      frequency_hz: freqHz,
      rssi_db: rssiDb,
      snr_db: snrDb,
      cfo_hz: cfoHz,
      packet_count: pktCount,
      fec_recovered: fecRecovered,
      replay_warning: false,
      run_id: runPreview,
      counter: ctrPreview,
      raw_hex: bytesToHex(raw, 96),
      byte_len: raw.length,
    });
  }

  private async retroactiveUnlock(): Promise<void> {
    if (!this.aesCryptoKey || this.rawLockedPayloads.size === 0) return;
    for (let i = 0; i < this.messages.length; i++) {
      const msg = this.messages[i];
      if (msg.status !== 'locked') continue;
      const raw = this.rawLockedPayloads.get(msg.id);
      if (!raw) continue;
      const dec = await this.tryDecryptEsubghz(raw);
      if (dec) {
        const { sender, text } = this.splitSenderAndText(dec.text);
        this.lockedCount = Math.max(0, this.lockedCount - 1);
        this.decryptedCount++;
        if (dec.replayWarn) this.replayCount++;
        this.messages[i] = {
          ...msg,
          sender,
          text,
          status: 'decrypted',
          replay_warning: dec.replayWarn,
          run_id: dec.runIdHex || msg.run_id,
          counter: dec.runIdHex ? dec.counter : msg.counter,
        };
        this.rawLockedPayloads.delete(msg.id);
      }
    }
  }

  async flushBurst(force = false, nowMs = Date.now()): Promise<boolean> {
    if (this.burstChunks.length === 0) return false;
    if (!force && nowMs - this.burstLastMs < CHAT_BURST_MS) return false;

    let totalLen = 0;
    for (const c of this.burstChunks) totalLen += c.length;
    const merged = new Uint8Array(totalLen);
    let off = 0;
    for (const c of this.burstChunks) {
      merged.set(c, off);
      off += c.length;
    }

    const n = Math.max(1, this.burstPktCount);
    await this.emitMessage(
      merged,
      this.burstFreqHz,
      Math.round((this.burstRssiSum / n) * 10) / 10,
      Math.round((this.burstSnrSum / n) * 10) / 10,
      Math.round((this.burstCfoSum / n) * 10) / 10,
      n,
      this.burstFec,
      this.burstLastMs / 1000
    );

    this.burstChunks = [];
    this.burstPktCount = 0;
    this.burstRssiSum = 0;
    this.burstSnrSum = 0;
    this.burstCfoSum = 0;
    this.burstFec = false;
    return true;
  }

  async processUint8Iq(
    rawBytes: Uint8Array
  ): Promise<{ waterfall: WaterfallFrame | null; hadActivity: boolean }> {
    const nSamp = rawBytes.length >> 1;
    if (nSamp < 8) return { waterfall: null, hadActivity: false };

    let meanI = 0;
    let meanQ = 0;
    const iqR = new Float32Array(nSamp);
    const iqI = new Float32Array(nSamp);
    for (let k = 0; k < nSamp; k++) {
      const iVal = (rawBytes[k * 2] - 127.5) / 128;
      const qVal = (rawBytes[k * 2 + 1] - 127.5) / 128;
      iqR[k] = iVal;
      iqI[k] = qVal;
      meanI += iVal;
      meanQ += qVal;
    }
    meanI /= nSamp;
    meanQ /= nSamp;

    // Exact -fs/4 (-64 kHz) complex shift
    const shiftR = new Float32Array(nSamp);
    const shiftI = new Float32Array(nSamp);
    let phase = this.ncoPhaseIdx;
    for (let k = 0; k < nSamp; k++) {
      const r = iqR[k] - meanI;
      const im = iqI[k] - meanQ;
      const p = phase & 3;
      if (p === 0) {
        shiftR[k] = r;
        shiftI[k] = im;
      } else if (p === 1) {
        shiftR[k] = im;
        shiftI[k] = -r;
      } else if (p === 2) {
        shiftR[k] = -r;
        shiftI[k] = -im;
      } else {
        shiftR[k] = -im;
        shiftI[k] = r;
      }
      phase++;
    }
    this.ncoPhaseIdx = phase & 3;

    // 256-bin FFT waterfall
    let wfFrame: WaterfallFrame | null = null;
    if (nSamp >= this.fftSize) {
      const nSegs = Math.min(8, Math.floor(nSamp / this.fftSize));
      const pwrAvg = new Float32Array(this.fftSize);
      const re = new Float32Array(this.fftSize);
      const im = new Float32Array(this.fftSize);
      const half = this.fftSize >> 1;
      const invNormSq = 1 / (this.hann.norm * this.hann.norm);
      for (let s = 0; s < nSegs; s++) {
        const base = s * this.fftSize;
        for (let k = 0; k < this.fftSize; k++) {
          const w = this.hann.win[k];
          re[k] = shiftR[base + k] * w;
          im[k] = shiftI[base + k] * w;
        }
        fft(re, im, false);
        for (let k = 0; k < this.fftSize; k++) {
          const sh = (k + half) % this.fftSize;
          pwrAvg[sh] += (re[k] * re[k] + im[k] * im[k]) * invNormSq;
        }
      }
      const bins = new Array<number>(this.fftSize);
      const sortedDb = new Float32Array(this.fftSize);
      let peak = -120;
      for (let k = 0; k < this.fftSize; k++) {
        const db = 10 * Math.log10(pwrAvg[k] / nSegs + 1e-12);
        sortedDb[k] = db;
        if (db > peak) peak = db;
        bins[k] = Math.max(0, Math.min(255, Math.round(((db + 75) / 70) * 255)));
      }
      sortedDb.sort();
      this.noiseFloorDb = Math.round(sortedDb[this.fftSize >> 1] * 10) / 10;
      this.peakDb = Math.round(peak * 10) / 10;
      wfFrame = {
        type: 'waterfall',
        center_hz: this.centerHz,
        span_hz: CHAT_IQ_RATE,
        bandwidth_hz: this.longRange ? 64_000 : 96_000,
        min_db: -75,
        max_db: -5,
        bins,
      };
    }

    // 6th-order lowpass + decimate by 2 -> 128 kS/s + quadrature discriminator + 11-tap MA
    const bbLen = nSamp >> 1;
    const dphi = new Float32Array(bbLen);
    const newEnv = new Float32Array(bbLen);
    let bbIdx = 0;
    for (let k = 0; k < nSamp; k++) {
      this.lp1.process(shiftR[k], shiftI[k]);
      this.lp2.process(this.lp1.outR, this.lp1.outI);
      this.lp3.process(this.lp2.outR, this.lp2.outI);
      if ((k & 1) === 0 && bbIdx < bbLen) {
        const br = this.lp3.outR;
        const bi = this.lp3.outI;
        newEnv[bbIdx] = br * br + bi * bi;
        const dot = br * this.prevBbR + bi * this.prevBbI;
        const cross = bi * this.prevBbR - br * this.prevBbI;
        dphi[bbIdx] = Math.atan2(cross, dot);
        this.prevBbR = br;
        this.prevBbI = bi;
        bbIdx++;
      }
    }

    const joined = new Float32Array(10 + bbLen);
    joined.set(this.maTail, 0);
    joined.set(dphi, 10);
    this.maTail.set(dphi.subarray(Math.max(0, bbLen - 10)));

    const newMa = new Float32Array(bbLen);
    let winSum = 0;
    for (let i = 0; i < 10; i++) winSum += joined[i];
    for (let i = 0; i < bbLen; i++) {
      winSum += joined[i + 10];
      newMa[i] = winSum / 11;
      winSum -= joined[i];
    }

    const prevLen = this.demodBuf.length;
    const nextDemod = new Float32Array(prevLen + bbLen);
    nextDemod.set(this.demodBuf, 0);
    nextDemod.set(newMa, prevLen);
    this.demodBuf = nextDemod;

    const nextEnv = new Float32Array(prevLen + bbLen);
    nextEnv.set(this.envBuf, 0);
    nextEnv.set(newEnv, prevLen);
    this.envBuf = nextEnv;

    let hadActivity = false;
    let decodedUntil = 0;
    const nowMs = Date.now();

    if (this.demodBuf.length > this.syncSpan + 16) {
      const scanLimit = this.demodBuf.length - this.syncSpan - 8;
      let pos = 0;
      while (pos < scanLimit) {
        let segMean = 0;
        for (let k = 0; k < 48; k++) segMean += this.demodBuf[pos + this.syncOffsets[k]];
        segMean /= 48;

        let dot = 0;
        let sq = 0;
        for (let k = 0; k < 48; k++) {
          const v = this.demodBuf[pos + this.syncOffsets[k]] - segMean;
          sq += v * v;
          dot += v * this.syncTemplate[k];
        }
        const denom = Math.sqrt(sq);
        if (denom > 1e-4 && dot / denom >= 0.62) {
          let bestPos = pos;
          let bestCorr = dot / denom;
          const lo = Math.max(0, pos - 3);
          const hi = Math.min(scanLimit - 1, pos + 3);
          for (let cand = lo; cand <= hi; cand++) {
            let cm = 0;
            for (let k = 0; k < 48; k++) cm += this.demodBuf[cand + this.syncOffsets[k]];
            cm /= 48;
            let cd = 0;
            let csq = 0;
            for (let k = 0; k < 48; k++) {
              const v = this.demodBuf[cand + this.syncOffsets[k]] - cm;
              csq += v * v;
              cd += v * this.syncTemplate[k];
            }
            const cden = Math.sqrt(csq);
            if (cden > 1e-4 && cd / cden > bestCorr) {
              bestCorr = cd / cden;
              bestPos = cand;
            }
          }

          const syncEnd = bestPos + 48 * CHAT_SPS;
          let decoded = null;
          for (const sub of [0, -0.5, 0.5]) {
            decoded = this.tryDecodeAt(syncEnd + sub);
            if (decoded) break;
          }
          if (decoded) {
            hadActivity = true;
            this.packetsRx++;
            this.crcOk++;
            if (decoded.fecRecovered) this.fecRecoveredCount++;
            this.lastRssiDb = decoded.rssiDb;
            this.lastSnrDb = decoded.snrDb;
            this.lastCfoHz = decoded.cfoHz;

            this.pktSeq++;
            let ascii = '';
            const prevLenAscii = Math.min(decoded.payload.length, 48);
            for (let i = 0; i < prevLenAscii; i++) {
              const b = decoded.payload[i];
              ascii += b >= 32 && b <= 126 ? String.fromCharCode(b) : '.';
            }
            this.packets.push({
              id: this.pktSeq,
              ts: nowMs / 1000,
              frequency_hz: this.centerHz,
              length: decoded.payload.length,
              crc_ok: true,
              fec_recovered: decoded.fecRecovered,
              rssi_db: decoded.rssiDb,
              snr_db: decoded.snrDb,
              cfo_hz: decoded.cfoHz,
              hex: bytesToHex(decoded.payload),
              ascii,
            });
            if (this.packets.length > CHAT_MAX_HISTORY) this.packets.shift();

            if (this.burstChunks.length > 0 && nowMs - this.burstLastMs >= CHAT_BURST_MS) {
              await this.flushBurst(true, nowMs);
            }
            this.burstChunks.push(decoded.payload);
            this.burstLastMs = nowMs;
            this.burstFreqHz = this.centerHz;
            this.burstRssiSum += decoded.rssiDb;
            this.burstSnrSum += decoded.snrDb;
            this.burstCfoSum += decoded.cfoHz;
            this.burstPktCount++;
            this.burstFec = this.burstFec || decoded.fecRecovered;

            // Immediate flush if encrypted burst authenticates or plaintext ends with newline
            let mergedLen = 0;
            for (const c of this.burstChunks) mergedLen += c.length;
            const merged = new Uint8Array(mergedLen);
            let mOff = 0;
            for (const c of this.burstChunks) {
              merged.set(c, mOff);
              mOff += c.length;
            }
            if (this.aesCryptoKey && (await this.tryDecryptEsubghz(merged))) {
              await this.flushBurst(true, nowMs);
            } else if (
              !this.aesCryptoKey &&
              merged.includes(10) &&
              this.looksPrintableText(merged)
            ) {
              await this.flushBurst(true, nowMs);
            }

            const nextPos = Math.max(pos + 2, Math.floor(decoded.endPos) + 1);
            decodedUntil = Math.max(decodedUntil, nextPos);
            pos = nextPos;
            continue;
          }
        }
        pos += 2;
      }
    }

    const drop = Math.max(decodedUntil, Math.max(0, this.demodBuf.length - this.maxPacketSamples));
    if (drop > 0) {
      this.demodBuf = this.demodBuf.slice(drop);
      this.envBuf = this.envBuf.slice(drop);
    }

    if (await this.flushBurst(false, nowMs)) {
      hadActivity = true;
    }

    return { waterfall: wfFrame, hadActivity };
  }

  snapshot(): FlipperChatSnapshot {
    return {
      running: this.running,
      receive_only: true,
      frequency_hz: this.centerHz,
      long_range: this.longRange,
      encryption_mode: this.encryptionMode,
      key_configured: this.aesCryptoKey !== null,
      key_fingerprint: this.keyFingerprint,
      stats: {
        packets_rx: this.packetsRx,
        crc_ok: this.crcOk,
        fec_recovered: this.fecRecoveredCount,
        decrypted_count: this.decryptedCount,
        locked_count: this.lockedCount,
        plaintext_count: this.plaintextCount,
        replay_count: this.replayCount,
        last_rssi_db: this.lastRssiDb,
        last_snr_db: this.lastSnrDb,
        last_cfo_hz: this.lastCfoHz,
        noise_floor_db: this.noiseFloorDb,
        peak_db: this.peakDb,
      },
      messages: [...this.messages],
      packets: [...this.packets].reverse(),
    };
  }
}
