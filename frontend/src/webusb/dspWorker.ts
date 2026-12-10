/**
 * Dedicated DSP Web Worker for WebUSB RTL-SDR Blog V4L hosting.
 * Keeps all FFT, demodulation, ADS-B Mode-S, AIS GMSK, and GPS Gold-code correlation
 * off the UI/map thread using zero-copy Transferable ArrayBuffers.
 */

import {
  WebAdsbDecoder,
  WebAisDecoder,
  WebFlipperChatDecoder,
  WebRadioDsp,
  acquireGpsL1Snapshot,
  measureFmHopPower,
} from './dsp';
import { FlipperEncryptionMode } from '../types';

type WorkerCommand =
  | {
      type: 'init_radio';
      gen: number;
      centerHz: number;
      demodMode: string;
      bandwidthHz: number;
      squelchDb: number;
      ecoMode: boolean;
    }
  | {
      type: 'update_radio';
      demodMode: string;
      bandwidthHz: number;
      squelchDb: number;
    }
  | {
      type: 'set_mode';
      gen: number;
      mode: 'idle' | 'adsb' | 'ais' | 'radio' | 'gps' | 'chat';
    }
  | {
      type: 'init_chat';
      gen: number;
      centerHz: number;
      longRange: boolean;
      encryptionMode?: FlipperEncryptionMode;
      secret?: string;
    }
  | {
      type: 'update_chat_config';
      id: number;
      longRange?: boolean;
      encryptionMode?: FlipperEncryptionMode;
      secret?: string;
    }
  | {
      type: 'clear_chat';
      id: number;
    }
  | {
      type: 'set_location';
      lat: number;
      lon: number;
    }
  | {
      type: 'iq';
      gen: number;
      mode: 'radio' | 'adsb' | 'ais' | 'chat';
      buffer: ArrayBuffer;
    }
  | {
      type: 'gps_capture';
      id: number;
      buffer: ArrayBuffer;
      biasT: boolean;
      ecoMode: boolean;
      running: boolean;
    }
  | {
      type: 'fm_hop';
      id: number;
      buffer: ArrayBuffer;
      centerHz: number;
      sampleRate: number;
      targetFreqsHz: number[];
    }
  | {
      type: 'snapshot_request';
      target: 'adsb' | 'ais' | 'chat';
    };

let radioDsp: WebRadioDsp | null = null;
const adsbDecoder = new WebAdsbDecoder();
const aisDecoder = new WebAisDecoder();
const chatDecoder = new WebFlipperChatDecoder();
let activeGen = 0;
let lastAdsbEmitMs = 0;
let lastAisEmitMs = 0;
let lastChatEmitMs = 0;

const postWorkerMsg = (msg: unknown, transfer?: Transferable[]): void => {
  (
    self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void }
  ).postMessage(msg, transfer);
};

self.onmessage = async (ev: MessageEvent<WorkerCommand>) => {
  const msg = ev.data;

  switch (msg.type) {
    case 'init_radio': {
      activeGen = msg.gen;
      radioDsp = new WebRadioDsp(
        msg.centerHz,
        msg.demodMode,
        msg.bandwidthHz,
        msg.squelchDb,
        msg.ecoMode
      );
      adsbDecoder.setRunning(false);
      aisDecoder.setRunning(false);
      chatDecoder.running = false;
      return;
    }
    case 'init_chat': {
      activeGen = msg.gen;
      adsbDecoder.setRunning(false);
      aisDecoder.setRunning(false);
      radioDsp = null;
      chatDecoder.resetStream(msg.centerHz, msg.longRange);
      if (msg.encryptionMode !== undefined) {
        try {
          await chatDecoder.updateCrypto(msg.encryptionMode, msg.secret || '');
        } catch {
          // ignore invalid draft on init
        }
      }
      postWorkerMsg({ type: 'chat_out', gen: msg.gen, snapshot: chatDecoder.snapshot(), waterfall: null });
      return;
    }
    case 'update_chat_config': {
      try {
        if (typeof msg.longRange === 'boolean') {
          chatDecoder.setLongRange(msg.longRange);
        }
        if (msg.encryptionMode !== undefined) {
          await chatDecoder.updateCrypto(msg.encryptionMode, msg.secret || '');
        }
        postWorkerMsg({ type: 'chat_config_res', id: msg.id, snapshot: chatDecoder.snapshot() });
      } catch (err) {
        postWorkerMsg({
          type: 'chat_config_res',
          id: msg.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    case 'clear_chat': {
      chatDecoder.clear();
      postWorkerMsg({ type: 'chat_config_res', id: msg.id, snapshot: chatDecoder.snapshot() });
      return;
    }
    case 'update_radio': {
      radioDsp?.updateDemodParams(msg.demodMode, msg.bandwidthHz, msg.squelchDb);
      return;
    }
    case 'set_mode': {
      activeGen = msg.gen;
      adsbDecoder.setRunning(msg.mode === 'adsb');
      aisDecoder.setRunning(msg.mode === 'ais');
      if (msg.mode !== 'chat') {
        if (chatDecoder.running) {
          await chatDecoder.flushBurst(true);
        }
        chatDecoder.running = false;
      }
      if (msg.mode !== 'radio') {
        radioDsp = null;
      }
      return;
    }
    case 'set_location': {
      adsbDecoder.setReferenceLocation(msg.lat, msg.lon);
      aisDecoder.setReferenceLocation(msg.lat, msg.lon);
      return;
    }
    case 'snapshot_request': {
      if (msg.target === 'adsb') {
        postWorkerMsg({ type: 'adsb', snapshot: adsbDecoder.snapshot() });
      } else if (msg.target === 'ais') {
        postWorkerMsg({ type: 'ais', snapshot: aisDecoder.snapshot() });
      } else {
        postWorkerMsg({ type: 'chat_out', snapshot: chatDecoder.snapshot(), waterfall: null });
      }
      return;
    }
    case 'iq': {
      if (msg.gen !== activeGen) {
        postWorkerMsg({ type: 'iq_done', gen: msg.gen });
        return;
      }
      const raw = new Uint8Array(msg.buffer);
      if (msg.mode === 'radio' && radioDsp) {
        const res = radioDsp.processUint8Iq(raw);
        const pcmBuf = res.pcmBytes.buffer as ArrayBuffer;
        postWorkerMsg(
          {
            type: 'radio_out',
            gen: msg.gen,
            pcmBuffer: pcmBuf,
            rmsDb: res.rmsDb,
            spectrum: res.spectrum,
            sampleRate: radioDsp.audioRate,
            waterfall: res.waterfall,
          },
          [pcmBuf]
        );
      } else if (msg.mode === 'adsb') {
        adsbDecoder.processBuffer(raw);
        const now = performance.now();
        if (now - lastAdsbEmitMs >= 500) {
          lastAdsbEmitMs = now;
          postWorkerMsg({ type: 'adsb', gen: msg.gen, snapshot: adsbDecoder.snapshot() });
        } else {
          postWorkerMsg({ type: 'iq_done', gen: msg.gen });
        }
      } else if (msg.mode === 'ais') {
        aisDecoder.processBuffer(raw);
        const now = performance.now();
        if (now - lastAisEmitMs >= 700) {
          lastAisEmitMs = now;
          postWorkerMsg({ type: 'ais', gen: msg.gen, snapshot: aisDecoder.snapshot() });
        } else {
          postWorkerMsg({ type: 'iq_done', gen: msg.gen });
        }
      } else if (msg.mode === 'chat') {
        const res = await chatDecoder.processUint8Iq(raw);
        const now = performance.now();
        let snap = null;
        if (res.hadActivity || now - lastChatEmitMs >= 900) {
          lastChatEmitMs = now;
          snap = chatDecoder.snapshot();
        }
        postWorkerMsg({
          type: 'chat_out',
          gen: msg.gen,
          snapshot: snap,
          waterfall: res.waterfall,
        });
      } else {
        postWorkerMsg({ type: 'iq_done', gen: msg.gen });
      }
      return;
    }
    case 'gps_capture': {
      try {
        const snapshot = await acquireGpsL1Snapshot(
          new Uint8Array(msg.buffer),
          msg.biasT,
          msg.ecoMode,
          msg.running
        );
        postWorkerMsg({ type: 'gps_res', id: msg.id, snapshot });
      } catch (err) {
        postWorkerMsg({
          type: 'gps_res',
          id: msg.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    case 'fm_hop': {
      const measured: Record<number, number> = {};
      measureFmHopPower(
        new Uint8Array(msg.buffer),
        msg.centerHz,
        msg.sampleRate,
        msg.targetFreqsHz,
        measured
      );
      postWorkerMsg({ type: 'fm_hop_res', id: msg.id, measured });
      return;
    }
  }
};
