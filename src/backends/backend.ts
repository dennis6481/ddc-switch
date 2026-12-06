/**
 * DDC/CI をどう叩くかのプラットフォーム差を吸収する層。
 * The layer that absorbs platform differences in how DDC/CI is driven.
 *
 * ここより上 (src/ddc.ts) は「直列化・リトライ・ゴミ値の除去」だけを見る。
 * ここより下 (m1ddc.ts / win32.ts) は「1 回の read/write」だけを見る。
 * Above this (src/ddc.ts) only cares about serialization, retries and discarding garbage values.
 * Below this (m1ddc.ts / win32.ts) only cares about a single read/write.
 *
 * 実装:
 *   macOS   m1ddc を spawn する      -> m1ddc.ts
 *   Windows dxva2.dll を bun:ffi で叩く -> win32.ts
 * Implementations:
 *   macOS   spawn m1ddc                  -> m1ddc.ts
 *   Windows call dxva2.dll via bun:ffi   -> win32.ts
 */

export interface DisplayInfo {
  /**
   * 表示用の通し番号 (1 始まり)
   * Sequential number for display purposes (1-based).
   */
  index: number;
  name: string;
  /** Manufacturer detected from PNP/EDID on Windows; undefined if unavailable. */
  brand?: string;
  /**
   * バックエンド内で 1 台を特定する不透明な文字列。
   * macOS は m1ddc の UUID、Windows は物理モニタの列挙順。
   * 中身に依存してよいのはバックエンド自身だけ。
   * An opaque string that identifies one display within the backend.
   * On macOS it is m1ddc's UUID; on Windows, the physical monitor's enumeration order.
   * Only the backend itself may depend on its contents.
   */
  id: string;
}

/**
 * ddc が扱う VCP プロパティ。値はバックエンドがコードに落とす
 * VCP properties handled by ddc. Each backend maps them to VCP codes.
 */
export type VcpProperty =
  | "input"
  | "luminance"
  | "contrast"
  | "volume"
  | "mute"
  | "pbp"
  | "pbp-input";

export interface VcpReading {
  value: number;
  /**
   * 連続値プロパティの最大値。取れないバックエンドは null
   * Maximum value of a continuous property; null for backends that cannot read it.
   */
  max: number | null;
}

export class DdcError extends Error {
  constructor(
    message: string,
    /**
     * 何をしようとして失敗したか (m1ddc のコマンド行、Win32 API 名など)
     * What was being attempted when it failed (m1ddc command line, Win32 API name, etc.).
     */
    readonly detail: string,
  ) {
    super(message);
    this.name = "DdcError";
  }
}

export interface DdcBackend {
  /**
   * エラーメッセージに出す名前
   * Name shown in error messages.
   */
  readonly name: string;

  /**
   * DDC コマンド同士の最小間隔 (ms)。短すぎると応答が混ざる
   * Minimum interval between DDC commands (ms). Too short and responses get mixed up.
   */
  readonly minIntervalMs: number;

  /**
   * 安定した読み値を得るための最大読み取り回数
   * Maximum number of reads used to obtain a stable value.
   */
  readonly readAttempts: number;

  /**
   * 入力を切り替えてから読み戻しを諦めるまでの猶予 (ms)。
   * 切替直後はリンクの再確立中でモニタが応答しない時間帯があり、その長さが環境で違う。
   * Grace period (ms) after switching input before giving up on reading it back.
   * Right after a switch the monitor may not respond while the link is re-established,
   * and how long that lasts varies by environment.
   */
  readonly verifyWindowMs: number;

  /**
   * 読み取りが安定しなかったときにエラーへ添える、バックエンド固有の助言
   * Backend-specific advice appended to the error when reads do not stabilize.
   */
  readonly readFailureHint: string;

  listDisplays(): Promise<DisplayInfo[]>;

  get(id: string, property: VcpProperty): Promise<VcpReading>;

  /**
   * 設定した値を返す。エコーバックを読めないバックエンドは要求値をそのまま返す
   * Returns the value that was set. Backends that cannot read the echo return the requested value as is.
   */
  set(id: string, property: VcpProperty, value: number): Promise<number>;

  /**
   * MCCS の capabilities 文字列。取れないバックエンドは null
   * MCCS capabilities string; null for backends that cannot read it.
   */
  capabilities(id: string): Promise<string | null>;

  /**
   * 読み値が明らかにおかしくないか判定する。
   * どう壊れるかはバックエンド固有 (m1ddc の 110、Win32 の max 超過) なのでここに置く。
   * Decides whether a reading is obviously broken.
   * How readings break is backend-specific (110 on m1ddc, exceeding max on Win32), so it lives here.
   */
  isPlausible(reading: VcpReading, property: VcpProperty): boolean;

  /**
   * 掴んだリソースを解放する。プロセス終了時に呼ばれる
   * Releases held resources. Called when the process exits.
   */
  close(): void;
}

/**
 * 連続値プロパティ (0..max の目盛りを持つもの) かどうか
 * Whether the property is continuous (has a 0..max scale).
 */
export function isContinuous(property: VcpProperty): boolean {
  return property === "luminance" || property === "contrast" || property === "volume";
}
