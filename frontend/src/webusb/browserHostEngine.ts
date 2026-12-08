/**
 * In-Browser Hoster Relay Controller:
 * Connects a local RTL-SDR Blog V4L via WebUSB directly to the Relay Hub (/ws/host)
 * so the user can host from Chrome/Edge/Brave without running ./start.sh.
 * Closing or leaving the tab immediately closes /ws/host and releases the USB dongle.
 */

import { AdsbSnapshot, AisSnapshot, AppMode, GpsSnapshot } from '../types';
import {
  GPS_L1_HZ,
  GPS_SAMPLE_RATE,
  WebAdsbDecoder,
  WebAisDecoder,
  WebRadioDsp,
  acquireGpsL1Snapshot,
  measureFmHopPower,
} from './dsp';
import { RtlSdrV4LDevice, requestV4LDevice } from './rtlSdrV4L';
import { USBConnectionEvent, USBDevice } from './webusbTypes';

export interface BrowserHostUiState {
  status: 'idle' | 'connecting' | 'hosting' | 'error';
  deviceName: string | null;
  relayUrl: string | null;
  error: string | null;
}

const DEFAULT_GAIN_BY_MODE: Record<string, number> = {
  adsb: 38.6,
  ais: 36.4,
  gps: 38.0,
  fm: 22.9,
  airband: 32.8,
  marine: 36.4,
  hf: 32.8,
};

function detectBrowserHostLabel(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (ua.includes('Edg/')) return 'Edge-WebUSB-V4L';
  if (ua.includes('Brave')) return 'Brave-WebUSB-V4L';
  if (ua.includes('Chrome/')) return 'Chrome-WebUSB-V4L';
  return 'Browser-WebUSB-V4L';
}

function buildHostWsUrl(relayBaseUrl: string, hostName: string): string {
  const trimmed = relayBaseUrl.trim().replace(/\/+$/, '');
  const origin =
    trimmed ||
    (typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : 'http://localhost:8080');
  const normalized = /^https?:\/\//i.test(origin) ? origin : `https://${origin}`;
  const target = new URL(normalized);
  const proto = target.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = target.pathname.replace(/\/+$/, '');
  const qs = new URLSearchParams({ name: hostName }).toString();
  return `${proto}//${target.host}${basePath}/ws/host?${qs}`;
}

function defaultGainForRadio(freqHz: number): number {
  if (freqHz < 30_000_000) return DEFAULT_GAIN_BY_MODE.hf;
  if (freqHz >= 87_000_000 && freqHz <= 108_500_000) return DEFAULT_GAIN_BY_MODE.fm;
  if (freqHz > 108_500_000 && freqHz <= 144_000_000) return DEFAULT_GAIN_BY_MODE.airband;
  if (freqHz > 144_000_000 && freqHz <= 200_000_000) return DEFAULT_GAIN_BY_MODE.marine;
  if (freqHz >= 900_000_000) return DEFAULT_GAIN_BY_MODE.adsb;
  return DEFAULT_GAIN_BY_MODE.airband;
}

export class BrowserHostEngine {
  private onStateChange: (state: BrowserHostUiState) => void;
  private uiState: BrowserHostUiState = {
    status: 'idle',
    deviceName: null,
    relayUrl: null,
    error: null,
  };

  private rawUsbDevice: USBDevice | null = null;
  private sdr: RtlSdrV4LDevice | null = null;
  private ws: WebSocket | null = null;
  private pingTimer: number | null = null;
  private intentionalClose = false;
  private relayBaseUrl = '';
  private presetFmFreqsHz: number[] = [];

  private streamStopFlag = false;
  private streamPromise: Promise<void> | null = null;
  private cmdChain: Promise<void> = Promise.resolve();

  private radioDsp: WebRadioDsp | null = null;
  private adsbDecoder = new WebAdsbDecoder();
  private aisDecoder = new WebAisDecoder();
  private latestGps: GpsSnapshot = {
    running: false,
    scanning: false,
    timestamp: 0,
    center_hz: GPS_L1_HZ,
    detected_count: 0,
    bias_t_enabled: false,
    fix_status: 'Standby',
    note: 'Attach an active 1575.42 MHz GPS patch antenna (with Bias-T enabled) facing open sky, or use browser/device GPS on the map.',
    l1_spectrum: [],
    satellites: [],
  };

  // Local hardware state mirror
  private mode: AppMode = 'idle';
  private gainDb = 28.0;
  private sampleRateHz = 2_400_000;
  private biasT = false;
  private ecoMode = false;
  private activeFreqHz: number | null = 94_800_000;
  private radioMode = 'WFM';
  private bandwidthHz = 200_000;
  private squelchDb = -75.0;
  private activePresetId: string | null = 'rthk2-gough';
  private activePresetName: string | null = 'RTHK Radio 2 (Mt Gough)';
  private userLat = 22.3193;
  private userLon = 114.1694;
  private locationSource = 'default_hk';
  private dongleConnected = false;
  private dongleName = 'Checking...';
  private usbConflict: 'sdrpp_busy' | 'usb_busy' | 'device_missing' | 'decoder_error' | null = null;
  private lastError: string | null = null;
  private releasedForSdrpp = false;

  private usbDisconnectListener: ((ev: USBConnectionEvent) => void) | null = null;
  private pageUnloadListener: (() => void) | null = null;

  constructor(onStateChange: (state: BrowserHostUiState) => void) {
    this.onStateChange = onStateChange;
  }

  getState(): BrowserHostUiState {
    return this.uiState;
  }

  private updateUi(partial: Partial<BrowserHostUiState>): void {
    this.uiState = { ...this.uiState, ...partial };
    this.onStateChange(this.uiState);
  }

  private statusSnapshot(): Record<string, unknown> {
    return {
      mode: this.mode,
      gain_db: Math.round(this.gainDb * 10) / 10,
      sample_rate_hz: Math.min(this.sampleRateHz, 2_560_000),
      bias_t: this.biasT,
      direct_sampling: false,
      eco_mode: this.ecoMode,
      active_freq_hz: this.activeFreqHz,
      radio_mode: this.radioMode,
      bandwidth_hz: this.bandwidthHz,
      squelch_db: this.squelchDb,
      active_preset_id: this.activePresetId,
      active_preset_name: this.activePresetName,
      user_lat: Math.round(this.userLat * 100000) / 100000,
      user_lon: Math.round(this.userLon * 100000) / 100000,
      location_source: this.locationSource,
      dongle_connected: this.dongleConnected,
      dongle_name: this.dongleName,
      sdrpp_running: false,
      usb_holder: null,
      usb_conflict: this.usbConflict,
      last_error: this.lastError,
      released_for_sdrpp: this.releasedForSdrpp,
      driver_v4l_verified: true,
      platform: 'webusb',
    };
  }

  private sendJson(type: string, data: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type, data }));
      } catch {
        // ignore transient send errors
      }
    }
  }

  private sendAudioPcm(pcmBytes: Uint8Array): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && pcmBytes.length > 0) {
      try {
        const frame = new Uint8Array(pcmBytes.length + 1);
        frame[0] = 1;
        frame.set(pcmBytes, 1);
        this.ws.send(frame);
      } catch {
        // ignore
      }
    }
  }

  private broadcastStatus(): void {
    this.sendJson('status', this.statusSnapshot());
  }

  async connectAndStart(relayBaseUrl: string, presetsFreqsHz: number[] = []): Promise<void> {
    // IMPORTANT: Call requestV4LDevice() first inside the click gesture before any unrelated await
    let pickedDevice: USBDevice;
    try {
      pickedDevice = await requestV4LDevice();
    } catch (err) {
      const msg =
        err instanceof Error && err.name === 'NotFoundError'
          ? 'No USB device selected — pick your RTL-SDR Blog V4L in the browser prompt.'
          : err instanceof Error
            ? err.message
            : 'WebUSB device request failed.';
      this.updateUi({ status: 'error', error: msg });
      throw err;
    }

    await this.stopHosting();

    this.relayBaseUrl = relayBaseUrl;
    this.presetFmFreqsHz = presetsFreqsHz;
    this.rawUsbDevice = pickedDevice;
    this.intentionalClose = false;
    this.updateUi({
      status: 'connecting',
      deviceName: pickedDevice.productName || 'RTL-SDR Blog V4L',
      relayUrl: relayBaseUrl || window.location.origin,
      error: null,
    });

    const dev = new RtlSdrV4LDevice(pickedDevice);
    try {
      await dev.open();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const lower = rawMsg.toLowerCase();
      const friendly =
        lower.includes('claim') || lower.includes('busy') || lower.includes('access') || lower.includes('networkerror')
          ? 'USB interface is busy — close SDR++ or any local ./start.sh instance and retry.'
          : rawMsg;
      this.updateUi({ status: 'error', error: friendly });
      throw new Error(friendly);
    }

    this.sdr = dev;
    this.dongleConnected = true;
    this.dongleName = dev.dongleName;
    this.usbConflict = null;
    this.lastError = null;
    this.releasedForSdrpp = false;
    this.mode = 'idle';
    this.biasT = false;

    const hostName = detectBrowserHostLabel();
    const targetWsUrl = buildHostWsUrl(relayBaseUrl, hostName);

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(targetWsUrl);
        this.ws = ws;
        let settled = false;

        ws.onopen = () => {
          settled = true;
          this.sendJson('hello', { host_name: hostName });
          this.broadcastStatus();
          this.sendJson('adsb', this.adsbDecoder.snapshot());
          this.sendJson('ais', this.aisDecoder.snapshot());
          this.sendJson('gps', this.latestGps);

          this.pingTimer = window.setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
              try {
                this.ws.send('{"type":"ping"}');
              } catch {
                // ignore
              }
            }
          }, 10_000);

          this.updateUi({
            status: 'hosting',
            deviceName: dev.dongleName,
            relayUrl: relayBaseUrl || window.location.origin,
            error: null,
          });
          resolve();
        };

        ws.onmessage = (ev) => {
          if (typeof ev.data !== 'string') return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(ev.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (msg.type === 'cmd') {
            this.cmdChain = this.cmdChain.then(() => this.handleRelayCommand(msg));
          }
        };

        ws.onerror = () => {
          if (!settled) {
            settled = true;
            const errMsg = 'Failed to connect WebSocket to the Relay Hub.';
            this.updateUi({ status: 'error', error: errMsg });
            reject(new Error(errMsg));
          }
        };

        ws.onclose = () => {
          if (this.pingTimer !== null) {
            window.clearInterval(this.pingTimer);
            this.pingTimer = null;
          }
          if (!this.intentionalClose && settled) {
            void this.stopHosting('Relay Hub connection closed.');
          }
        };
      });
    } catch (err) {
      await dev.close();
      this.sdr = null;
      this.dongleConnected = false;
      throw err;
    }

    this.attachLifecycleListeners();
  }

  private attachLifecycleListeners(): void {
    this.detachLifecycleListeners();

    if (navigator.usb) {
      this.usbDisconnectListener = (ev: USBConnectionEvent) => {
        if (this.rawUsbDevice && ev.device === this.rawUsbDevice) {
          this.dongleConnected = false;
          this.usbConflict = 'device_missing';
          this.lastError = 'RTL-SDR Blog V4L unplugged from USB.';
          this.mode = 'idle';
          void this.stopStreamLoop();
          this.broadcastStatus();
          this.updateUi({
            status: 'error',
            error: 'RTL-SDR Blog V4L unplugged from USB.',
          });
        }
      };
      navigator.usb.addEventListener('disconnect', this.usbDisconnectListener);
    }

    this.pageUnloadListener = () => {
      // Synchronous teardown so closing the tab immediately disconnects /ws/host
      this.intentionalClose = true;
      this.streamStopFlag = true;
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.ws) {
        try {
          this.ws.close(1000, 'Browser host tab closed');
        } catch {
          // ignore
        }
        this.ws = null;
      }
      if (this.sdr) {
        void this.sdr.close();
      }
    };
    window.addEventListener('pagehide', this.pageUnloadListener);
    window.addEventListener('beforeunload', this.pageUnloadListener);
  }

  private detachLifecycleListeners(): void {
    if (navigator.usb && this.usbDisconnectListener) {
      navigator.usb.removeEventListener('disconnect', this.usbDisconnectListener);
      this.usbDisconnectListener = null;
    }
    if (this.pageUnloadListener) {
      window.removeEventListener('pagehide', this.pageUnloadListener);
      window.removeEventListener('beforeunload', this.pageUnloadListener);
      this.pageUnloadListener = null;
    }
  }

  async stopHosting(errorMsg: string | null = null): Promise<void> {
    this.intentionalClose = true;
    this.detachLifecycleListeners();
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    await this.stopStreamLoop();
    if (this.sdr) {
      await this.sdr.close();
      this.sdr = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Browser hosting stopped');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.mode = 'idle';
    this.dongleConnected = false;
    this.biasT = false;
    this.updateUi({
      status: errorMsg ? 'error' : 'idle',
      deviceName: null,
      error: errorMsg,
    });
  }

  private async ensureDeviceOpen(): Promise<RtlSdrV4LDevice> {
    if (this.sdr && this.sdr.opened) {
      return this.sdr;
    }
    if (!this.rawUsbDevice) {
      throw new Error('No RTL-SDR Blog V4L USB device connected in browser.');
    }
    const dev = new RtlSdrV4LDevice(this.rawUsbDevice);
    await dev.open();
    this.sdr = dev;
    this.dongleConnected = true;
    this.dongleName = dev.dongleName;
    this.releasedForSdrpp = false;
    return dev;
  }

  private async stopStreamLoop(): Promise<void> {
    this.streamStopFlag = true;
    if (this.streamPromise) {
      try {
        await this.streamPromise;
      } catch {
        // ignore
      }
      this.streamPromise = null;
    }
    this.adsbDecoder.setRunning(false);
    this.aisDecoder.setRunning(false);
  }

  private async prepareModeTransition(
    gainDb?: number | null,
    biasT?: boolean | null
  ): Promise<RtlSdrV4LDevice> {
    await this.stopStreamLoop();
    const dev = await this.ensureDeviceOpen();
    this.releasedForSdrpp = false;
    this.usbConflict = null;
    this.lastError = null;
    if (gainDb !== undefined && gainDb !== null) {
      this.gainDb = Math.max(0, Math.min(49.6, gainDb));
    }
    if (biasT !== undefined && biasT !== null) {
      this.biasT = Boolean(biasT);
    }
    await dev.setBiasT(this.biasT);
    return dev;
  }

  private async startAdsbStream(dev: RtlSdrV4LDevice): Promise<void> {
    const rate = await dev.setSampleRate(2_000_000);
    await dev.setCenterFreq(1_090_000_000);
    await dev.setGain(this.gainDb);
    await dev.resetBuffer();
    this.sampleRateHz = rate;
    this.mode = 'adsb';
    this.adsbDecoder.setRunning(true);

    this.runLoop(dev, 131_072, (raw) => {
      this.adsbDecoder.processBuffer(raw);
    }, 600, () => {
      const snap: AdsbSnapshot = this.adsbDecoder.snapshot();
      this.sendJson('adsb', snap);
    });
  }

  private async startAisStream(dev: RtlSdrV4LDevice): Promise<void> {
    const rate = await dev.setSampleRate(960_000);
    await dev.setCenterFreq(162_000_000);
    await dev.setGain(this.gainDb);
    await dev.resetBuffer();
    this.sampleRateHz = rate;
    this.mode = 'ais';
    this.aisDecoder.setRunning(true);

    this.runLoop(dev, 131_072, (raw) => {
      this.aisDecoder.processBuffer(raw);
    }, 800, () => {
      const snap: AisSnapshot = this.aisDecoder.snapshot();
      this.sendJson('ais', snap);
    });
  }

  private async startRadioStream(
    dev: RtlSdrV4LDevice,
    freqHz: number,
    demodMode: string,
    bandwidthHz: number
  ): Promise<void> {
    const dsp = new WebRadioDsp(freqHz, demodMode, bandwidthHz, this.squelchDb, this.ecoMode);
    this.radioDsp = dsp;
    const rate = await dev.setSampleRate(dsp.iqRate);
    await dev.setCenterFreq(freqHz);
    await dev.setGain(this.gainDb);
    await dev.resetBuffer();

    this.sampleRateHz = rate;
    this.mode = 'radio';
    this.activeFreqHz = freqHz;
    this.radioMode = demodMode.toUpperCase();
    this.bandwidthHz = bandwidthHz;

    const blockBytes = dsp.blockIqSamples * 2;
    let lastMetaMs = 0;

    this.runLoop(dev, blockBytes, (raw) => {
      const res = dsp.processUint8Iq(raw);
      if (res.pcmBytes.length > 0) {
        this.sendAudioPcm(res.pcmBytes);
      }
      if (res.waterfall) {
        this.sendJson('waterfall', res.waterfall);
      }
      const now = performance.now();
      if (now - lastMetaMs >= 80) {
        lastMetaMs = now;
        this.sendJson('audio_meta', {
          type: 'audio_meta',
          rms_db: res.rmsDb,
          spectrum: res.spectrum,
          sample_rate: dsp.audioRate,
        });
      }
    });
  }

  private runLoop(
    dev: RtlSdrV4LDevice,
    blockBytes: number,
    onBlock: (raw: Uint8Array) => void,
    periodicMs = 0,
    onPeriodic?: () => void
  ): void {
    this.streamStopFlag = false;
    let lastPeriodicMs = performance.now();
    let flushBlocks = 2;

    this.streamPromise = (async () => {
      while (!this.streamStopFlag) {
        try {
          const raw = await dev.readSamples(blockBytes);
          if (this.streamStopFlag) break;
          if (flushBlocks > 0) {
            flushBlocks--;
            continue;
          }
          onBlock(raw);
          if (periodicMs > 0 && onPeriodic) {
            const now = performance.now();
            if (now - lastPeriodicMs >= periodicMs) {
              lastPeriodicMs = now;
              onPeriodic();
            }
          }
        } catch (err) {
          if (this.streamStopFlag) break;
          const msg = err instanceof Error ? err.message : String(err);
          this.mode = 'idle';
          this.usbConflict = msg.toLowerCase().includes('disconnected') ? 'device_missing' : 'decoder_error';
          this.lastError = msg;
          this.broadcastStatus();
          break;
        }
      }
    })();
  }

  private async runGpsCapture(dev: RtlSdrV4LDevice, runningFlag: boolean): Promise<GpsSnapshot> {
    this.latestGps = { ...this.latestGps, scanning: true, running: runningFlag };
    this.sendJson('gps', this.latestGps);

    await dev.setSampleRate(GPS_SAMPLE_RATE);
    await dev.setCenterFreq(GPS_L1_HZ);
    await dev.setGain(this.gainDb);
    await dev.resetBuffer();
    // Flush stale FIFO, then capture 65536 bytes (~16 ms = 16 epochs)
    await dev.readSamples(32_768);
    const raw = await dev.readSamples(65_536);
    const snap = await acquireGpsL1Snapshot(raw, this.biasT, this.ecoMode, runningFlag);
    this.latestGps = snap;
    this.sendJson('gps', snap);
    return snap;
  }

  private startGpsStream(dev: RtlSdrV4LDevice): void {
    this.mode = 'gps';
    this.sampleRateHz = GPS_SAMPLE_RATE;
    this.streamStopFlag = false;

    this.streamPromise = (async () => {
      while (!this.streamStopFlag) {
        try {
          await this.runGpsCapture(dev, true);
        } catch (err) {
          if (this.streamStopFlag) break;
          this.mode = 'idle';
          this.usbConflict = 'decoder_error';
          this.lastError = err instanceof Error ? err.message : String(err);
          this.broadcastStatus();
          break;
        }
        const waitMs = this.ecoMode ? 6000 : 4000;
        const step = 200;
        for (let elapsed = 0; elapsed < waitMs && !this.streamStopFlag; elapsed += step) {
          await new Promise((r) => setTimeout(r, step));
        }
      }
      this.latestGps = { ...this.latestGps, running: false, scanning: false };
      this.sendJson('gps', this.latestGps);
    })();
  }

  private async ensureFmFreqs(): Promise<number[]> {
    if (this.presetFmFreqsHz.length > 0) return this.presetFmFreqsHz;
    try {
      const origin = this.relayBaseUrl.trim().replace(/\/+$/, '');
      const res = await fetch(`${origin}/api/presets`);
      if (res.ok) {
        const data = (await res.json()) as {
          fm_networks?: { transmitters?: { frequency_hz: number }[] }[];
        };
        const freqs: number[] = [];
        for (const net of data.fm_networks || []) {
          for (const tx of net.transmitters || []) {
            freqs.push(Number(tx.frequency_hz));
          }
        }
        this.presetFmFreqsHz = freqs;
      }
    } catch {
      // ignore
    }
    return this.presetFmFreqsHz;
  }

  private async handleRelayCommand(msg: Record<string, unknown>): Promise<void> {
    const cmdId = String(msg.id || '');
    const path = String(msg.path || '');
    const body = (msg.body && typeof msg.body === 'object' ? msg.body : {}) as Record<string, unknown>;

    const reply = (status: number, resBody: unknown) => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: 'cmd_res',
            id: cmdId,
            status,
            body: resBody,
          })
        );
      }
    };

    try {
      if (path === '/api/location') {
        const lat = Number(body.lat ?? 22.3193);
        const lon = Number(body.lon ?? 114.1694);
        this.userLat = lat;
        this.userLon = lon;
        this.locationSource = String(body.source || 'browser');
        this.adsbDecoder.setReferenceLocation(lat, lon);
        this.aisDecoder.setReferenceLocation(lat, lon);
        this.broadcastStatus();
        reply(200, { status: this.statusSnapshot() });
        return;
      }

      if (path === '/api/hardware/release') {
        await this.stopStreamLoop();
        this.mode = 'idle';
        this.biasT = false;
        this.releasedForSdrpp = true;
        this.usbConflict = null;
        this.lastError = null;
        if (this.sdr) {
          await this.sdr.close();
          this.sdr = null;
        }
        this.broadcastStatus();
        reply(200, this.statusSnapshot());
        return;
      }

      if (path === '/api/mode/adsb') {
        const reqGain = typeof body.gain_db === 'number' ? body.gain_db : undefined;
        const reqBias = typeof body.bias_t === 'boolean' ? body.bias_t : undefined;
        const gain =
          reqGain !== undefined
            ? reqGain
            : this.mode === 'adsb'
              ? this.gainDb
              : DEFAULT_GAIN_BY_MODE.adsb;
        const dev = await this.prepareModeTransition(gain, reqBias);
        await this.startAdsbStream(dev);
        this.broadcastStatus();
        reply(200, this.statusSnapshot());
        return;
      }

      if (path === '/api/mode/ais') {
        const reqGain = typeof body.gain_db === 'number' ? body.gain_db : undefined;
        const reqBias = typeof body.bias_t === 'boolean' ? body.bias_t : undefined;
        const gain =
          reqGain !== undefined
            ? reqGain
            : this.mode === 'ais'
              ? this.gainDb
              : DEFAULT_GAIN_BY_MODE.ais;
        const dev = await this.prepareModeTransition(gain, reqBias);
        await this.startAisStream(dev);
        this.broadcastStatus();
        reply(200, this.statusSnapshot());
        return;
      }

      if (path === '/api/mode/radio') {
        const freq = Number(body.frequency_hz ?? this.activeFreqHz ?? 94_800_000);
        const rMode = String(body.mode ?? this.radioMode ?? 'WFM').toUpperCase();
        const bw = Number(body.bandwidth_hz ?? this.bandwidthHz ?? 200_000);
        const reqGain = typeof body.gain_db === 'number' ? body.gain_db : undefined;
        const reqBias = typeof body.bias_t === 'boolean' ? body.bias_t : undefined;
        if (typeof body.squelch_db === 'number') {
          this.squelchDb = body.squelch_db;
        }
        const presetId =
          body.preset_id !== undefined ? (body.preset_id as string | null) : this.activePresetId;
        const presetName =
          body.preset_name !== undefined ? (body.preset_name as string | null) : this.activePresetName;

        const sameCenter =
          this.mode === 'radio' &&
          this.activeFreqHz === freq &&
          reqGain === undefined &&
          reqBias === undefined &&
          this.radioDsp !== null &&
          this.streamPromise !== null;

        if (sameCenter && this.radioDsp) {
          this.radioDsp.updateDemodParams(rMode, bw, this.squelchDb);
          this.radioMode = rMode;
          this.bandwidthHz = bw;
          this.activePresetId = presetId;
          this.activePresetName = presetName;
        } else {
          const gain =
            reqGain !== undefined
              ? reqGain
              : this.mode === 'radio'
                ? this.gainDb
                : defaultGainForRadio(freq);
          const dev = await this.prepareModeTransition(gain, reqBias);
          this.activePresetId = presetId;
          this.activePresetName = presetName;
          await this.startRadioStream(dev, freq, rMode, bw);
        }
        this.broadcastStatus();
        reply(200, this.statusSnapshot());
        return;
      }

      if (path === '/api/radio/scan-fm') {
        const prevMode = this.mode;
        const prevFreq = this.activeFreqHz;
        const prevRMode = this.radioMode;
        const prevBw = this.bandwidthHz;
        const prevGain = this.gainDb;

        const freqs = await this.ensureFmFreqs();
        const dev = await this.prepareModeTransition(prevMode !== 'radio' ? 20.0 : prevGain);
        await dev.setSampleRate(2_400_000);
        await dev.setGain(this.gainDb);

        const centers = [
          88_500_000, 90_600_000, 92_700_000, 94_800_000, 96_900_000,
          99_000_000, 101_100_000, 103_200_000, 105_300_000, 107_400_000,
        ];
        const measured: Record<number, number> = {};
        for (const c of centers) {
          await dev.setCenterFreq(c);
          await dev.resetBuffer();
          await dev.readSamples(32_768);
          const iq = await dev.readSamples(262_144);
          measureFmHopPower(iq, c, 2_400_000, freqs, measured);
        }

        if (prevMode === 'radio' && prevFreq !== null) {
          await this.startRadioStream(dev, prevFreq, prevRMode, prevBw);
        } else {
          this.mode = 'idle';
        }
        this.broadcastStatus();
        reply(200, { scanned_count: Object.keys(measured).length, measured_db: measured });
        return;
      }

      if (path === '/api/mode/gps') {
        const reqGain = typeof body.gain_db === 'number' ? body.gain_db : undefined;
        const reqBias = typeof body.bias_t === 'boolean' ? body.bias_t : undefined;
        const gain =
          reqGain !== undefined
            ? reqGain
            : this.mode === 'gps'
              ? this.gainDb
              : DEFAULT_GAIN_BY_MODE.gps;
        const dev = await this.prepareModeTransition(gain, reqBias);
        await this.runGpsCapture(dev, true);
        this.startGpsStream(dev);
        this.broadcastStatus();
        reply(200, { status: this.statusSnapshot(), gps: this.latestGps });
        return;
      }

      if (path === '/api/gps/locate') {
        const prevMode = this.mode;
        const prevGain = this.gainDb;
        const prevFreq = this.activeFreqHz;
        const prevRMode = this.radioMode;
        const prevBw = this.bandwidthHz;

        const dev = await this.prepareModeTransition(38.0);
        const gpsSnap = await this.runGpsCapture(dev, false);

        let resumedMode = 'idle';
        if (prevMode === 'adsb' || prevMode === 'ais' || prevMode === 'radio') {
          this.gainDb = prevGain;
          if (prevMode === 'adsb') await this.startAdsbStream(dev);
          else if (prevMode === 'ais') await this.startAisStream(dev);
          else if (prevMode === 'radio' && prevFreq !== null) {
            await this.startRadioStream(dev, prevFreq, prevRMode, prevBw);
          }
          resumedMode = prevMode;
        } else {
          this.mode = 'idle';
        }
        this.broadcastStatus();
        reply(200, { gps: gpsSnap, resumed_mode: resumedMode, status: this.statusSnapshot() });
        return;
      }

      if (path === '/api/hardware/settings') {
        if (body.bias_t === true && !body.confirm_bias_t) {
          reply(400, {
            detail: 'Enabling Bias-T requires explicit confirmation (powered LNA/active antenna only).',
          });
          return;
        }

        let needRestart = false;
        if (typeof body.gain_db === 'number' && Math.abs(body.gain_db - this.gainDb) > 0.05) {
          this.gainDb = Math.max(0, Math.min(49.6, body.gain_db));
          needRestart = true;
        }
        if (typeof body.bias_t === 'boolean' && body.bias_t !== this.biasT) {
          this.biasT = body.bias_t;
          if (this.sdr && this.sdr.opened) {
            await this.sdr.setBiasT(this.biasT);
          }
          needRestart = true;
        }
        if (typeof body.eco_mode === 'boolean' && body.eco_mode !== this.ecoMode) {
          this.ecoMode = body.eco_mode;
          needRestart = true;
        }
        if (typeof body.squelch_db === 'number') {
          this.squelchDb = Math.max(-100, Math.min(0, body.squelch_db));
          if (this.mode === 'radio' && !needRestart && this.radioDsp) {
            this.radioDsp.updateDemodParams(this.radioMode, this.bandwidthHz, this.squelchDb);
          }
        }

        const curMode = this.mode;
        if (
          needRestart &&
          (curMode === 'adsb' || curMode === 'ais' || curMode === 'radio' || curMode === 'gps')
        ) {
          const dev = await this.prepareModeTransition(this.gainDb, this.biasT);
          if (curMode === 'adsb') await this.startAdsbStream(dev);
          else if (curMode === 'ais') await this.startAisStream(dev);
          else if (curMode === 'radio' && this.activeFreqHz !== null) {
            await this.startRadioStream(dev, this.activeFreqHz, this.radioMode, this.bandwidthHz);
          } else if (curMode === 'gps') {
            this.startGpsStream(dev);
          }
        }
        this.broadcastStatus();
        reply(200, this.statusSnapshot());
        return;
      }

      reply(404, { detail: `Unsupported command path: ${path}` });
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      this.mode = 'idle';
      this.usbConflict = 'decoder_error';
      this.lastError = errText;
      this.broadcastStatus();
      reply(409, { detail: errText });
    }
  }
}
