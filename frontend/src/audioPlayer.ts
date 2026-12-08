import { wsUrl } from './api';
import { AudioMeta } from './types';

/**
 * Low-latency Web Audio player consuming 48 kHz (standard) or 24 kHz (Eco mode)
 * mono int16 PCM binary frames over /ws/audio.
 *
 * Uses scheduled AudioBufferSourceNode playback (no deprecated ScriptProcessorNode)
 * so it works reliably on iOS Safari (iPhone/iPad), Android Chrome, and Desktop browsers.
 */
export class PcmStreamPlayer {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private ws: WebSocket | null = null;
  private nextPlayTime = 0;
  private muted = false;
  private volume = 0.85;
  private inputSampleRate = 48000;
  private reconnectTimer: number | null = null;
  private shouldStayConnected = false;
  private localMode = false;
  private onMeta?: (meta: AudioMeta) => void;
  private onStateChange?: (connected: boolean, needsGesture: boolean) => void;

  constructor(
    onMeta?: (meta: AudioMeta) => void,
    onStateChange?: (connected: boolean, needsGesture: boolean) => void
  ) {
    this.onMeta = onMeta;
    this.onStateChange = onStateChange;
  }

  /**
   * Call synchronously inside a user tap/click handler to unlock iOS/Safari AudioContext.
   */
  public async ensureAudioReady(): Promise<boolean> {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      // Do NOT force sampleRate on iOS Safari (44.1kHz vs 48kHz hardware native rate)
      this.ctx = new AudioCtx();
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
      this.gainNode.connect(this.ctx.destination);
    }

    if (this.ctx.state !== 'running') {
      try {
        await this.ctx.resume();
      } catch {
        this.onStateChange?.(Boolean(this.ws && this.ws.readyState === WebSocket.OPEN), true);
        return false;
      }
    }

    // Play a 1-sample silent buffer to guarantee iOS WebKit audio hardware unlock
    try {
      const silent = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
      const src = this.ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.gainNode || this.ctx.destination);
      src.start(0);
    } catch {
      // ignore
    }

    const suspended = this.ctx.state !== 'running';
    this.onStateChange?.(Boolean(this.ws && this.ws.readyState === WebSocket.OPEN), suspended);
    return !suspended;
  }

  public setLocalMode(local: boolean): void {
    this.localMode = local;
    if (local) {
      this.shouldStayConnected = false;
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.ws) {
        this.ws.close();
        this.ws = null;
      }
      const suspended = !this.ctx || this.ctx.state !== 'running';
      this.onStateChange?.(true, suspended);
    }
  }

  public feedLocalPcm(buffer: ArrayBuffer, sampleRate: number, meta?: AudioMeta): void {
    if (sampleRate > 0) {
      this.inputSampleRate = sampleRate;
    }
    if (meta) {
      this.onMeta?.(meta);
    }
    this.schedulePcmChunk(buffer);
  }

  public connect(): void {
    if (this.localMode) {
      const suspended = !this.ctx || this.ctx.state !== 'running';
      this.onStateChange?.(true, suspended);
      return;
    }
    this.shouldStayConnected = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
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
        this.schedulePcmChunk(ev.data);
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.onStateChange?.(false, Boolean(!this.ctx || this.ctx.state !== 'running'));
      if (this.shouldStayConnected) {
        this.reconnectTimer = window.setTimeout(() => {
          this.reconnectTimer = null;
          if (this.shouldStayConnected) {
            this.connect();
          }
        }, 1500);
      }
    };
  }

  private schedulePcmChunk(buffer: ArrayBuffer): void {
    if (!this.ctx || !this.gainNode) return;
    if (this.ctx.state !== 'running') {
      this.onStateChange?.(true, true);
      return;
    }

    const i16 = new Int16Array(buffer);
    if (i16.length === 0) return;

    const srcRate = Math.max(8000, this.inputSampleRate || 48000);
    const audioBuf = this.ctx.createBuffer(1, i16.length, srcRate);
    const ch = audioBuf.getChannelData(0);
    for (let i = 0; i < i16.length; i++) {
      ch[i] = i16[i] / 32768.0;
    }

    const now = this.ctx.currentTime;
    // Keep latency tight (~75-450ms): reset schedule if fallen behind or drifted too far ahead
    if (this.nextPlayTime < now + 0.01 || this.nextPlayTime > now + 0.45) {
      this.nextPlayTime = now + 0.075;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(this.gainNode);
    src.start(this.nextPlayTime);
    this.nextPlayTime += audioBuf.duration;
  }

  public disconnect(): void {
    this.shouldStayConnected = false;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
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
    this.nextPlayTime = 0;
  }
}
