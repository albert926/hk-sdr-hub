/**
 * Pure TypeScript WebUSB driver for RTL2832U + R820T/R828D/R828S (RTL-SDR Blog V4L & V4).
 * Ported directly from vendor/src/rtl-sdr-blog/src/librtlsdr.c & tuner_r82xx.c.
 */

import { USBDevice, USBDeviceFilter } from './webusbTypes';

export const RTLSDR_USB_FILTERS: USBDeviceFilter[] = [
  { vendorId: 0x0bda, productId: 0x2838 },
  { vendorId: 0x0bda, productId: 0x2832 },
];

export const MAX_STABLE_SAMPLE_RATE = 2_560_000;
const DEF_RTL_XTAL_FREQ = 28_800_000;
const R828D_XTAL_FREQ = 16_000_000;
const R82XX_IF_FREQ = 3_570_000;

const R820T_I2C_ADDR = 0x34;
const R828D_I2C_ADDR = 0x74;
const R82XX_CHECK_ADDR = 0x00;
const R82XX_CHECK_VAL = 0x69;

const USBB = 1;
const SYSB = 2;
const IICB = 6;

const USB_SYSCTL = 0x2000;
const USB_EPA_CTL = 0x2148;
const USB_EPA_MAXPKT = 0x2158;

const DEMOD_CTL = 0x3000;
const GPO = 0x3001;
const GPOE = 0x3003;
const GPD = 0x3004;
const DEMOD_CTL_1 = 0x300b;

const BAND_HF = 1;
const BAND_VHF = 2;
const BAND_UHF = 3;

const FIR_DEFAULT = [
  -54, -36, -41, -40, -32, -14, 14, 53,
  101, 156, 215, 273, 327, 372, 404, 421,
];

const R82XX_INIT_ARRAY = new Uint8Array([
  0x83, 0x30, 0x75,
  0xc0, 0x40, 0xd6, 0x6c,
  0xf5, 0x63, 0x75, 0x68,
  0x6c, 0x83, 0x80, 0x00,
  0x0f, 0x00, 0xc0, 0x30,
  0x48, 0xcc, 0x60, 0x00,
  0x54, 0xae, 0x4a, 0xc0,
  0x00, 0x00, 0x00,
]);

interface FreqRange {
  freq: number;
  openD: number;
  rfMuxPloy: number;
  tfC: number;
  xtalCap0p: number;
}

const FREQ_RANGES: FreqRange[] = [
  { freq: 0, openD: 0x08, rfMuxPloy: 0x02, tfC: 0xdf, xtalCap0p: 0x00 },
  { freq: 50, openD: 0x08, rfMuxPloy: 0x02, tfC: 0xbe, xtalCap0p: 0x00 },
  { freq: 55, openD: 0x08, rfMuxPloy: 0x02, tfC: 0x8b, xtalCap0p: 0x00 },
  { freq: 60, openD: 0x08, rfMuxPloy: 0x02, tfC: 0x7b, xtalCap0p: 0x00 },
  { freq: 65, openD: 0x08, rfMuxPloy: 0x02, tfC: 0x69, xtalCap0p: 0x00 },
  { freq: 70, openD: 0x08, rfMuxPloy: 0x02, tfC: 0x58, xtalCap0p: 0x00 },
  { freq: 75, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x44, xtalCap0p: 0x00 },
  { freq: 80, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x44, xtalCap0p: 0x00 },
  { freq: 90, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x34, xtalCap0p: 0x00 },
  { freq: 100, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x34, xtalCap0p: 0x00 },
  { freq: 110, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x24, xtalCap0p: 0x00 },
  { freq: 120, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x24, xtalCap0p: 0x00 },
  { freq: 140, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x14, xtalCap0p: 0x00 },
  { freq: 180, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x13, xtalCap0p: 0x00 },
  { freq: 220, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x13, xtalCap0p: 0x00 },
  { freq: 250, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x11, xtalCap0p: 0x00 },
  { freq: 280, openD: 0x00, rfMuxPloy: 0x02, tfC: 0x00, xtalCap0p: 0x00 },
  { freq: 310, openD: 0x00, rfMuxPloy: 0x41, tfC: 0x00, xtalCap0p: 0x00 },
  { freq: 450, openD: 0x00, rfMuxPloy: 0x41, tfC: 0x00, xtalCap0p: 0x00 },
  { freq: 588, openD: 0x00, rfMuxPloy: 0x40, tfC: 0x00, xtalCap0p: 0x00 },
  { freq: 650, openD: 0x00, rfMuxPloy: 0x40, tfC: 0x00, xtalCap0p: 0x00 },
];

const R82XX_LNA_GAIN_STEPS = [0, 9, 13, 40, 38, 13, 31, 22, 26, 31, 26, 14, 19, 5, 35, 13];
const R82XX_MIXER_GAIN_STEPS = [0, 5, 10, 10, 19, 9, 10, 25, 17, 10, 8, 16, 13, 6, 3, -8];
const R82XX_IF_LP_BW_TABLE = [1_700_000, 1_600_000, 1_550_000, 1_450_000, 1_200_000, 900_000, 700_000, 550_000, 450_000, 350_000];
const FILT_HP_BW1 = 350_000;
const FILT_HP_BW2 = 380_000;

const BITREV_LUT = [0x0, 0x8, 0x4, 0xc, 0x2, 0xa, 0x6, 0xe, 0x1, 0x9, 0x5, 0xd, 0x3, 0xb, 0x7, 0xf];
function r82xxBitrev(byte: number): number {
  return ((BITREV_LUT[byte & 0xf] << 4) | BITREV_LUT[(byte >> 4) & 0xf]) & 0xff;
}

export async function requestV4LDevice(): Promise<USBDevice> {
  if (!navigator.usb) {
    throw new Error('WebUSB is not supported in this browser. Use Chrome, Edge, or Brave.');
  }
  return navigator.usb.requestDevice({ filters: RTLSDR_USB_FILTERS });
}

export async function getAuthorizedV4LDevices(): Promise<USBDevice[]> {
  if (!navigator.usb) return [];
  const all = await navigator.usb.getDevices();
  return all.filter(
    (d) => d.vendorId === 0x0bda && (d.productId === 0x2838 || d.productId === 0x2832)
  );
}

export class RtlSdrV4LDevice {
  readonly usbDevice: USBDevice;
  dongleName = 'RTL-SDR Blog V4L (R828S)';
  isBlogV4L = false;
  isBlogV4 = false;
  tunerType: 'R820T' | 'R828D' = 'R820T';
  opened = false;

  private rtlXtal = DEF_RTL_XTAL_FREQ;
  private tunXtal = DEF_RTL_XTAL_FREQ;
  private i2cAddr = R820T_I2C_ADDR;
  private intFreq = R82XX_IF_FREQ;
  private freqHz = 0;
  private sampleRateHz = 2_400_000;
  private regs = new Uint8Array(R82XX_INIT_ARRAY);
  private filCalCode = 0;
  private tunerInput = -1;
  private hasLock = false;
  private initDone = false;

  constructor(usbDevice: USBDevice) {
    this.usbDevice = usbDevice;
    const prod = (usbDevice.productName || '').trim();
    const mfg = (usbDevice.manufacturerName || '').trim();
    this.isBlogV4L = prod.includes('Blog V4L') || (mfg.includes('RTLSDRBlog') && prod.includes('V4L'));
    this.isBlogV4 = !this.isBlogV4L && prod.includes('Blog V4');
    if (this.isBlogV4L) {
      this.dongleName = 'RTL-SDR Blog V4L (R828S · WebUSB)';
    } else if (this.isBlogV4) {
      this.dongleName = 'RTL-SDR Blog V4 (R828D · WebUSB)';
    } else if (prod) {
      this.dongleName = `${prod} (WebUSB)`;
    } else {
      this.dongleName = 'RTL2832U SDR (WebUSB)';
    }
  }

  private async readArray(block: number, addr: number, len: number): Promise<Uint8Array> {
    const res = await this.usbDevice.controlTransferIn(
      {
        requestType: 'vendor',
        recipient: 'device',
        request: 0,
        value: addr & 0xffff,
        index: (block << 8) & 0xffff,
      },
      len
    );
    if (res.status !== 'ok' || !res.data) {
      throw new Error(`USB controlTransferIn failed (${res.status}) block=${block} addr=0x${addr.toString(16)}`);
    }
    return new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
  }

  private async writeArray(block: number, addr: number, data: Uint8Array): Promise<number> {
    const buf = new Uint8Array(data);
    const res = await this.usbDevice.controlTransferOut(
      {
        requestType: 'vendor',
        recipient: 'device',
        request: 0,
        value: addr & 0xffff,
        index: ((block << 8) | 0x10) & 0xffff,
      },
      buf
    );
    if (res.status !== 'ok') {
      throw new Error(`USB controlTransferOut failed (${res.status}) block=${block} addr=0x${addr.toString(16)}`);
    }
    return res.bytesWritten;
  }

  private async readReg(block: number, addr: number, len: 1 | 2): Promise<number> {
    const d = await this.readArray(block, addr, len);
    return len === 1 ? d[0] : ((d[1] << 8) | d[0]);
  }

  private async writeReg(block: number, addr: number, val: number, len: 1 | 2): Promise<void> {
    const data =
      len === 1
        ? new Uint8Array([val & 0xff])
        : new Uint8Array([(val >> 8) & 0xff, val & 0xff]);
    await this.writeArray(block, addr, data);
  }

  private async demodReadReg(page: number, addr: number, len: 1 | 2): Promise<number> {
    const wAddr = ((addr << 8) | 0x20) & 0xffff;
    const res = await this.usbDevice.controlTransferIn(
      {
        requestType: 'vendor',
        recipient: 'device',
        request: 0,
        value: wAddr,
        index: page & 0xffff,
      },
      len
    );
    if (res.status !== 'ok' || !res.data) {
      throw new Error(
        `USB demodReadReg failed (${res.status}) page=${page} addr=0x${addr.toString(16)}`
      );
    }
    const d = new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
    return len === 1 ? d[0] : (d[1] << 8) | d[0];
  }

  private async demodWriteReg(page: number, addr: number, val: number, len: 1 | 2): Promise<void> {
    const wAddr = ((addr << 8) | 0x20) & 0xffff;
    const wIndex = (0x10 | page) & 0xffff;
    const data =
      len === 1
        ? new Uint8Array([val & 0xff])
        : new Uint8Array([(val >> 8) & 0xff, val & 0xff]);
    await this.usbDevice.controlTransferOut(
      {
        requestType: 'vendor',
        recipient: 'device',
        request: 0,
        value: wAddr,
        index: wIndex,
      },
      data
    );
    await this.demodReadReg(0x0a, 0x01, 1);
  }

  private async setI2cRepeater(on: boolean): Promise<void> {
    await this.demodWriteReg(1, 0x01, on ? 0x18 : 0x10, 1);
  }

  private async i2cWrite(addr: number, buffer: Uint8Array): Promise<void> {
    await this.writeArray(IICB, addr, buffer);
  }

  private async i2cRead(addr: number, len: number): Promise<Uint8Array> {
    return this.readArray(IICB, addr, len);
  }

  private async i2cReadReg(addr: number, reg: number): Promise<number> {
    await this.writeArray(IICB, addr, new Uint8Array([reg & 0xff]));
    const res = await this.readArray(IICB, addr, 1);
    return res[0];
  }

  private async safeI2cReadReg(addr: number, reg: number): Promise<number> {
    try {
      return await this.i2cReadReg(addr, reg);
    } catch {
      return -1;
    }
  }

  private async gpioSetOutput(gpio: number): Promise<void> {
    const mask = 1 << gpio;
    const gpd = await this.readReg(SYSB, GPD, 1);
    await this.writeReg(SYSB, GPD, gpd & ~mask, 1);
    const gpoe = await this.readReg(SYSB, GPOE, 1);
    await this.writeReg(SYSB, GPOE, gpoe | mask, 1);
  }

  private async gpioSetBit(gpio: number, val: boolean): Promise<void> {
    const mask = 1 << gpio;
    const gpo = await this.readReg(SYSB, GPO, 1);
    const next = val ? (gpo | mask) : (gpo & ~mask);
    await this.writeReg(SYSB, GPO, next, 1);
  }

  private async setFir(): Promise<void> {
    const fir = new Uint8Array(20);
    for (let i = 0; i < 8; i++) {
      fir[i] = FIR_DEFAULT[i] & 0xff;
    }
    for (let i = 0; i < 8; i += 2) {
      const val0 = FIR_DEFAULT[8 + i];
      const val1 = FIR_DEFAULT[8 + i + 1];
      const base = 8 + (i * 3) / 2;
      fir[base] = (val0 >> 4) & 0xff;
      fir[base + 1] = ((val0 << 4) | ((val1 >> 8) & 0x0f)) & 0xff;
      fir[base + 2] = val1 & 0xff;
    }
    for (let i = 0; i < fir.length; i++) {
      await this.demodWriteReg(1, 0x1c + i, fir[i], 1);
    }
  }

  private async initBaseband(): Promise<void> {
    await this.writeReg(USBB, USB_SYSCTL, 0x09, 1);
    await this.writeReg(USBB, USB_EPA_MAXPKT, 0x0002, 2);
    await this.writeReg(USBB, USB_EPA_CTL, 0x1002, 2);

    await this.writeReg(SYSB, DEMOD_CTL_1, 0x22, 1);
    await this.writeReg(SYSB, DEMOD_CTL, 0xe8, 1);

    await this.demodWriteReg(1, 0x01, 0x14, 1);
    await this.demodWriteReg(1, 0x01, 0x10, 1);

    await this.demodWriteReg(1, 0x15, 0x00, 1);
    await this.demodWriteReg(1, 0x16, 0x0000, 2);
    for (let i = 0; i < 6; i++) {
      await this.demodWriteReg(1, 0x16 + i, 0x00, 1);
    }

    await this.setFir();

    await this.demodWriteReg(0, 0x19, 0x05, 1);
    await this.demodWriteReg(1, 0x93, 0xf0, 1);
    await this.demodWriteReg(1, 0x94, 0x0f, 1);
    await this.demodWriteReg(1, 0x11, 0x00, 1);
    await this.demodWriteReg(1, 0x04, 0x00, 1);
    await this.demodWriteReg(0, 0x61, 0x60, 1);
    await this.demodWriteReg(0, 0x06, 0x80, 1);
    await this.demodWriteReg(1, 0xb1, 0x1b, 1);
    await this.demodWriteReg(0, 0x0d, 0x83, 1);
  }

  private async setIfFreq(ifFreqHz: number): Promise<void> {
    const ifFreq = -Math.trunc((ifFreqHz * 4194304) / this.rtlXtal);
    await this.demodWriteReg(1, 0x19, (ifFreq >> 16) & 0x3f, 1);
    await this.demodWriteReg(1, 0x1a, (ifFreq >> 8) & 0xff, 1);
    await this.demodWriteReg(1, 0x1b, ifFreq & 0xff, 1);
  }

  private shadowStore(reg: number, data: Uint8Array): void {
    let r = reg - 5;
    let offset = 0;
    let len = data.length;
    if (r < 0) {
      len += r;
      offset = -r;
      r = 0;
    }
    if (len <= 0) return;
    if (len > this.regs.length - r) {
      len = this.regs.length - r;
    }
    for (let i = 0; i < len; i++) {
      this.regs[r + i] = data[offset + i];
    }
  }

  private async r82xxWrite(reg: number, val: Uint8Array): Promise<void> {
    this.shadowStore(reg, val);
    const maxChunk = 7;
    let pos = 0;
    let curReg = reg;
    while (pos < val.length) {
      const size = Math.min(maxChunk, val.length - pos);
      const buf = new Uint8Array(size + 1);
      buf[0] = curReg & 0xff;
      for (let i = 0; i < size; i++) {
        buf[1 + i] = val[pos + i];
      }
      await this.i2cWrite(this.i2cAddr, buf);
      curReg += size;
      pos += size;
    }
  }

  private async r82xxWriteReg(reg: number, val: number): Promise<void> {
    await this.r82xxWrite(reg, new Uint8Array([val & 0xff]));
  }

  private async r82xxWriteRegMask(reg: number, val: number, mask: number): Promise<void> {
    const idx = reg - 5;
    if (idx < 0 || idx >= this.regs.length) {
      throw new Error(`Invalid shadow register 0x${reg.toString(16)}`);
    }
    const next = (this.regs[idx] & ~mask) | (val & mask);
    await this.r82xxWriteReg(reg, next);
  }

  private async r82xxRead(reg: number, len: number): Promise<Uint8Array> {
    await this.i2cWrite(this.i2cAddr, new Uint8Array([reg & 0xff]));
    const raw = await this.i2cRead(this.i2cAddr, len);
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = r82xxBitrev(raw[i]);
    }
    return out;
  }

  private async r82xxSetMux(freqHz: number): Promise<void> {
    const freqMhz = Math.floor(freqHz / 1_000_000);
    let rangeIdx = 0;
    for (let i = 0; i < FREQ_RANGES.length - 1; i++) {
      if (freqMhz < FREQ_RANGES[i + 1].freq) {
        rangeIdx = i;
        break;
      }
      rangeIdx = i + 1;
    }
    const range = FREQ_RANGES[rangeIdx];
    await this.r82xxWriteRegMask(0x17, range.openD, 0x08);
    await this.r82xxWriteRegMask(0x1a, range.rfMuxPloy, 0xc3);
    await this.r82xxWriteReg(0x1b, range.tfC);
    // XTAL_HIGH_CAP_0P -> val = range.xtalCap0p | 0x00
    await this.r82xxWriteRegMask(0x10, range.xtalCap0p, 0x0b);
    await this.r82xxWriteRegMask(0x08, 0x00, 0x3f);
    await this.r82xxWriteRegMask(0x09, 0x00, 0x3f);
  }

  private async r82xxSetVgaGain(): Promise<void> {
    await this.r82xxWriteRegMask(0x0c, 0x08, 0x9f);
  }

  private async r82xxSetPll(freqHz: number): Promise<void> {
    const vcoMin = 1_770_000;
    const vcoMax = vcoMin * 2;
    const freqKhz = Math.floor((freqHz + 500) / 1000);
    const pllRef = this.tunXtal;
    const pllRefKhz = Math.floor((pllRef + 500) / 1000);

    await this.r82xxWriteRegMask(0x10, 0x00, 0x10);
    await this.r82xxWriteRegMask(0x1a, 0x00, 0x0c);
    await this.r82xxWriteRegMask(0x12, 0x06, 0xff);

    let mixDiv = 2;
    let divNum = 0;
    while (mixDiv <= 64) {
      if (freqKhz * mixDiv >= vcoMin && freqKhz * mixDiv < vcoMax) {
        let divBuf = mixDiv;
        while (divBuf > 2) {
          divBuf >>= 1;
          divNum++;
        }
        break;
      }
      mixDiv <<= 1;
    }

    const dataInit = await this.r82xxRead(0x00, 5);
    const vcoPowerRef = this.tunerType === 'R828D' || this.isBlogV4L ? 1 : 2;
    const vcoFineTune = (dataInit[4] & 0x30) >> 4;
    if (vcoFineTune > vcoPowerRef) {
      divNum = (divNum - 1) & 0x07;
    } else if (vcoFineTune < vcoPowerRef) {
      divNum = (divNum + 1) & 0x07;
    }

    await this.r82xxWriteRegMask(0x10, divNum << 5, 0xe0);

    const vcoFreq = freqHz * mixDiv;
    const nint = Math.floor(vcoFreq / (2 * pllRef));
    let vcoFra = Math.floor((vcoFreq - 2 * pllRef * nint) / 1000);

    if (nint > 128 / vcoPowerRef - 1) {
      this.hasLock = false;
      throw new Error(`No valid PLL values for ${freqHz} Hz`);
    }

    const ni = Math.floor((nint - 13) / 4);
    const si = nint - 4 * ni - 13;
    await this.r82xxWriteReg(0x14, (ni + (si << 6)) & 0xff);

    const val = vcoFra === 0 ? 0x08 : 0x00;
    await this.r82xxWriteRegMask(0x12, val, 0x18);

    let nSdm = 2;
    let sdm = 0;
    while (vcoFra > 1 && nSdm <= 0x8000) {
      const step = Math.floor((2 * pllRefKhz) / nSdm);
      if (vcoFra > step) {
        sdm = sdm + Math.floor(32768 / (nSdm / 2));
        vcoFra = vcoFra - step;
        if (nSdm >= 0x8000) break;
      }
      nSdm <<= 1;
    }

    await this.r82xxWriteReg(0x16, (sdm >> 8) & 0xff);
    await this.r82xxWriteReg(0x15, sdm & 0xff);

    let locked = false;
    for (let i = 0; i < 2; i++) {
      const check = await this.r82xxRead(0x00, 3);
      if (check[2] & 0x40) {
        locked = true;
        break;
      }
      if (i === 0) {
        await this.r82xxWriteRegMask(0x12, 0x06, 0xff);
      }
    }

    this.hasLock = locked;
    if (!locked) {
      return;
    }
    await this.r82xxWriteRegMask(0x1a, 0x08, 0x08);
  }

  private async r82xxSetTvStandard(): Promise<void> {
    this.regs.set(R82XX_INIT_ARRAY);
    await this.r82xxWriteRegMask(0x0c, 0x00, 0x0f);
    await this.r82xxWriteRegMask(0x13, 49, 0x3f);
    await this.r82xxWriteRegMask(0x1d, 0x00, 0x38);
    this.intFreq = R82XX_IF_FREQ;

    for (let i = 0; i < 2; i++) {
      await this.r82xxWriteRegMask(0x0b, 0x6b, 0x60);
      await this.r82xxWriteRegMask(0x0f, 0x04, 0x04);
      await this.r82xxWriteRegMask(0x10, 0x00, 0x03);
      await this.r82xxSetPll(56_000_000);
      if (!this.hasLock) break;
      await this.r82xxWriteRegMask(0x0b, 0x10, 0x10);
      await this.r82xxWriteRegMask(0x0b, 0x00, 0x10);
      await this.r82xxWriteRegMask(0x0f, 0x00, 0x04);
      const data = await this.r82xxRead(0x00, 5);
      this.filCalCode = data[4] & 0x0f;
      if (this.filCalCode && this.filCalCode !== 0x0f) break;
    }
    if (this.filCalCode === 0x0f) this.filCalCode = 0;

    await this.r82xxWriteRegMask(0x0a, 0x10 | this.filCalCode, 0x1f);
    await this.r82xxWriteRegMask(0x0b, 0x6b, 0xef);
    await this.r82xxWriteRegMask(0x07, 0x00, 0x80);
    await this.r82xxWriteRegMask(0x06, 0x30, 0x30);
    await this.r82xxWriteRegMask(0x1e, 0x60, 0x60);
    await this.r82xxWriteRegMask(0x05, 0x80, 0x80);
    await this.r82xxWriteRegMask(0x1f, 0x00, 0x80);
    await this.r82xxWriteRegMask(0x0f, 0x00, 0x80);
    await this.r82xxWriteRegMask(0x19, 0x60, 0x60);
  }

  private async r82xxSysfreqSel(): Promise<void> {
    await this.r82xxWriteRegMask(0x1d, 0xe5, 0xc7);
    await this.r82xxWriteRegMask(0x1c, 0x24, 0xf8);
    await this.r82xxWriteReg(0x0d, 0x53);
    await this.r82xxWriteReg(0x0e, 0x75);
    this.tunerInput = 0x00;
    await this.r82xxWriteRegMask(0x05, 0x00, 0x60);
    await this.r82xxWriteRegMask(0x06, 0x00, 0x08);
    await this.r82xxWriteRegMask(0x11, 0x38, 0x38);
    // RTL-SDR Blog L-band improvement: div_buf_cur = 0xa0
    await this.r82xxWriteRegMask(0x17, 0xa0, 0x30);
    await this.r82xxWriteRegMask(0x0a, 0x40, 0x60);

    await this.r82xxWriteRegMask(0x1d, 0x00, 0x38);
    await this.r82xxWriteRegMask(0x1c, 0x00, 0x04);
    await this.r82xxWriteRegMask(0x06, 0x00, 0x40);
    await this.r82xxWriteRegMask(0x1a, 0x30, 0x30);
    await this.r82xxWriteRegMask(0x1d, 0x18, 0x38);
    await this.r82xxWriteRegMask(0x1c, 0x24, 0x04);
    await this.r82xxWriteRegMask(0x1e, 14, 0x1f);
    await this.r82xxWriteRegMask(0x1a, 0x20, 0x30);
  }

  private async r82xxInit(): Promise<void> {
    await this.r82xxWrite(0x05, R82XX_INIT_ARRAY.subarray(0, 27));
    await this.r82xxSetTvStandard();
    await this.r82xxSysfreqSel();
    this.initDone = true;
  }

  private async r82xxSetBandwidth(bwHz: number): Promise<number> {
    let bw = bwHz > 0 ? bwHz : this.sampleRateHz;
    let reg0a = 0;
    let reg0b = 0;
    if (bw > 7_000_000) {
      reg0a = 0x10;
      reg0b = 0x0b;
      this.intFreq = 4_570_000;
    } else if (bw > 6_000_000) {
      reg0a = 0x10;
      reg0b = 0x2a;
      this.intFreq = 4_570_000;
    } else if (bw > R82XX_IF_LP_BW_TABLE[0] + FILT_HP_BW1 + FILT_HP_BW2) {
      reg0a = 0x10;
      reg0b = 0x6b;
      this.intFreq = 3_570_000;
    } else {
      reg0a = 0x00;
      reg0b = 0x80;
      this.intFreq = 2_300_000;
      let realBw = 0;

      if (bw > R82XX_IF_LP_BW_TABLE[0] + FILT_HP_BW1) {
        bw -= FILT_HP_BW2;
        this.intFreq += FILT_HP_BW2;
        realBw += FILT_HP_BW2;
      } else {
        reg0b |= 0x20;
      }

      if (bw > R82XX_IF_LP_BW_TABLE[0]) {
        bw -= FILT_HP_BW1;
        this.intFreq += FILT_HP_BW1;
        realBw += FILT_HP_BW1;
      } else {
        reg0b |= 0x40;
      }

      let i = 0;
      for (; i < R82XX_IF_LP_BW_TABLE.length; i++) {
        if (bw > R82XX_IF_LP_BW_TABLE[i]) break;
      }
      i = Math.max(0, i - 1);
      reg0b |= 15 - i;
      realBw += R82XX_IF_LP_BW_TABLE[i];
      this.intFreq -= Math.trunc(realBw / 2);
    }

    await this.r82xxWriteRegMask(0x0a, reg0a, 0x10);
    await this.r82xxWriteRegMask(0x0b, reg0b, 0xef);
    return this.intFreq;
  }

  async open(): Promise<void> {
    if (this.opened) return;
    await this.usbDevice.open();
    if (this.usbDevice.configuration === null) {
      await this.usbDevice.selectConfiguration(1);
    }
    await this.usbDevice.claimInterface(0);

    try {
      await this.writeReg(USBB, USB_SYSCTL, 0x09, 1);
    } catch {
      await this.usbDevice.reset();
      await this.writeReg(USBB, USB_SYSCTL, 0x09, 1);
    }

    await this.initBaseband();
    await this.setI2cRepeater(true);

    const r820tId = await this.safeI2cReadReg(R820T_I2C_ADDR, R82XX_CHECK_ADDR);
    if (r820tId === R82XX_CHECK_VAL) {
      this.tunerType = 'R820T';
      this.i2cAddr = R820T_I2C_ADDR;
    } else {
      const r828dId = await this.safeI2cReadReg(R828D_I2C_ADDR, R82XX_CHECK_ADDR);
      if (r828dId === R82XX_CHECK_VAL) {
        this.tunerType = 'R828D';
        this.i2cAddr = R828D_I2C_ADDR;
      } else {
        throw new Error('No supported R820T/R828D/R828S tuner found on this USB dongle.');
      }
    }

    this.rtlXtal = DEF_RTL_XTAL_FREQ;
    this.tunXtal = this.tunerType === 'R828D' && !this.isBlogV4 ? R828D_XTAL_FREQ : DEF_RTL_XTAL_FREQ;

    await this.demodWriteReg(1, 0xb1, 0x1a, 1);
    await this.demodWriteReg(0, 0x08, 0x4d, 1);
    await this.setIfFreq(R82XX_IF_FREQ);
    await this.demodWriteReg(1, 0x15, 0x01, 1);

    await this.r82xxInit();
    await this.setI2cRepeater(false);
    await this.setBiasT(false);
    this.opened = true;
  }

  async setBiasT(enable: boolean): Promise<void> {
    await this.gpioSetOutput(0);
    await this.gpioSetBit(0, enable);
  }

  async setSampleRate(hz: number): Promise<number> {
    const capped = Math.min(MAX_STABLE_SAMPLE_RATE, Math.max(225_001, Math.round(hz)));
    const rsampRatio = Math.floor((this.rtlXtal * 4194304) / capped) & 0x0ffffffc;
    const realRatio = rsampRatio | ((rsampRatio & 0x08000000) << 1);
    const realRate = Math.round((this.rtlXtal * 4194304) / realRatio);
    this.sampleRateHz = realRate;

    await this.setI2cRepeater(true);
    const ifFreq = await this.r82xxSetBandwidth(this.sampleRateHz);
    await this.setI2cRepeater(false);
    await this.setIfFreq(ifFreq);
    if (this.freqHz > 0) {
      await this.setCenterFreq(this.freqHz);
    }

    await this.demodWriteReg(1, 0x9f, (rsampRatio >>> 16) & 0xffff, 2);
    await this.demodWriteReg(1, 0xa1, rsampRatio & 0xffff, 2);
    await this.demodWriteReg(1, 0x3f, 0x00, 1);
    await this.demodWriteReg(1, 0x3e, 0x00, 1);
    await this.demodWriteReg(1, 0x01, 0x14, 1);
    await this.demodWriteReg(1, 0x01, 0x10, 1);
    return realRate;
  }

  async setCenterFreq(freqHz: number): Promise<void> {
    const freq = Math.round(freqHz);
    if (freq < 500_000 || freq > 1_766_000_000) {
      throw new Error('Frequency outside RTL-SDR Blog V4L range (0.500 – 1766.000 MHz)');
    }

    // NEVER enable direct sampling on V4L/V4; auto-upconvert HF by +28.8 MHz
    const upconvertFreq =
      (this.isBlogV4L || this.isBlogV4) && freq < 28_800_000 ? freq + 28_800_000 : freq;
    const loFreq = upconvertFreq + this.intFreq;

    await this.setI2cRepeater(true);
    await this.r82xxSetMux(loFreq);
    await this.r82xxSetVgaGain();
    await this.r82xxSetPll(loFreq);

    if (this.isBlogV4) {
      const openD =
        freq <= 2_200_000 ||
        (freq >= 85_000_000 && freq <= 112_000_000) ||
        (freq >= 172_000_000 && freq <= 242_000_000)
          ? 0x00
          : 0x08;
      await this.r82xxWriteRegMask(0x17, openD, 0x08);
      const band = freq <= 28_800_000 ? BAND_HF : freq < 250_000_000 ? BAND_VHF : BAND_UHF;
      if (band === BAND_HF) {
        await this.r82xxWriteRegMask(0x1a, 0x40, 0xc3);
        await this.r82xxWriteReg(0x1b, 0x00);
      }
      if (band !== this.tunerInput) {
        this.tunerInput = band;
        const cable2In = band === BAND_HF ? 0x08 : 0x00;
        await this.r82xxWriteRegMask(0x06, cable2In, 0x08);
        await this.gpioSetOutput(5);
        await this.gpioSetBit(5, !cable2In);
        await this.r82xxWriteRegMask(0x05, band === BAND_VHF ? 0x40 : 0x00, 0x40);
        await this.r82xxWriteRegMask(0x05, band === BAND_UHF ? 0x00 : 0x20, 0x20);
      }
    } else if (this.isBlogV4L) {
      const band = freq <= 28_800_000 ? BAND_HF : BAND_UHF;
      if (band === BAND_HF) {
        await this.r82xxWriteRegMask(0x1a, 0x40, 0xc3);
        await this.r82xxWriteReg(0x1b, 0x00);
      }
      if (band !== this.tunerInput) {
        this.tunerInput = band;
        const cable1In = band === BAND_HF ? 0x40 : 0x00;
        await this.gpioSetOutput(5);
        await this.gpioSetBit(5, !cable1In);
        await this.r82xxWriteRegMask(0x05, cable1In, 0x40);
        await this.r82xxWriteRegMask(0x05, band === BAND_UHF ? 0x00 : 0x20, 0x20);
      }
    } else if (this.tunerType === 'R828D') {
      const airCable1In = freq > 345_000_000 ? 0x00 : 0x60;
      if (airCable1In !== this.tunerInput) {
        this.tunerInput = airCable1In;
        await this.r82xxWriteRegMask(0x05, airCable1In, 0x60);
      }
    }

    await this.setI2cRepeater(false);
    this.freqHz = freq;
  }

  async setGain(gainDb: number): Promise<void> {
    const tenths = Math.max(0, Math.min(496, Math.round(gainDb * 10)));
    await this.setI2cRepeater(true);
    await this.r82xxWriteRegMask(0x05, 0x10, 0x10);
    await this.r82xxWriteRegMask(0x07, 0x00, 0x10);
    await this.r82xxRead(0x00, 4);
    await this.r82xxSetVgaGain();

    let totalGain = 0;
    let lnaIdx = 0;
    let mixIdx = 0;
    for (let i = 0; i < 15; i++) {
      if (totalGain >= tenths) break;
      totalGain += R82XX_LNA_GAIN_STEPS[++lnaIdx];
      if (totalGain >= tenths) break;
      totalGain += R82XX_MIXER_GAIN_STEPS[++mixIdx];
    }

    await this.r82xxWriteRegMask(0x05, lnaIdx, 0x0f);
    await this.r82xxWriteRegMask(0x07, mixIdx, 0x0f);
    await this.setI2cRepeater(false);
  }

  async resetBuffer(): Promise<void> {
    await this.writeReg(USBB, USB_EPA_CTL, 0x1002, 2);
    await this.writeReg(USBB, USB_EPA_CTL, 0x0000, 2);
  }

  async readSamples(byteLength: number): Promise<Uint8Array> {
    const res = await this.usbDevice.transferIn(1, byteLength);
    if (res.status !== 'ok' || !res.data) {
      throw new Error(`USB bulk transfer failed (${res.status})`);
    }
    return new Uint8Array(
      res.data.buffer.slice(res.data.byteOffset, res.data.byteOffset + res.data.byteLength)
    );
  }

  async close(): Promise<void> {
    if (!this.opened && !this.usbDevice.opened) return;
    this.opened = false;
    try {
      await this.setBiasT(false);
    } catch {
      // ignore
    }
    try {
      if (this.initDone) {
        await this.setI2cRepeater(true);
        await this.r82xxWriteReg(0x06, 0xb1);
        await this.r82xxWriteReg(0x05, 0xa0);
        await this.r82xxWriteReg(0x07, 0x3a);
        await this.r82xxWriteReg(0x08, 0x40);
        await this.r82xxWriteReg(0x09, 0xc0);
        await this.r82xxWriteReg(0x0a, 0x36);
        await this.r82xxWriteReg(0x0c, 0x35);
        await this.r82xxWriteReg(0x0f, 0x68);
        await this.r82xxWriteReg(0x11, 0x03);
        await this.r82xxWriteReg(0x17, 0xf4);
        await this.r82xxWriteReg(0x19, 0x0c);
        await this.setI2cRepeater(false);
      }
    } catch {
      // ignore
    }
    try {
      await this.writeReg(SYSB, DEMOD_CTL, 0x20, 1);
    } catch {
      // ignore
    }
    try {
      await this.usbDevice.releaseInterface(0);
    } catch {
      // ignore
    }
    try {
      await this.usbDevice.close();
    } catch {
      // ignore
    }
  }
}
