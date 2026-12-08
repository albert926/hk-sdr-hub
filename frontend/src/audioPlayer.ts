import { getApiBaseUrl, wsUrl } from './api';
import { AudioMeta } from './types';

function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function createSilentWavDataUri(): string {
  const sampleRate = 8000;
  const numSamples = 2000; // 0.25s mono 16-bit PCM silence
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `data:audio/wav;base64,${btoa(binary)}`;
}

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
  private silentAudioEl: HTMLAudioElement | null = null;
  private silentWavUri: string | null = null;
  private iosStreamEl: HTMLAudioElement | null = null;
  private iosMp3Enabled: boolean = isIosDevice();
  private iosMp3Active = false;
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

  private useIosMp3(): boolean {
    return this.iosMp3Enabled && !this.localMode;
  }

  private async startIosMp3Stream(): Promise<boolean> {
    if (!this.iosStreamEl) {
      const el = document.createElement('audio');
      el.style.display = 'none';
      el.setAttribute('playsinline', 'true');
      el.preload = 'none';
      el.onerror = () => {
        this.iosMp3Enabled = false;
        this.iosMp3Active = false;
        this.stopIosMp3Stream();
      };
      el.onplaying = () => {
        this.iosMp3Active = true;
        this.onStateChange?.(true, false);
      };
      el.onpause = () => {
        this.iosMp3Active = false;
        if (this.shouldStayConnected && !this.muted) {
          this.onStateChange?.(true, true);
        }
      };
      document.body.appendChild(el);
      this.iosStreamEl = el;
    }

    const el = this.iosStreamEl;
    el.volume = this.volume;
    el.muted = this.muted;

    const hadSrc = Boolean(el.getAttribute('src'));
    if (!hadSrc || el.paused) {
      el.src = `${getApiBaseUrl()}/api/audio/stream.mp3?_t=${Date.now()}`;
      if (!hadSrc) {
        el.load();
      }
    }

    try {
      await el.play();
      this.iosMp3Active = true;
      this.onStateChange?.(true, false);
      return true;
    } catch {
      this.iosMp3Active = false;
      this.onStateChange?.(true, true);
      return false;
    }
  }

  private stopIosMp3Stream(): void {
    this.iosMp3Active = false;
    if (this.iosStreamEl) {
      this.iosStreamEl.pause();
      this.iosStreamEl.removeAttribute('src');
      this.iosStreamEl.load();
    }
  }

  private activateIosPlaybackSession(): void {
    if ('audioSession' in navigator) {
      try {
        (navigator as unknown as { audioSession?: { type: string } }).audioSession!.type =
          'playback';
      } catch {
        // ignore unsupported audioSession
      }
    }

    if (!this.silentAudioEl) {
      if (!this.silentWavUri) {
        this.silentWavUri = createSilentWavDataUri();
      }
      const el = document.createElement('audio');
      el.setAttribute('playsinline', 'true');
      el.loop = true;
      el.preload = 'auto';
      el.muted = false;
      el.volume = 1.0;
      el.src = this.silentWavUri;
      this.silentAudioEl = el;
    }

    if (!this.muted && this.silentAudioEl.paused) {
      try {
        void this.silentAudioEl.play().catch(() => {});
      } catch {
        // ignore
      }
    }
  }

  /**
   * Call synchronously inside a user tap/click handler to unlock iOS/Safari AudioContext.
   */
  public async ensureAudioReady(): Promise<boolean> {
    if (this.useIosMp3()) {
      if ('audioSession' in navigator) {
        try {
          (navigator as unknown as { audioSession?: { type: string } }).audioSession!.type =
            'playback';
        } catch {
          // ignore
        }
      }
      if (this.shouldStayConnected) {
        return this.startIosMp3Stream();
      }
      return true;
    }

    this.activateIosPlaybackSession();

    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      // Do NOT force sampleRate on iOS Safari (44.1kHz vs 48kHz hardware native rate)
      this.ctx = new AudioCtx();
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
      this.gainNode.connect(this.ctx.destination);
      this.ctx.onstatechange = () => {
        const isConnected =
          this.localMode || Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
        this.onStateChange?.(isConnected, !this.ctx || this.ctx.state !== 'running');
      };
    }

    // Play a 1-sample silent buffer synchronously inside user gesture before any await
    try {
      const silent = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
      const src = this.ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.gainNode || this.ctx.destination);
      src.start(0);
    } catch {
      // ignore
    }

    const resumePromise = this.ctx.state !== 'running' ? this.ctx.resume() : null;
    if (resumePromise) {
      try {
        await resumePromise;
      } catch {
        const isConnected =
          this.localMode || Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
        this.onStateChange?.(isConnected, true);
        return false;
      }
    }

    const isConnected =
      this.localMode || Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
    const suspended = this.ctx.state !== 'running';
    this.onStateChange?.(isConnected, suspended);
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
    if (this.useIosMp3()) {
      void this.startIosMp3Stream();
    }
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
      const needsGesture = this.useIosMp3()
        ? !this.iosMp3Active
        : !this.ctx || this.ctx.state !== 'running';
      this.onStateChange?.(true, needsGesture);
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

      if (this.useIosMp3()) {
        return;
      }

      if (ev.data instanceof ArrayBuffer) {
        this.schedulePcmChunk(ev.data);
      } else if (ev.data instanceof Blob) {
        void ev.data.arrayBuffer().then((ab) => this.schedulePcmChunk(ab));
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      const needsGesture = this.useIosMp3()
        ? !this.iosMp3Active
        : Boolean(!this.ctx || this.ctx.state !== 'running');
      this.onStateChange?.(false, needsGesture);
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
    if (!this.ctx || !this.gainNode) {
      this.onStateChange?.(true, true);
      return;
    }
    if (this.ctx.state !== 'running') {
      this.onStateChange?.(true, true);
      return;
    }

    const sampleCount = Math.floor(buffer.byteLength / 2);
    if (sampleCount === 0) return;
    const i16 = new Int16Array(buffer, 0, sampleCount);

    const srcRate = Math.max(8000, this.inputSampleRate || 48000);
    const audioBuf = this.ctx.createBuffer(1, i16.length, srcRate);
    const ch = audioBuf.getChannelData(0);
    for (let i = 0; i < i16.length; i++) {
      ch[i] = i16[i] / 32768.0;
    }

    const now = this.ctx.currentTime;
    // Keep latency tight while tolerating mobile jitter: reset schedule if fallen behind or drifted too far ahead
    if (this.nextPlayTime < now + 0.015 || this.nextPlayTime > now + 0.6) {
      this.nextPlayTime = now + 0.12;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(this.gainNode);
    src.onended = () => {
      try {
        src.disconnect();
      } catch {
        // ignore
      }
    };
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
    this.silentAudioEl?.pause();
    this.stopIosMp3Stream();
    this.clearBuffer();
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.iosStreamEl) {
      this.iosStreamEl.volume = this.volume;
    }
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.02);
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.iosStreamEl) {
      this.iosStreamEl.muted = this.muted;
      if (!muted && this.useIosMp3() && this.shouldStayConnected && this.iosStreamEl.paused) {
        void this.startIosMp3Stream();
      }
    }
    if (muted) {
      this.silentAudioEl?.pause();
    } else if (this.ctx) {
      this.activateIosPlaybackSession();
    }
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.02);
    }
  }

  public clearBuffer(): void {
    this.nextPlayTime = 0;
  }
}
