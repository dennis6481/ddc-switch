/**
 * DDC/CI の呼び出し口。プラットフォーム差は src/backends/ が吸収する。
 * Entry point for DDC/CI calls. Platform differences are absorbed by src/backends/.
 *
 * このクラスの仕事は 3 つだけ:
 *   1. 全 DDC コマンドを 1 本のキューに直列化する (DDC は I2C の上なので多重化できない)
 *   2. 読み取りを「同じ値が 2 回返る」まで繰り返して安定値を採る
 *   3. バックエンドが「ありえない」と判断した読み値を捨てる
 * This class has only three jobs:
 *   1. Serialize every DDC command into a single queue (DDC runs over I2C and cannot be multiplexed)
 *   2. Repeat reads until the same value comes back twice, and take that as the stable value
 *   3. Discard readings the backend judges impossible
 *
 * 新しい VCP 操作を足すときは必ずここを経由させること。バックエンドを直接叩くと
 * 上の補正が効かず、macOS では 45% の確率で嘘の値を掴む (docs/ddc-findings.md)。
 * New VCP operations must always go through here. Calling a backend directly bypasses
 * the corrections above, and on macOS you get a bogus value 45% of the time (docs/ddc-findings.md).
 */

import { M1ddcBackend } from "./backends/m1ddc.ts";
import { Win32Backend } from "./backends/win32.ts";
import { DdcError, type DdcBackend, type DisplayInfo, type VcpProperty } from "./backends/backend.ts";

export { DdcError };
export type { DisplayInfo, VcpProperty };

export interface DdcOptions {
  /**
   * DDC コマンド同士の最小間隔 (ms)。既定はバックエンドごとの実測値
   * Minimum interval between DDC commands (ms). Defaults to each backend's measured value.
   */
  minIntervalMs?: number;
  /**
   * 安定した読み値を得るための最大読み取り回数
   * Maximum number of reads used to obtain a stable value.
   */
  readAttempts?: number;
}

/**
 * 実行中のプラットフォーム向けのバックエンドを組み立てる。
 * Builds the backend for the running platform.
 */
export function createBackend(m1ddcPath: string | null = null): DdcBackend {
  switch (process.platform) {
    case "darwin":
      return new M1ddcBackend(m1ddcPath);
    case "win32":
      return new Win32Backend();
    default:
      throw new Error(
        `ddc supports macOS and Windows; this is ${process.platform}. ` +
          "On Linux, ddcutil covers the same ground.",
      );
  }
}

export class Ddc {
  #backend: DdcBackend;
  #minInterval: number;
  #readAttempts: number;

  /**
   * DDC/CI は I2C の上に乗っていて多重化できないので、全コマンドを 1 本に直列化する
   * DDC/CI runs over I2C and cannot be multiplexed, so every command is serialized into one queue.
   */
  #queue: Promise<unknown> = Promise.resolve();
  #lastRunAt = 0;

  constructor(backend: DdcBackend, options: DdcOptions = {}) {
    this.#backend = backend;
    this.#minInterval = options.minIntervalMs ?? backend.minIntervalMs;
    this.#readAttempts = options.readAttempts ?? backend.readAttempts;
  }

  get backendName(): string {
    return this.#backend.name;
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      const wait = this.#minInterval - (performance.now() - this.#lastRunAt);
      if (wait > 0) await Bun.sleep(wait);
      try {
        return await task();
      } finally {
        this.#lastRunAt = performance.now();
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  listDisplays(): Promise<DisplayInfo[]> {
    return this.#serialize(() => this.#backend.listDisplays());
  }

  capabilities(id: string): Promise<string | null> {
    return this.#serialize(() => this.#backend.capabilities(id));
  }

  /**
   * 対象ディスプレイを解決する。バックエンド固有の ID / インデックス番号 /
   * 名前の部分一致 (大文字小文字無視) を受け付ける。毎回一覧を引き直すので、
   * 抜き差しで ID が変わっても追従する。
   * Resolves the target display. Accepts a backend-specific ID, an index number, or a
   * case-insensitive partial name match. The list is re-fetched every time, so it keeps
   * up even if IDs change after a replug.
   */
  async resolveDisplay(query: string): Promise<DisplayInfo> {
    const displays = await this.listDisplays();
    if (displays.length === 0) {
      throw new Error("No DDC-controllable display found.");
    }

    const byId = displays.find((d) => d.id.toLowerCase() === query.toLowerCase());
    if (byId) return byId;

    if (/^\d+$/.test(query)) {
      const byIndex = displays.find((d) => d.index === Number(query));
      if (byIndex) return byIndex;
    }

    const needle = query.toLowerCase();
    const byName = displays.filter((d) => d.name.toLowerCase().includes(needle));
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) {
      throw new Error(
        `"${query}" matches multiple displays: ${byName.map((d) => d.name).join(", ")}`,
      );
    }

    const known = displays.map((d) => `[${d.index}] ${d.name || "(unnamed)"}`).join(", ");
    throw new Error(`No display matches "${query}". Detected: ${known}`);
  }

  /**
   * VCP 値を読む。
   * Reads a VCP value.
   *
   * DDC の read は取りこぼしがある。バックエンドが「ありえない」と判断した値を捨てた上で、
   * 「同じ値が 2 回続けて返る」まで読み直して安定値を採用する。
   * DDC reads are lossy. After discarding values the backend judges impossible, it re-reads
   * until the same value comes back twice in a row and adopts that as the stable value.
   *
   * 読み取り自体が失敗した場合も (Windows の GetVCPFeature... が false を返す、
   * m1ddc が非ゼロ終了する) 一時的なものとして扱い、同じ回数だけ読み直す。
   * モニタがスリープから起きる途中や入力切替の直後はここに落ちる。
   * A failed read (Windows GetVCPFeature... returns false, m1ddc exits non-zero) is also
   * treated as transient and retried within the same attempt budget.
   * This path is hit while the monitor is waking from sleep or right after an input switch.
   */
  async #get(id: string, property: VcpProperty): Promise<number> {
    let previous: number | null = null;
    let last = "none";

    for (let attempt = 0; attempt < this.#readAttempts; attempt++) {
      let reading;
      try {
        reading = await this.#serialize(() => this.#backend.get(id, property));
      } catch (err) {
        // 「情報なし」として読み飛ばす。全部失敗したときだけ最後の理由を報告する
        // Skip it as "no information". Only report the last reason if every attempt fails.
        last = err instanceof Error ? err.message : String(err);
        continue;
      }

      last = String(reading.value);
      if (!this.#backend.isPlausible(reading, property)) {
        // ゴミも「情報なし」として読み飛ばす。ここで previous を捨ててしまうと、
        // 真値とゴミが交互に返るパターン (27, 110, 27, ...) で永遠に一致しない。
        // Garbage is also skipped as "no information". Discarding `previous` here would mean
        // a pattern alternating real and garbage values (27, 110, 27, ...) never matches.
        continue;
      }
      if (previous === reading.value) return reading.value;
      previous = reading.value;
    }

    throw new Error(
      `Could not get a stable read of ${property} (last: ${last}). ` +
        this.#backend.readFailureHint,
    );
  }

  /**
   * 入力を切り替えた直後、読み戻しを諦めるまでの猶予 (ms)。
   * 実際に待つのは service 側 (ディスプレイの解決からやり直す必要があるため)。
   * Grace period (ms) after switching input before giving up on reading it back.
   * The actual waiting happens in service (it has to redo display resolution).
   */
  get verifyWindowMs(): number {
    return this.#backend.verifyWindowMs;
  }

  #set(id: string, property: VcpProperty, value: number): Promise<number> {
    return this.#serialize(() => this.#backend.set(id, property, value));
  }

  /**
   * 現在の入力ソース (VCP 0x60) を読む。
   * Reads the current input source (VCP 0x60).
   */
  getInput(id: string): Promise<number> {
    return this.#get(id, "input");
  }

  /**
   * 入力ソース (VCP 0x60) を切り替える。
   * Switches the input source (VCP 0x60).
   */
  setInput(id: string, value: number): Promise<number> {
    return this.#set(id, "input", value);
  }

  getLuminance(id: string): Promise<number> {
    return this.#get(id, "luminance");
  }

  setLuminance(id: string, value: number): Promise<number> {
    return this.#set(id, "luminance", value);
  }

  getContrast(id: string): Promise<number> {
    return this.#get(id, "contrast");
  }

  setContrast(id: string, value: number): Promise<number> {
    return this.#set(id, "contrast", value);
  }

  getVolume(id: string): Promise<number> {
    return this.#get(id, "volume");
  }

  setVolume(id: string, value: number): Promise<number> {
    return this.#set(id, "volume", value);
  }

  setMute(id: string, muted: boolean): Promise<number> {
    return this.#set(id, "mute", muted ? 1 : 2);
  }

  /**
   * PBP モード。U3223QE は off:0 / 50-50:36 などに対応。
   * PBP mode. The U3223QE supports off:0, 50-50:36, etc.
   */
  setPbp(id: string, mode: number): Promise<number> {
    return this.#set(id, "pbp", mode);
  }

  setPbpInput(id: string, value: number): Promise<number> {
    return this.#set(id, "pbp-input", value);
  }

  close(): void {
    this.#backend.close();
  }
}
