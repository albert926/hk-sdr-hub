/**
 * In-Browser Hoster Relay Controller:
 * - Connects a local RTL-SDR Blog V4L via WebUSB directly to the Relay Hub (/ws/host)
 * - Runs all DSP off the UI thread in a dedicated Web Worker with zero-copy ArrayBuffer transfers
 * - Pipelines 3 concurrent WebUSB transferIn reads so the dongle FIFO never overflows
 * - Uses a 0 ms in-memory fast-path when hosting in Host + Client mode, and only uploads
 *   audio/waterfall/ADS-B/AIS frames to server0 when remote Clients are subscribed.
 */

import {
  AdsbSnapshot,
  AisSnapshot,
  AntennaCoachProfile,
  AppMode,
  AudioMeta,
  FlipperChatSnapshot,
  FlipperEncryptionMode,
  GpsSnapshot,
  HardwareStatus,
  WaterfallFrame,
} from '../types';
import { CHAT_IQ_RATE, CHAT_OFFSET_HZ, GPS_L1_HZ, GPS_SAMPLE_RATE } from './dsp';
import { RtlSdrV4LDevice, requestV4LDevice } from './rtlSdrV4L';
import { USBConnectionEvent, USBDevice } from './webusbTypes';

export interface BrowserHostUiState {
  status: 'idle' | 'connecting' | 'hosting' | 'error';
  deviceName: string | null;
  relayUrl: string | null;
  error: string | null;
}

export interface LocalHostCallbacks {
  onStatus?: (snap: HardwareStatus) => void;
  onAdsb?: (snap: AdsbSnapshot) => void;
  onAis?: (snap: AisSnapshot) => void;
  onWaterfall?: (frame: WaterfallFrame) => void;
  onGps?: (snap: GpsSnapshot) => void;
  onChat?: (snap: FlipperChatSnapshot) => void;
  onAudio?: (pcmBuffer: ArrayBuffer, sampleRate: number, meta?: AudioMeta) => void;
}

interface SubscriberCounts {
  clients: number;
  adsb: number;
  ais: number;
  waterfall: number;
  gps: number;
  chat: number;
  audio: number;
}

const DEFAULT_GAIN_BY_MODE: Record<string, number> = {
  adsb: 38.6,
  ais: 36.4,
  gps: 38.0,
  subghz: 44.5,
  fm: 22.9,
  airband: 32.8,
  marine: 36.4,
  hf: 32.8,
};

const FALLBACK_COACH: AntennaCoachProfile = {
  id: 'fm',
  label: 'FM Broadcast (88-108 MHz)',
  freq_range_mhz: '88-108 MHz',
  leg_cm_min: 75,
  leg_cm_max: 80,
  leg_cm_target: 78,
  leg_in: '~30 in',
  orientation: 'Horizontal',
  gain_min_db: 15,
  gain_max_db: 20,
  gain_default_db: 18,
  leg_ratio: 0.78,
  note: '50 us de-emphasis applied for Hong Kong FM broadcast.',
  direct_sampling: false,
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

function resolveBandId(appMode: AppMode, freqHz: number | null): string {
  if (appMode === 'adsb') return 'adsb';
  if (appMode === 'ais') return 'marine';
  if (appMode === 'gps') return 'gps';
  if (appMode === 'chat') return 'subghz';
  if (freqHz !== null) {
    if (freqHz < 30_000_000) return 'hf';
    if (freqHz >= 87_000_000 && freqHz <= 108_500_000) return 'fm';
    if (freqHz > 108_500_000 && freqHz <= 144_000_000) return 'airband';
    if (freqHz > 144_000_000 && freqHz <= 200_000_000) return 'marine';
    if (freqHz >= 1_570_000_000 && freqHz <= 1_580_000_000) return 'gps';
    if (freqHz >= 900_000_000) return 'adsb';
  }
  return 'airband';
}

export class BrowserHostEngine {
  private onStateChange: (state: BrowserHostUiState) => void;
  private uiState: BrowserHostUiState = {
    status: 'idle',
    deviceName: null,
    relayUrl: null,
    error: null,
  };

  private localCallbacks: LocalHostCallbacks = {};
  private localClientActive = false;
  private antennaProfiles: Record<string, AntennaCoachProfile> = {};
  private subscribers: SubscriberCounts = {
    clients: 0,
    adsb: 0,
    ais: 0,
    waterfall: 0,
    gps: 0,
    chat: 0,
    audio: 0,
  };

  private rawUsbDevice: USBDevice | null = null;
  private sdr: RtlSdrV4LDevice | null = null;
  private ws: WebSocket | null = null;
  private hostName = 'Browser-WebUSB-V4L';
  private pingTimer: number | null = null;
  private intentionalClose = false;
  private relayBaseUrl = '';
  private presetFmFreqsHz: number[] = [];

  private worker: Worker | null = null;
  private streamGen = 0;
  private pendingWorkerBlocks = 0;
  private workerTaskSeq = 0;
  private pendingGps = new Map<
    number,
    { resolve: (snap: GpsSnapshot) => void; reject: (err: Error) => void }
  >();
  private pendingChatConfig = new Map<
    number,
    { resolve: (snap: FlipperChatSnapshot) => void; reject: (err: Error) => void }
  >();
  private pendingFmHop = new Map<number, (measured: Record<number, number>) => void>();

  private streamStopFlag = false;
  private streamPromise: Promise<void> | null = null;
  private cmdChain: Promise<void> = Promise.resolve();
  private lastAudioMetaMs = 0;
  private lastRemoteAudioMetaMs = 0;

  private latestAdsb: AdsbSnapshot = {
    running: false,
    now: 0,
    messages: 0,
    msg_rate: 0,
    aircraft_count: 0,
    with_pos_count: 0,
    aircraft: [],
  };
  private latestAis: AisSnapshot = {
    running: false,
    now: 0,
    messages: 0,
    vessel_count: 0,
    with_pos_count: 0,
    channels: ['161.975 MHz (87B/A)', '162.025 MHz (88B/B)'],
    vessels: [],
  };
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
  private latestChat: FlipperChatSnapshot = {
    running: false,
    receive_only: true,
    frequency_hz: 433_920_000,
    long_range: true,
    encryption_mode: 'none',
    key_configured: false,
    key_fingerprint: null,
    stats: {
      packets_rx: 0,
      crc_ok: 0,
      fec_recovered: 0,
      decrypted_count: 0,
      locked_count: 0,
      plaintext_count: 0,
      replay_count: 0,
      last_rssi_db: null,
      last_snr_db: null,
      last_cfo_hz: null,
      noise_floor_db: -75.0,
      peak_db: -75.0,
    },
    messages: [],
    packets: [],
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
  private chatFreqHz = 433_920_000;
  private chatLongRange = true;
  private userLat = 22.3193;
  private userLon = 114.1694;
  private locationSource = 'default_hk';
  private dongleConnected = false;
  private dongleName = 'Checking...';
  private usbConflict: HardwareStatus['usb_conflict'] = null;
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

  setLocalCallbacks(cbs: LocalHostCallbacks): void {
    this.localCallbacks = cbs;
  }

  setLocalClientActive(active: boolean): void {
    this.localClientActive = active;
    if (this.uiState.status === 'hosting') {
      this.localCallbacks.onStatus?.(this.statusSnapshot());
      if (active) {
        if (this.mode === 'adsb') this.localCallbacks.onAdsb?.(this.latestAdsb);
        else if (this.mode === 'ais') this.localCallbacks.onAis?.(this.latestAis);
        else if (this.mode === 'gps') this.localCallbacks.onGps?.(this.latestGps);
        else if (this.mode === 'chat') this.localCallbacks.onChat?.(this.latestChat);
      }
    }
  }

  setAntennaProfiles(profiles: Record<string, AntennaCoachProfile>): void {
    this.antennaProfiles = profiles;
  }

  private updateUi(partial: Partial<BrowserHostUiState>): void {
    this.uiState = { ...this.uiState, ...partial };
    this.onStateChange(this.uiState);
  }

  private buildAntennaCoach(): AntennaCoachProfile {
    let coachFreq = this.activeFreqHz;
    if (this.mode === 'adsb') coachFreq = 1_090_000_000;
    else if (this.mode === 'ais') coachFreq = 162_000_000;
    else if (this.mode === 'gps') coachFreq = GPS_L1_HZ;
    else if (this.mode === 'chat') coachFreq = this.chatFreqHz;
    const band = resolveBandId(this.mode, coachFreq);
    const base = this.antennaProfiles[band] || this.antennaProfiles.airband || FALLBACK_COACH;
    const out: AntennaCoachProfile = {
      ...base,
      active_mode: this.mode,
      tuned_freq_hz: coachFreq,
      upconverter_active: Boolean(coachFreq !== null && coachFreq < 28_800_000),
      direct_sampling: false,
    };
    if (band === 'subghz' && coachFreq !== null && coachFreq > 0) {
      const freqMhz = coachFreq / 1_000_000;
      const legCm = Math.round(Math.max(4.5, Math.min(100, 7125 / freqMhz)) * 10) / 10;
      const legIn = Math.round((legCm / 2.54) * 10) / 10;
      out.freq_range_mhz = `${freqMhz.toFixed(2)} MHz`;
      out.label = `Sub-GHz Flipper Chat (${freqMhz.toFixed(2)} MHz)`;
      out.leg_cm_target = legCm;
      out.leg_cm_min = Math.round(Math.max(4.0, legCm * 0.96) * 10) / 10;
      out.leg_cm_max = Math.round(Math.min(105.0, legCm * 1.04) * 10) / 10;
      out.leg_in = `~${legIn} in`;
      out.leg_ratio = Math.round(Math.max(0.05, Math.min(1.0, legCm / 100)) * 100) / 100;
    }
    return out;
  }

  public statusSnapshot(): HardwareStatus {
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
      chat_freq_hz: this.chatFreqHz,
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
      relay_mode: true,
      host_online: this.uiState.status === 'hosting',
      host_name: this.hostName,
      connected_clients: this.subscribers.clients + (this.localClientActive ? 1 : 0),
      antenna_coach: this.buildAntennaCoach(),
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

  private sendAudioPcm(pcmBuffer: ArrayBuffer): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && pcmBuffer.byteLength > 0) {
      try {
        const frame = new Uint8Array(pcmBuffer.byteLength + 1);
        frame[0] = 1;
        frame.set(new Uint8Array(pcmBuffer), 1);
        this.ws.send(frame);
      } catch {
        // ignore
      }
    }
  }

  private broadcastStatus(): void {
    const snap = this.statusSnapshot();
    this.localCallbacks.onStatus?.(snap);
    this.sendJson('status', snap);
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL('./dspWorker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<Record<string, unknown>>) => {
      const msg = ev.data;
      switch (msg.type) {
        case 'iq_done': {
          if (this.pendingWorkerBlocks > 0) this.pendingWorkerBlocks--;
          return;
        }
        case 'radio_out': {
          if (this.pendingWorkerBlocks > 0) this.pendingWorkerBlocks--;
          if (msg.gen !== this.streamGen || this.mode !== 'radio') return;
          const pcmBuffer = msg.pcmBuffer as ArrayBuffer;
          const sampleRate = Number(msg.sampleRate || 48000);
          const wf = msg.waterfall as WaterfallFrame | null;
          const now = performance.now();

          let meta: AudioMeta | undefined;
          if (now - this.lastAudioMetaMs >= 80) {
            this.lastAudioMetaMs = now;
            meta = {
              type: 'audio_meta',
              rms_db: Number(msg.rmsDb ?? -90),
              spectrum: (msg.spectrum as number[]) || [],
              sample_rate: sampleRate,
            };
          }

          // Upload to remote subscribers FIRST (copies into WS frame) before handing off locally
          if (this.subscribers.audio > 0) {
            if (pcmBuffer.byteLength > 0) {
              this.sendAudioPcm(pcmBuffer);
            }
            if (now - this.lastRemoteAudioMetaMs >= 80) {
              this.lastRemoteAudioMetaMs = now;
              this.sendJson(
                'audio_meta',
                meta || {
                  type: 'audio_meta',
                  rms_db: Number(msg.rmsDb ?? -90),
                  spectrum: (msg.spectrum as number[]) || [],
                  sample_rate: sampleRate,
                }
              );
            }
          }
          if (wf && this.subscribers.waterfall > 0) {
            this.sendJson('waterfall', wf);
          }

          // Local fast-path: 0 ms direct playback & waterfall render
          if (this.localClientActive) {
            if (pcmBuffer.byteLength > 0) {
              this.localCallbacks.onAudio?.(pcmBuffer, sampleRate, meta);
            } else if (meta) {
              this.localCallbacks.onAudio?.(new ArrayBuffer(0), sampleRate, meta);
            }
            if (wf) {
              this.localCallbacks.onWaterfall?.(wf);
            }
          }
          return;
        }
        case 'adsb': {
          if (typeof msg.gen === 'number') {
            if (this.pendingWorkerBlocks > 0) this.pendingWorkerBlocks--;
            if (msg.gen !== this.streamGen || this.mode !== 'adsb') return;
          }
          const snap = msg.snapshot as AdsbSnapshot;
          this.latestAdsb = snap;
          if (this.localClientActive) {
            this.localCallbacks.onAdsb?.(snap);
          }
          if (this.subscribers.adsb > 0 || this.subscribers.clients > 0) {
            this.sendJson('adsb', snap);
          }
          return;
        }
        case 'ais': {
          if (typeof msg.gen === 'number') {
            if (this.pendingWorkerBlocks > 0) this.pendingWorkerBlocks--;
            if (msg.gen !== this.streamGen || this.mode !== 'ais') return;
          }
          const snap = msg.snapshot as AisSnapshot;
          this.latestAis = snap;
          if (this.localClientActive) {
            this.localCallbacks.onAis?.(snap);
          }
          if (this.subscribers.ais > 0 || this.subscribers.clients > 0) {
            this.sendJson('ais', snap);
          }
          return;
        }
        case 'gps_res': {
          const id = Number(msg.id);
          const pending = this.pendingGps.get(id);
          if (pending) {
            this.pendingGps.delete(id);
            if (msg.error) {
              pending.reject(new Error(String(msg.error)));
            } else {
              pending.resolve(msg.snapshot as GpsSnapshot);
            }
          }
          return;
        }
        case 'fm_hop_res': {
          const id = Number(msg.id);
          const resolve = this.pendingFmHop.get(id);
          if (resolve) {
            this.pendingFmHop.delete(id);
            resolve((msg.measured as Record<number, number>) || {});
          }
          return;
        }
        case 'chat_out': {
          if (typeof msg.gen === 'number') {
            if (this.pendingWorkerBlocks > 0) this.pendingWorkerBlocks--;
            if (msg.gen !== this.streamGen || this.mode !== 'chat') return;
          }
          const snap = msg.snapshot as FlipperChatSnapshot | null;
          const wf = msg.waterfall as WaterfallFrame | null;
          if (snap) {
            this.latestChat = snap;
            if (this.localClientActive) {
              this.localCallbacks.onChat?.(snap);
            }
            if (this.subscribers.chat > 0 || this.subscribers.clients > 0) {
              this.sendJson('chat', snap);
            }
          }
          if (wf) {
            if (this.subscribers.waterfall > 0) {
              this.sendJson('waterfall', wf);
            }
            if (this.localClientActive) {
              this.localCallbacks.onWaterfall?.(wf);
            }
          }
          return;
        }
        case 'chat_config_res': {
          const id = Number(msg.id);
          const pending = this.pendingChatConfig.get(id);
          if (pending) {
            this.pendingChatConfig.delete(id);
            if (msg.error) {
              pending.reject(new Error(String(msg.error)));
            } else {
              const snap = msg.snapshot as FlipperChatSnapshot;
              this.latestChat = snap;
              if (this.localClientActive) this.localCallbacks.onChat?.(snap);
              if (this.subscribers.chat > 0 || this.subscribers.clients > 0) {
                this.sendJson('chat', snap);
              }
              pending.resolve(snap);
            }
          }
          return;
        }
      }
    };
    this.worker = w;
    return w;
  }

  private terminateWorker(): void {
    for (const p of this.pendingGps.values()) {
      p.reject(new Error('DSP worker stopped'));
    }
    this.pendingGps.clear();
    for (const p of this.pendingChatConfig.values()) {
      p.reject(new Error('DSP worker stopped'));
    }
    this.pendingChatConfig.clear();
    this.pendingFmHop.clear();
    this.pendingWorkerBlocks = 0;
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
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
        lower.includes('claim') ||
        lower.includes('busy') ||
        lower.includes('access') ||
        lower.includes('networkerror')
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
    this.hostName = detectBrowserHostLabel();
    this.ensureWorker();

    const targetWsUrl = buildHostWsUrl(relayBaseUrl, this.hostName);

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(targetWsUrl);
        this.ws = ws;
        let settled = false;

        ws.onopen = () => {
          settled = true;
          this.updateUi({
            status: 'hosting',
            deviceName: dev.dongleName,
            relayUrl: relayBaseUrl || window.location.origin,
            error: null,
          });
          this.sendJson('hello', { host_name: this.hostName });
          this.broadcastStatus();
          this.sendJson('adsb', this.latestAdsb);
          this.sendJson('ais', this.latestAis);
          this.sendJson('gps', this.latestGps);
          this.sendJson('chat', this.latestChat);

          this.pingTimer = window.setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
              try {
                this.ws.send('{"type":"ping"}');
              } catch {
                // ignore
              }
            }
          }, 10_000);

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
          if (msg.type === 'subscribers' && msg.data && typeof msg.data === 'object') {
            const d = msg.data as Record<string, unknown>;
            this.subscribers = {
              clients: Number(d.clients ?? 0),
              adsb: Number(d.adsb ?? 0),
              ais: Number(d.ais ?? 0),
              waterfall: Number(d.waterfall ?? 0),
              gps: Number(d.gps ?? 0),
              chat: Number(d.chat ?? 0),
              audio: Number(d.audio ?? 0),
            };
            this.localCallbacks.onStatus?.(this.statusSnapshot());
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
      this.terminateWorker();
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
      this.terminateWorker();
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
    this.terminateWorker();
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
    this.streamGen++;
    this.streamStopFlag = true;
    if (this.streamPromise) {
      try {
        await this.streamPromise;
      } catch {
        // ignore
      }
      this.streamPromise = null;
    }
    this.pendingWorkerBlocks = 0;
    this.worker?.postMessage({ type: 'set_mode', gen: this.streamGen, mode: 'idle' });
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
    const gen = ++this.streamGen;
    const w = this.ensureWorker();
    w.postMessage({ type: 'set_mode', gen, mode: 'adsb' });
    this.latestAdsb = { ...this.latestAdsb, running: true };
    if (this.localClientActive) this.localCallbacks.onAdsb?.(this.latestAdsb);
    this.runPipelinedLoop(dev, 131_072, 'adsb', gen);
  }

  private async startAisStream(dev: RtlSdrV4LDevice): Promise<void> {
    const rate = await dev.setSampleRate(960_000);
    await dev.setCenterFreq(162_000_000);
    await dev.setGain(this.gainDb);
    await dev.resetBuffer();
    this.sampleRateHz = rate;
    this.mode = 'ais';
    const gen = ++this.streamGen;
    const w = this.ensureWorker();
    w.postMessage({ type: 'set_mode', gen, mode: 'ais' });
    this.latestAis = { ...this.latestAis, running: true };
    if (this.localClientActive) this.localCallbacks.onAis?.(this.latestAis);
    this.runPipelinedLoop(dev, 131_072, 'ais', gen);
  }

  private async startRadioStream(
    dev: RtlSdrV4LDevice,
    freqHz: number,
    demodMode: string,
    bandwidthHz: number
  ): Promise<void> {
    const iqRate = this.ecoMode ? 256_000 : 1_024_000;
    const blockIqSamples = this.ecoMode ? 16_384 : 65_536;
    const rate = await dev.setSampleRate(iqRate);
    await dev.setCenterFreq(freqHz);
    await dev.setGain(this.gainDb);
    await dev.resetBuffer();

    this.sampleRateHz = rate;
    this.mode = 'radio';
    this.activeFreqHz = freqHz;
    this.radioMode = demodMode.toUpperCase();
    this.bandwidthHz = bandwidthHz;

    const gen = ++this.streamGen;
    const w = this.ensureWorker();
    w.postMessage({
      type: 'init_radio',
      gen,
      centerHz: freqHz,
      demodMode: this.radioMode,
      bandwidthHz,
      squelchDb: this.squelchDb,
      ecoMode: this.ecoMode,
    });

    this.runPipelinedLoop(dev, blockIqSamples * 2, 'radio', gen);
  }

  private async startChatStream(
    dev: RtlSdrV4LDevice,
    freqHz: number,
    longRange: boolean,
    encryptionMode?: FlipperEncryptionMode,
    secret?: string
  ): Promise<void> {
    const tunedHz = Math.max(500_000, Math.min(1_766_000_000, Math.round(freqHz) + CHAT_OFFSET_HZ));
    const rate = await dev.setSampleRate(CHAT_IQ_RATE);
    await dev.setCenterFreq(tunedHz);
    await dev.setGain(this.gainDb);
    await dev.resetBuffer();

    this.sampleRateHz = rate;
    this.mode = 'chat';
    this.chatFreqHz = Math.round(freqHz);
    this.chatLongRange = longRange;

    const gen = ++this.streamGen;
    const w = this.ensureWorker();
    w.postMessage({
      type: 'init_chat',
      gen,
      centerHz: this.chatFreqHz,
      longRange,
      encryptionMode,
      secret,
    });
    this.latestChat = {
      ...this.latestChat,
      running: true,
      frequency_hz: this.chatFreqHz,
      long_range: longRange,
    };
    if (this.localClientActive) this.localCallbacks.onChat?.(this.latestChat);
    this.sendJson('chat', this.latestChat);

    this.runPipelinedLoop(dev, 32_768, 'chat', gen);
  }

  private runPipelinedLoop(
    dev: RtlSdrV4LDevice,
    blockBytes: number,
    streamMode: 'radio' | 'adsb' | 'ais' | 'chat',
    gen: number
  ): void {
    this.streamStopFlag = false;
    this.pendingWorkerBlocks = 0;
    const w = this.ensureWorker();
    const IN_FLIGHT = 3;
    let flushBlocks = 2;

    this.streamPromise = (async () => {
      const queue: Promise<Uint8Array>[] = [];
      for (let k = 0; k < IN_FLIGHT; k++) {
        queue.push(dev.readSamples(blockBytes));
      }

      while (!this.streamStopFlag && gen === this.streamGen) {
        const nextPromise = queue.shift()!;
        let raw: Uint8Array;
        try {
          raw = await nextPromise;
        } catch (err) {
          if (this.streamStopFlag || gen !== this.streamGen) break;
          const msg = err instanceof Error ? err.message : String(err);
          this.mode = 'idle';
          this.usbConflict = msg.toLowerCase().includes('disconnected')
            ? 'device_missing'
            : 'decoder_error';
          this.lastError = msg;
          this.broadcastStatus();
          break;
        }

        if (this.streamStopFlag || gen !== this.streamGen) break;

        // Immediately queue replacement USB read before handing off to DSP worker
        queue.push(dev.readSamples(blockBytes));

        if (flushBlocks > 0) {
          flushBlocks--;
          continue;
        }

        if (this.pendingWorkerBlocks >= 3) {
          continue;
        }
        this.pendingWorkerBlocks++;
        const ab = raw.buffer as ArrayBuffer;
        w.postMessage({ type: 'iq', gen, mode: streamMode, buffer: ab }, [ab]);
      }

      // Drain remaining in-flight USB reads cleanly so next mode starts fresh
      await Promise.allSettled(queue);
    })();
  }

  private async runGpsCapture(dev: RtlSdrV4LDevice, runningFlag: boolean): Promise<GpsSnapshot> {
    this.latestGps = { ...this.latestGps, scanning: true, running: runningFlag };
    if (this.localClientActive) this.localCallbacks.onGps?.(this.latestGps);
    this.sendJson('gps', this.latestGps);

    await dev.setSampleRate(GPS_SAMPLE_RATE);
    await dev.setCenterFreq(GPS_L1_HZ);
    await dev.setGain(this.gainDb);
    await dev.resetBuffer();
    await dev.readSamples(32_768);
    const raw = await dev.readSamples(65_536);

    const w = this.ensureWorker();
    const id = ++this.workerTaskSeq;
    const snap = await new Promise<GpsSnapshot>((resolve, reject) => {
      this.pendingGps.set(id, { resolve, reject });
      const ab = raw.buffer as ArrayBuffer;
      w.postMessage(
        {
          type: 'gps_capture',
          id,
          buffer: ab,
          biasT: this.biasT,
          ecoMode: this.ecoMode,
          running: runningFlag,
        },
        [ab]
      );
    });

    this.latestGps = snap;
    if (this.localClientActive) this.localCallbacks.onGps?.(snap);
    this.sendJson('gps', snap);
    return snap;
  }

  private startGpsStream(dev: RtlSdrV4LDevice): void {
    this.mode = 'gps';
    this.sampleRateHz = GPS_SAMPLE_RATE;
    this.streamStopFlag = false;
    const gen = ++this.streamGen;

    this.streamPromise = (async () => {
      while (!this.streamStopFlag && gen === this.streamGen) {
        try {
          await this.runGpsCapture(dev, true);
        } catch (err) {
          if (this.streamStopFlag || gen !== this.streamGen) break;
          this.mode = 'idle';
          this.usbConflict = 'decoder_error';
          this.lastError = err instanceof Error ? err.message : String(err);
          this.broadcastStatus();
          break;
        }
        const waitMs = this.ecoMode ? 6000 : 4000;
        const step = 200;
        for (let elapsed = 0; elapsed < waitMs && !this.streamStopFlag && gen === this.streamGen; elapsed += step) {
          await new Promise((r) => setTimeout(r, step));
        }
      }
      this.latestGps = { ...this.latestGps, running: false, scanning: false };
      if (this.localClientActive) this.localCallbacks.onGps?.(this.latestGps);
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

  public async executeLocalCommand<T = unknown>(
    path: string,
    body: Record<string, unknown> = {}
  ): Promise<T> {
    let result!: { status: number; body: unknown };
    const p = this.cmdChain.then(async () => {
      result = await this.dispatchCommand(path, body);
    });
    this.cmdChain = p.catch(() => {});
    await p;
    if (result.status >= 400) {
      const detail =
        result.body && typeof result.body === 'object' && 'detail' in result.body
          ? String((result.body as { detail: unknown }).detail)
          : `HTTP ${result.status}`;
      throw new Error(detail);
    }
    return result.body as T;
  }

  private async handleRelayCommand(msg: Record<string, unknown>): Promise<void> {
    const cmdId = String(msg.id || '');
    const path = String(msg.path || '');
    const body = (msg.body && typeof msg.body === 'object' ? msg.body : {}) as Record<string, unknown>;
    const result = await this.dispatchCommand(path, body);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: 'cmd_res',
          id: cmdId,
          status: result.status,
          body: result.body,
        })
      );
    }
  }

  private async dispatchCommand(
    path: string,
    body: Record<string, unknown>
  ): Promise<{ status: number; body: unknown }> {
    try {
      if (path === '/api/location') {
        const lat = Number(body.lat ?? 22.3193);
        const lon = Number(body.lon ?? 114.1694);
        this.userLat = lat;
        this.userLon = lon;
        this.locationSource = String(body.source || 'browser');
        this.ensureWorker().postMessage({ type: 'set_location', lat, lon });
        this.broadcastStatus();
        return { status: 200, body: { status: this.statusSnapshot() } };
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
        return { status: 200, body: this.statusSnapshot() };
      }

      if (path === '/api/hardware/resume') {
        this.releasedForSdrpp = false;
        this.usbConflict = null;
        this.lastError = null;
        this.broadcastStatus();
        return { status: 200, body: this.statusSnapshot() };
      }

      if (path.startsWith('/api/mode/') && this.releasedForSdrpp) {
        return {
          status: 409,
          body: { detail: 'SDR is paused — press Resume to start receiving.' },
        };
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
        return { status: 200, body: this.statusSnapshot() };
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
        return { status: 200, body: this.statusSnapshot() };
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
          this.streamPromise !== null;

        if (sameCenter) {
          this.ensureWorker().postMessage({
            type: 'update_radio',
            demodMode: rMode,
            bandwidthHz: bw,
            squelchDb: this.squelchDb,
          });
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
        return { status: 200, body: this.statusSnapshot() };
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
        const w = this.ensureWorker();
        for (const c of centers) {
          await dev.setCenterFreq(c);
          await dev.resetBuffer();
          await dev.readSamples(32_768);
          const iq = await dev.readSamples(262_144);
          const id = ++this.workerTaskSeq;
          const hop = await new Promise<Record<number, number>>((resolve) => {
            this.pendingFmHop.set(id, resolve);
            const ab = iq.buffer as ArrayBuffer;
            w.postMessage(
              { type: 'fm_hop', id, buffer: ab, centerHz: c, sampleRate: 2_400_000, targetFreqsHz: freqs },
              [ab]
            );
          });
          for (const [k, v] of Object.entries(hop)) {
            const f = Number(k);
            if (measured[f] === undefined || v > measured[f]) {
              measured[f] = v;
            }
          }
        }

        if (prevMode === 'radio' && prevFreq !== null) {
          await this.startRadioStream(dev, prevFreq, prevRMode, prevBw);
        } else {
          this.mode = 'idle';
        }
        this.broadcastStatus();
        return {
          status: 200,
          body: { scanned_count: Object.keys(measured).length, measured_db: measured },
        };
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
        return { status: 200, body: { status: this.statusSnapshot(), gps: this.latestGps } };
      }

      if (path === '/api/mode/chat') {
        const freq = Number(body.frequency_hz ?? this.chatFreqHz ?? 433_920_000);
        const longRange = typeof body.long_range === 'boolean' ? body.long_range : this.chatLongRange;
        const encMode =
          typeof body.encryption_mode === 'string'
            ? (body.encryption_mode as FlipperEncryptionMode)
            : undefined;
        const secret = typeof body.secret === 'string' ? body.secret : undefined;
        const reqGain = typeof body.gain_db === 'number' ? body.gain_db : undefined;
        const reqBias = typeof body.bias_t === 'boolean' ? body.bias_t : undefined;
        const gain =
          reqGain !== undefined
            ? reqGain
            : this.mode === 'chat'
              ? this.gainDb
              : DEFAULT_GAIN_BY_MODE.subghz;
        const dev = await this.prepareModeTransition(gain, reqBias);
        await this.startChatStream(dev, freq, longRange, encMode, secret);
        this.broadcastStatus();
        return { status: 200, body: { status: this.statusSnapshot(), chat: this.latestChat } };
      }

      if (path === '/api/chat/config') {
        const w = this.ensureWorker();
        const id = ++this.workerTaskSeq;
        if (typeof body.long_range === 'boolean') {
          this.chatLongRange = body.long_range;
        }
        try {
          const snap = await new Promise<FlipperChatSnapshot>((resolve, reject) => {
            this.pendingChatConfig.set(id, { resolve, reject });
            w.postMessage({
              type: 'update_chat_config',
              id,
              longRange: typeof body.long_range === 'boolean' ? body.long_range : undefined,
              encryptionMode:
                typeof body.encryption_mode === 'string'
                  ? (body.encryption_mode as FlipperEncryptionMode)
                  : undefined,
              secret: typeof body.secret === 'string' ? body.secret : undefined,
            });
          });
          return { status: 200, body: { chat: snap } };
        } catch (err) {
          return { status: 400, body: { detail: err instanceof Error ? err.message : String(err) } };
        }
      }

      if (path === '/api/chat/clear') {
        const w = this.ensureWorker();
        const id = ++this.workerTaskSeq;
        const snap = await new Promise<FlipperChatSnapshot>((resolve, reject) => {
          this.pendingChatConfig.set(id, { resolve, reject });
          w.postMessage({ type: 'clear_chat', id });
        });
        return { status: 200, body: { chat: snap } };
      }

      if (path === '/api/chat/snapshot') {
        return { status: 200, body: this.latestChat };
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
        if (prevMode === 'adsb' || prevMode === 'ais' || prevMode === 'radio' || prevMode === 'chat') {
          this.gainDb = prevGain;
          if (prevMode === 'adsb') await this.startAdsbStream(dev);
          else if (prevMode === 'ais') await this.startAisStream(dev);
          else if (prevMode === 'radio' && prevFreq !== null) {
            await this.startRadioStream(dev, prevFreq, prevRMode, prevBw);
          } else if (prevMode === 'chat') {
            await this.startChatStream(dev, this.chatFreqHz, this.chatLongRange);
          }
          resumedMode = prevMode;
        } else {
          this.mode = 'idle';
        }
        this.broadcastStatus();
        return {
          status: 200,
          body: { gps: gpsSnap, resumed_mode: resumedMode, status: this.statusSnapshot() },
        };
      }

      if (path === '/api/hardware/settings') {
        if (body.bias_t === true && !body.confirm_bias_t) {
          return {
            status: 400,
            body: {
              detail: 'Enabling Bias-T requires explicit confirmation (powered LNA/active antenna only).',
            },
          };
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
          if (this.mode === 'radio' && !needRestart) {
            this.ensureWorker().postMessage({
              type: 'update_radio',
              demodMode: this.radioMode,
              bandwidthHz: this.bandwidthHz,
              squelchDb: this.squelchDb,
            });
          }
        }

        const curMode = this.mode;
        if (
          needRestart &&
          (curMode === 'adsb' || curMode === 'ais' || curMode === 'radio' || curMode === 'gps' || curMode === 'chat')
        ) {
          const dev = await this.prepareModeTransition(this.gainDb, this.biasT);
          if (curMode === 'adsb') await this.startAdsbStream(dev);
          else if (curMode === 'ais') await this.startAisStream(dev);
          else if (curMode === 'radio' && this.activeFreqHz !== null) {
            await this.startRadioStream(dev, this.activeFreqHz, this.radioMode, this.bandwidthHz);
          } else if (curMode === 'gps') {
            this.startGpsStream(dev);
          } else if (curMode === 'chat') {
            await this.startChatStream(dev, this.chatFreqHz, this.chatLongRange);
          }
        }
        this.broadcastStatus();
        return { status: 200, body: this.statusSnapshot() };
      }

      return { status: 404, body: { detail: `Unsupported command path: ${path}` } };
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      this.mode = 'idle';
      this.usbConflict = 'decoder_error';
      this.lastError = errText;
      this.broadcastStatus();
      return { status: 409, body: { detail: errText } };
    }
  }
}
