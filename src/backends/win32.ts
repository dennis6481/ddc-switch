/**
 * Windows バックエンド。dxva2.dll (Monitor Configuration API) を bun:ffi で直接叩く。
 * Windows backend. Calls dxva2.dll (Monitor Configuration API) directly via bun:ffi.
 *
 * m1ddc に相当する外部バイナリは要らない。dxva2.dll は Windows 標準で、
 * ControlMyMonitor などのツールも同じ API を使っている。
 * No external binary like m1ddc is needed. dxva2.dll ships with Windows, and tools
 * such as ControlMyMonitor use the same API.
 *
 * 呼ぶ順序:
 *   EnumDisplayMonitors                     -> HMONITOR (論理的な表示面) の一覧
 *   GetNumberOfPhysicalMonitorsFromHMONITOR
 *   GetPhysicalMonitorsFromHMONITOR         -> 物理モニタのハンドルと説明文字列
 *   GetVCPFeatureAndVCPFeatureReply / SetVCPFeature
 *   DestroyPhysicalMonitors                 -> 解放
 * Call order:
 *   EnumDisplayMonitors                     -> list of HMONITORs (logical display surfaces)
 *   GetNumberOfPhysicalMonitorsFromHMONITOR
 *   GetPhysicalMonitorsFromHMONITOR         -> physical monitor handles and description strings
 *   GetVCPFeatureAndVCPFeatureReply / SetVCPFeature
 *   DestroyPhysicalMonitors                 -> release
 *
 * 複製表示にしていると 1 つの HMONITOR の下に複数の物理モニタがぶら下がるので、
 * HMONITOR ではなく物理モニタを 1 台として数える。
 * In duplicate (mirror) mode several physical monitors hang off one HMONITOR, so each
 * physical monitor, not each HMONITOR, counts as one display.
 *
 * 実測メモ (DELL U3223QE / Windows 11):
 *   - 1 回の VCP 読み取りが約 55ms。m1ddc と違いゴミ値 110 は返らない。
 *   - VCP 0x60 の応答は 0x1111 のように上位バイトにも同じ値が乗る。値は下位バイト。
 *   - capabilities 文字列を読めるので、対応入力を実機から確認できる (`ddc caps`)。
 * Measurement notes (DELL U3223QE / Windows 11):
 *   - One VCP read takes about 55ms. Unlike m1ddc, the garbage value 110 never appears.
 *   - The VCP 0x60 reply carries the same value in the high byte too, e.g. 0x1111. The value is the low byte.
 *   - The capabilities string is readable, so supported inputs can be checked on the device (`ddc caps`).
 */

import { dlopen, FFIType, JSCallback, ptr } from "bun:ffi";

import {
  DdcError,
  isContinuous,
  type DdcBackend,
  type DisplayInfo,
  type VcpProperty,
  type VcpReading,
} from "./backend.ts";
import { isLgSidechannelInput, NvapiLgSidechannel } from "./nvapi.ts";

/** PHYSICAL_MONITOR { HANDLE hPhysicalMonitor; WCHAR szPhysicalMonitorDescription[128]; } */
const PHYSICAL_MONITOR_SIZE = 8 + 128 * 2;
const DESCRIPTION_OFFSET = 8;
const DESCRIPTION_CHARS = 128;
const MONITOR_INFO_EX_SIZE = 104;
const MONITOR_INFO_DEVICE_OFFSET = 40;
const DISPLAY_DEVICE_SIZE = 840;
const DISPLAY_DEVICE_STRING_OFFSET = 68;
const DISPLAY_DEVICE_ID_OFFSET = 328;

const VCP_CODE: Record<VcpProperty, number> = {
  // m1ddc の headers/i2c.h と同じ割り当て
  // Same assignments as m1ddc's headers/i2c.h.
  input: 0x60,
  luminance: 0x10,
  contrast: 0x12,
  volume: 0x62,
  mute: 0x8d,
  pbp: 0xe9,
  "pbp-input": 0xe8,
};

/**
 * DDC の応答は 16 bit (MH/ML) で返るが、ddc が読むプロパティの値はどれも下位 1 バイトに
 * 収まる。U3223QE は VCP 0x60 の応答の上位バイトにも同じ値を載せてくる (0x1111 = HDMI)
 * ので、下位バイトだけを採用して m1ddc 側の値と揃える。
 * DDC replies are 16-bit (MH/ML), but every property ddc reads fits in the low byte.
 * The U3223QE also puts the same value in the high byte of the VCP 0x60 reply (0x1111 = HDMI),
 * so only the low byte is used, matching the values from m1ddc.
 */
function lowByte(value: number): number {
  return value & 0xff;
}

interface PhysicalMonitor {
  info: DisplayInfo;
  handle: bigint;
  isLg: boolean;
}

function readWideString(buffer: Uint8Array, offset: number, chars: number): string {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const values: number[] = [];
  for (let i = 0; i < chars; i++) {
    const value = view.getUint16(offset + i * 2, true);
    if (value === 0) break;
    values.push(value);
  }
  return String.fromCharCode(...values);
}

function isLgMonitor(deviceId: string, deviceString: string): boolean {
  const value = `${deviceId} ${deviceString}`.toUpperCase();
  // GSM is LG Electronics' PNP monitor manufacturer id. Keep text checks as
  // a fallback for drivers that expose a friendly name but no PNP id.
  return /(?:^|\\)GSM[A-Z0-9]|LG ELECTRONICS|LG DISPLAY|\bLG\b/.test(value);
}

function symbols() {
  const user32 = dlopen("user32.dll", {
    EnumDisplayMonitors: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.function, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetMonitorInfoW: {
      args: [FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    EnumDisplayDevicesW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
  });

  const dxva2 = dlopen("dxva2.dll", {
    GetNumberOfPhysicalMonitorsFromHMONITOR: {
      args: [FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetPhysicalMonitorsFromHMONITOR: {
      args: [FFIType.u64, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    DestroyPhysicalMonitors: {
      args: [FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetVCPFeatureAndVCPFeatureReply: {
      args: [FFIType.u64, FFIType.u8, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    SetVCPFeature: {
      args: [FFIType.u64, FFIType.u8, FFIType.u32],
      returns: FFIType.i32,
    },
    GetCapabilitiesStringLength: {
      args: [FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    CapabilitiesRequestAndCapabilitiesReply: {
      args: [FFIType.u64, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
  });

  return { user32, dxva2 };
}

type Symbols = ReturnType<typeof symbols>;

export class Win32Backend implements DdcBackend {
  readonly name = "dxva2";
  // API 呼び出し自体が 1 回 50ms 前後かかり、その中で待ちが入る。
  // m1ddc ほど間隔を空けなくても応答は混ざらない
  // Each API call itself takes around 50ms and includes its own wait,
  // so responses don't get mixed up even without m1ddc's spacing.
  readonly minIntervalMs = 30;
  // 読み取りは概ね安定していて、2 回一致は普通 2 回で取れる
  // Reads are mostly stable; two matches usually take just two reads.
  readonly readAttempts = 6;
  // 自分自身の入力へ戻すと Windows がディスプレイを認識し直す。実測で応答が戻るまで
  // 10 秒前後かかることがあり、macOS 側より大幅に長い (docs/ddc-findings.md 7 節)
  // Switching back to this machine's own input makes Windows re-detect the display. Measured,
  // responses can take around 10 seconds to return, far longer than on macOS (docs/ddc-findings.md §7).
  readonly verifyWindowMs = 20_000;
  readonly readFailureHint =
    "Check that DDC/CI is enabled in the monitor's on-screen menu, " +
    "and that no other app (Dell Display Manager, Monitorian, ...) is talking to it.";

  #lib: Symbols | null = null;
  /**
   * GetPhysicalMonitorsFromHMONITOR に渡したバッファ。解放に同じものが要る
   * Buffers passed to GetPhysicalMonitorsFromHMONITOR; the same ones are needed to release them.
   */
  #blocks: { count: number; buffer: Uint8Array }[] = [];
  #monitors: PhysicalMonitor[] | null = null;
  #lgSidechannel: NvapiLgSidechannel | null = null;

  #symbols(): Symbols {
    if (this.#lib) return this.#lib;
    try {
      this.#lib = symbols();
    } catch (err) {
      throw new Error(
        `Could not load the Windows monitor configuration API (dxva2.dll): ${String(err)}`,
      );
    }
    return this.#lib;
  }

  /**
   * EnumDisplayMonitors で HMONITOR を集める
   * Collects HMONITORs with EnumDisplayMonitors.
   */
  #hmonitors(): bigint[] {
    const { user32 } = this.#symbols();
    const found: bigint[] = [];
    const callback = new JSCallback(
      (hmonitor: bigint) => {
        found.push(hmonitor);
        return 1;
      },
      {
        args: [FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
        returns: FFIType.i32,
      },
    );
    try {
      const ok = user32.symbols.EnumDisplayMonitors(null, null, callback.ptr, null);
      if (!ok) throw new DdcError("EnumDisplayMonitors failed", "user32!EnumDisplayMonitors");
    } finally {
      callback.close();
    }
    return found;
  }

  #identity(hmonitor: bigint): { brand?: string; isLg: boolean } {
    const { user32 } = this.#symbols();
    const monitorInfo = new Uint8Array(MONITOR_INFO_EX_SIZE);
    new DataView(monitorInfo.buffer).setUint32(0, MONITOR_INFO_EX_SIZE, true);
    if (!user32.symbols.GetMonitorInfoW(hmonitor, ptr(monitorInfo))) {
      return { isLg: false };
    }

    const displayDevice = new Uint8Array(DISPLAY_DEVICE_SIZE);
    new DataView(displayDevice.buffer).setUint32(0, DISPLAY_DEVICE_SIZE, true);
    const ok = user32.symbols.EnumDisplayDevicesW(
      ptr(monitorInfo, MONITOR_INFO_DEVICE_OFFSET),
      0,
      ptr(displayDevice),
      0,
    );
    if (!ok) return { isLg: false };

    const deviceId = readWideString(displayDevice, DISPLAY_DEVICE_ID_OFFSET, 128);
    const deviceString = readWideString(displayDevice, DISPLAY_DEVICE_STRING_OFFSET, 128);
    const isLg = isLgMonitor(deviceId, deviceString);
    return { brand: isLg ? "LG" : undefined, isLg };
  }

  #release(): void {
    if (this.#blocks.length === 0) return;
    const { dxva2 } = this.#symbols();
    for (const block of this.#blocks) {
      dxva2.symbols.DestroyPhysicalMonitors(block.count, ptr(block.buffer));
    }
    this.#blocks = [];
    this.#monitors = null;
  }

  /**
   * 物理モニタを開き直す。
   *
   * 自分自身の入力へ戻した直後は Windows がディスプレイを認識し直し、掴んだままの
   * ハンドルが無効になりうる。listDisplays() が呼ばれるたびに開き直すことで、
   * 1 プロセスが長く生きても古いハンドルを持ち越さないようにしている。
   * Re-opens the physical monitors.
   *
   * Right after switching back to this machine's own input, Windows re-detects the display
   * and handles we still hold may become invalid. Re-opening on every listDisplays() call
   * keeps a long-lived process from carrying stale handles.
   */
  #enumerate(): PhysicalMonitor[] {
    const { dxva2 } = this.#symbols();
    this.#release();

    const monitors: PhysicalMonitor[] = [];
    const countBuf = new Uint32Array(1);

    for (const hmonitor of this.#hmonitors()) {
      if (!dxva2.symbols.GetNumberOfPhysicalMonitorsFromHMONITOR(hmonitor, ptr(countBuf))) {
        // DDC/CI を持たない表示面 (リモートデスクトップなど) はここで落ちる。飛ばす
        // Display surfaces without DDC/CI (Remote Desktop etc.) fail here. Skip them.
        continue;
      }
      const count = countBuf[0] ?? 0;
      if (count === 0) continue;

      const buffer = new Uint8Array(PHYSICAL_MONITOR_SIZE * count);
      if (!dxva2.symbols.GetPhysicalMonitorsFromHMONITOR(hmonitor, count, ptr(buffer))) continue;
      this.#blocks.push({ count, buffer });

      const view = new DataView(buffer.buffer);
      const identity = this.#identity(hmonitor);
      for (let i = 0; i < count; i++) {
        const base = i * PHYSICAL_MONITOR_SIZE;
        const chars: number[] = [];
        for (let c = 0; c < DESCRIPTION_CHARS; c++) {
          const ch = view.getUint16(base + DESCRIPTION_OFFSET + c * 2, true);
          if (ch === 0) break;
          chars.push(ch);
        }
        monitors.push({
          handle: view.getBigUint64(base, true),
          info: {
            index: monitors.length + 1,
            name: String.fromCharCode(...chars),
            id: String(monitors.length + 1),
            brand: identity.brand,
          },
          isLg: identity.isLg,
        });
      }
    }

    this.#monitors = monitors;
    return monitors;
  }

  /**
   * id は列挙順の番号なので、**ここで勝手に列挙し直してはいけない。**
   * モニタが 1 台抜けると番号が繰り上がり、同じ id が別のモニタを指してしまう。
   * 列挙のやり直しは listDisplays() 経由でのみ行い、呼び出し側 (resolveDisplay) に
   * 名前から引き直させる。
   * The id is an enumeration-order number, so **never re-enumerate on your own here.**
   * If one monitor is unplugged the numbers shift up and the same id points at a different
   * monitor. Re-enumerate only via listDisplays(), and let the caller (resolveDisplay)
   * look the display up again by name.
   */
  #monitor(id: string): PhysicalMonitor {
    const monitors = this.#monitors ?? this.#enumerate();
    const found = monitors.find((m) => m.info.id === id);
    if (found) return found;
    throw new Error(`Display "${id}" is no longer connected.`);
  }

  async listDisplays(): Promise<DisplayInfo[]> {
    return this.#enumerate().map((m) => m.info);
  }

  async get(id: string, property: VcpProperty): Promise<VcpReading> {
    const { dxva2 } = this.#symbols();
    const monitor = this.#monitor(id);
    const type = new Uint32Array(1);
    const current = new Uint32Array(1);
    const max = new Uint32Array(1);

    const ok = dxva2.symbols.GetVCPFeatureAndVCPFeatureReply(
      monitor.handle,
      VCP_CODE[property],
      ptr(type),
      ptr(current),
      ptr(max),
    );
    if (!ok) {
      throw new DdcError(
        `The display did not answer a read of ${property}`,
        `dxva2!GetVCPFeatureAndVCPFeatureReply(0x${VCP_CODE[property].toString(16)})`,
      );
    }
    return {
      value: lowByte(current[0] ?? 0),
      max: isContinuous(property) ? lowByte(max[0] ?? 0) : null,
    };
  }

  async set(id: string, property: VcpProperty, value: number): Promise<number> {
    const monitor = this.#monitor(id);
    if (property === "input" && monitor.isLg && isLgSidechannelInput(value)) {
      try {
        this.#lgSidechannel ??= new NvapiLgSidechannel();
        this.#lgSidechannel.writeInput(value);
        return value;
      } catch (err) {
        throw new DdcError(
          `Could not send LG side-channel input value ${value}`,
          `nvapi!I2CWrite(VCP 0xF4, value 0x${value.toString(16)}, source 0x50): ${String(err)}`,
        );
      }
    }

    const { dxva2 } = this.#symbols();
    const ok = dxva2.symbols.SetVCPFeature(monitor.handle, VCP_CODE[property], value);
    if (!ok) {
      throw new DdcError(
        `The display rejected setting ${property} to ${value}`,
        `dxva2!SetVCPFeature(0x${VCP_CODE[property].toString(16)}, ${value})`,
      );
    }
    // SetVCPFeature は成否しか返さないので、要求値をそのまま返す
    // SetVCPFeature only reports success or failure, so return the requested value as is.
    return value;
  }

  async capabilities(id: string): Promise<string | null> {
    const { dxva2 } = this.#symbols();
    const monitor = this.#monitor(id);
    const lengthBuf = new Uint32Array(1);
    if (!dxva2.symbols.GetCapabilitiesStringLength(monitor.handle, ptr(lengthBuf))) return null;

    const length = lengthBuf[0] ?? 0;
    if (length === 0) return null;

    // 長さには終端の NUL が含まれる。返るのは ASCII
    // The length includes the terminating NUL. The content is ASCII.
    const buffer = new Uint8Array(length);
    if (!dxva2.symbols.CapabilitiesRequestAndCapabilitiesReply(monitor.handle, ptr(buffer), length))
      return null;

    const end = buffer.indexOf(0);
    return new TextDecoder().decode(end === -1 ? buffer : buffer.subarray(0, end));
  }

  isPlausible(reading: VcpReading, property: VcpProperty): boolean {
    const { value, max } = reading;
    if (!Number.isInteger(value)) return false;
    if (value < 0 || value > 255) return false;
    // 連続値なら最大値を超えたものは捨てられる。
    // 入力ソースのような非連続値の max は意味を持たないので見ない
    // For continuous properties, values above max can be discarded.
    // max is meaningless for non-continuous properties like input source, so it is ignored.
    if (isContinuous(property) && max !== null && max > 0 && value > max) return false;
    return true;
  }

  close(): void {
    this.#lgSidechannel?.close();
    this.#lgSidechannel = null;
    this.#release();
  }
}
