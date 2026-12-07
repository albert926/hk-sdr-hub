import { wsUrl } from './api';
import { AudioMeta } from './types';

/**
 * Low-latency Web Audio player consuming 48 kHz (standard) or 24 kHz (Eco mode)
 * mono int16 PCM binary frames over /ws/audio with adaptive linear resampling.
 */
export class PcmStreamPlayer {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private procNode: ScriptProcessorNode | null = null;
  private ws: WebSocket | null = null;
  private ring = new Float32Array(48000 * 2);
  private writeIdx = 0;
  private readIdx = 0;
  private available = 0;
  private muted = false;
  private volume = 0.85;
  private inputSampleRate = 48000;
  private onMeta?: (meta: AudioMeta) => void;
  private onStateChange?: (connected: boolean, needsGesture: boolean) => void;

  constructor(
    onMeta?: (meta: AudioMeta) => void,
    onStateChange?: (connected: boolean, needsGesture: boolean) => void
  ) {
    this.onMeta = onMeta;
    this.onStateChange = onStateChange;
  }

  public async ensureAudioReady(): Promise<boolean> {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ sampleRate: 48000 });
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;

      this.procNode = this.ctx.createScriptProcessor(2048, 0, 1);
      this.procNode.onaudioprocess = (ev) => {
        const out = ev.outputBuffer.getChannelData(0);
        const len = out.length;
        if (this.available < len) {
          const avail = this.available;
          for (let i = 0; i < avail; i++) {
            out[i] = this.ring[this.readIdx];
            this.readIdx = (this.readIdx + 1) % this.ring.length;
          }
          for (let i = avail; i < len; i++) {
            out[i] = 0;
          }
          this.available = 0;
        } else {
          for (let i = 0; i < len; i++) {
            out[i] = this.ring[this.readIdx];
            this.readIdx = (this.readIdx + 1) % this.ring.length;
          }
          this.available -= len;
        }
      };

      this.procNode.connect(this.gainNode);
      this.gainNode.connect(this.ctx.destination);
    }

    if (this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch {
        this.onStateChange?.(Boolean(this.ws && this.ws.readyState === WebSocket.OPEN), true);
        return false;
      }
    }
    const suspended = this.ctx.state !== 'running';
    this.onStateChange?.(Boolean(this.ws && this.ws.readyState === WebSocket.OPEN), suspended);
    return !suspended;
  }

  public connect(): void {
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.clearBuffer();
    const ws = new WebSocket(wsUrl('/ws/audio'));
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      const suspended = !this.ctx || this.ctx.state !== 'running';
      this.onStateChange?.(true, suspended);
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const parsed = JSON.parse(ev.data) as AudioMeta;
          if (parsed.type === 'audio_meta') {
            if (parsed.sample_rate) {
              this.inputSampleRate = parsed.sample_rate;
            }
            this.onMeta?.(parsed);
          }
        } catch {
          // ignore
        }
        return;
      }

      if (ev.data instanceof ArrayBuffer) {
        const i16 = new Int16Array(ev.data);
        const targetRate = this.ctx?.sampleRate || 48000;
        const ratio = targetRate / Math.max(8000, this.inputSampleRate);
        const outCount = Math.max(1, Math.round(i16.length * ratio));

        if (this.available + outCount > targetRate * 0.25) {
          const drop = Math.max(0, this.available - 4096);
          this.readIdx = (this.readIdx + drop) % this.ring.length;
          this.available -= drop;
        }

        if (Math.abs(ratio - 1.0) < 0.01) {
          for (let i = 0; i < i16.length; i++) {
            this.ring[this.writeIdx] = i16[i] / 32768.0;
            this.writeIdx = (this.writeIdx + 1) % this.ring.length;
          }
          this.available = Math.min(this.ring.length, this.available + i16.length);
        } else {
          for (let i = 0; i < outCount; i++) {
            const srcPos = i / ratio;
            const idx0 = Math.min(i16.length - 1, Math.floor(srcPos));
            const idx1 = Math.min(i16.length - 1, idx0 + 1);
            const frac = srcPos - idx0;
            const s = ((1 - frac) * i16[idx0] + frac * i16[idx1]) / 32768.0;
            this.ring[this.writeIdx] = s;
            this.writeIdx = (this.writeIdx + 1) % this.ring.length;
          }
          this.available = Math.min(this.ring.length, this.available + outCount);
        }
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.onStateChange?.(false, Boolean(!this.ctx || this.ctx.state !== 'running'));
    };
  }

  public disconnect(): void {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.clearBuffer();
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.02);
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.02);
    }
  }

  public clearBuffer(): void {
    this.writeIdx = 0;
    this.readIdx = 0;
    this.available = 0;
  }
}
