//
// Modified by Rui Ma on 25 Sep. 2026
//
import { Ddc, createBackend, type DisplayInfo } from "./ddc.ts";
import {
  CONFIG_PATH,
  DEFAULT_INPUTS,
  LG_MAC_INPUTS,
  LG_WINDOWS_INPUTS,
  isUnconfiguredDisplay,
  loadState,
  saveConfig,
  saveState,
  type Config,
} from "./config.ts";

export interface InputState {
  value: number;
  /**
   * config の inputs で この値に割り当てられている論理名 (複数可)
   * Logical names mapped to this value in config.inputs (may be several).
   */
  names: string[];
}

export interface Status {
  display: DisplayInfo;
  input: InputState;
  luminance: number | null;
  contrast: number | null;
  volume: number | null;
}

export interface SwitchResult {
  requested: string;
  target: InputState;
  previous: InputState;
  /**
   * 既にその入力だったため DDC を叩かなかった
   * DDC was not called because the display was already on that input.
   */
  noop: boolean;
  /**
   * 切替後に読み直した値。検証できなかった場合は null
   * Value read back after the switch; null if it could not be verified.
   */
  verified: number | null;
  display: DisplayInfo;
}

// LG private input commands are write-only from the point of view of the
// normal VCP 0x60 readback path. A standard readback must not be treated as
// proof that the private switch failed.
const LG_PRIVATE_INPUTS = new Set([
  ...Object.values(LG_WINDOWS_INPUTS),
  ...Object.values(LG_MAC_INPUTS),
  0x91,
  145,
  209,
]);

function sameInputs(a: Record<string, number>, b: Record<string, number>): boolean {
  const aEntries = Object.entries(a);
  const bEntries = Object.entries(b);
  return (
    aEntries.length === bEntries.length &&
    aEntries.every(([name, value]) => b[name] === value)
  );
}

/**
 * 入力切替まわりのドメインロジック。
 * 1 インスタンスが 1 つの Ddc (= 1 本のコマンドキュー) を持つので、
 * 同じインスタンスを使い回す限り DDC コマンドは直列化される。
 * Domain logic around input switching.
 * Each instance owns one Ddc (= one command queue), so DDC commands stay
 * serialized as long as the same instance is reused.
 */
export class MonitorService {
  #ddc: Ddc;

  constructor(private config: Config) {
    this.#ddc = new Ddc(createBackend(config.m1ddcPath));
  }

  /**
   * 論理名または数値文字列を VCP 0x60 の値に解決する。
   * Resolves a logical name or numeric string to a VCP 0x60 value.
   */
  resolveInput(target: string): number {
    const key = target.trim().toLowerCase();
    const mapped = this.config.inputs[key];
    if (typeof mapped === "number") return mapped;

    if (/^\d+$/.test(key)) return Number(key);
    if (/^0x[0-9a-f]+$/.test(key)) return Number.parseInt(key, 16);

    const known = Object.keys(this.config.inputs).join(", ");
    throw new Error(
      `Unknown input "${target}". Available names: ${known} (a raw VCP value also works)`,
    );
  }

  /**
   * VCP 値から論理名を逆引きする。
   * Looks up logical names from a VCP value.
   */
  namesFor(value: number): string[] {
    return Object.entries(this.config.inputs)
      .filter(([, v]) => v === value)
      .map(([name]) => name);
  }

  #inputState(value: number): InputState {
    return { value, names: this.namesFor(value) };
  }

  /**
   * Resolve the configured display, discovering it only when the config still
   * contains the placeholder. Auto-selection is safe only when exactly one
   * DDC-controllable display is visible.
   */
  async display(): Promise<DisplayInfo> {
    if (!isUnconfiguredDisplay(this.config.display)) {
      return this.#ddc.resolveDisplay(this.config.display);
    }

    const displays = await this.#ddc.listDisplays();
    if (displays.length === 0) {
      throw new Error(
        `No DDC-controllable display found. Connect a display, then set "display" in ${CONFIG_PATH}.`,
      );
    }

    if (displays.length > 1) {
      const choices = displays
        .map((display) => `  [${display.index}] ${display.name || "(unnamed)"} (${display.id})`)
        .join("\n");
      throw new Error(
        `Multiple DDC-controllable displays found. Set "display" in ${CONFIG_PATH} to one of:\n${choices}`,
      );
    }

    const selected = displays[0]!;
    // config.default.json is intentionally generic. On first discovery, use
    // platform-specific LG values only when the user has not customized inputs.
    if (selected.brand === "LG" && sameInputs(this.config.inputs, DEFAULT_INPUTS)) {
      this.config.inputs =
        process.platform === "darwin" ? { ...LG_MAC_INPUTS } : { ...LG_WINDOWS_INPUTS };
    }
    this.config.display = selected.name || selected.id;
    await saveConfig(this.config);
    return selected;
  }

  listDisplays() {
    return this.#ddc.listDisplays();
  }

  async status(): Promise<Status> {
    const display = await this.display();
    const input = await this.#ddc.getInput(display.id);
    // 同じプロパティを連続で読む方が安定するので、並行にせず 1 つずつ読む。
    // 輝度などは機種やタイミングによって読めないことがあるが、失敗しても status 全体は返す。
    // Reading the same property back-to-back is more stable, so read one at a time, not in parallel.
    // Luminance etc. may be unreadable depending on model or timing; status is still returned if they fail.
    const luminance = await this.#ddc.getLuminance(display.id).catch(() => null);
    const contrast = await this.#ddc.getContrast(display.id).catch(() => null);
    const volume = await this.#ddc.getVolume(display.id).catch(() => null);
    return { display, input: this.#inputState(input), luminance, contrast, volume };
  }

  async switchInput(target: string): Promise<SwitchResult> {
    const value = this.resolveInput(target);
    const display = await this.display();
    const current = await this.#ddc.getInput(display.id);

    if (current === value) {
      return {
        requested: target,
        target: this.#inputState(value),
        previous: this.#inputState(current),
        noop: true,
        verified: current,
        display,
      };
    }

    await this.#ddc.setInput(display.id, value);
    await saveState({ lastInput: target, lastInputAt: new Date().toISOString() });

    // 切替直後はモニタ側の応答が落ち着かない。特にこのマシン自身が繋がっている入力へ
    // 戻したときは、リンクの再確立中で読み取りに失敗する時間帯がある。
    // まず一息置いてから、バックエンドごとの猶予いっぱいまで読み直す。
    // The monitor's responses are unsettled right after a switch. Especially when switching back
    // to the input this machine is connected to, there is a window where reads fail while the
    // link is re-established. Pause first, then keep re-reading up to the backend's grace period.
    await Bun.sleep(1500);
    const verified = LG_PRIVATE_INPUTS.has(value) ? null : await this.#verifySwitch();

    return {
      requested: target,
      target: this.#inputState(value),
      previous: this.#inputState(current),
      noop: false,
      verified,
      display,
    };
  }

  /**
   * 切替後の読み戻し。
   *
   * 切替直後はモニタが応答しない時間帯があり、その長さは環境で違う
   * (自分自身の入力へ戻した Windows では 10 秒前後)。猶予いっぱいまで読み直し、
   * それでも読めなければ null を返す。切替自体は成功していることが多いので、
   * ここで失敗しても例外にはしない。
   *
   * 毎回 display() から引き直しているのは、Windows ではこの間にディスプレイが
   * 一度 OS から消えて出てくることがあり、掴んだままのハンドルが無効になるため。
   *
   * Read-back after a switch.
   *
   * Right after a switch there is a window where the monitor does not respond, and its length
   * varies by environment (around 10 seconds on Windows when switching back to its own input).
   * Re-read for the full grace period and return null if it still can't be read. The switch
   * itself has usually succeeded, so a failure here does not throw.
   *
   * display() is re-resolved every time because on Windows the display may briefly disappear
   * from the OS and reappear during this window, invalidating any handle we still hold.
   */
  async #verifySwitch(): Promise<number | null> {
    const deadline = performance.now() + this.#ddc.verifyWindowMs;
    for (;;) {
      try {
        const display = await this.display();
        return await this.#ddc.getInput(display.id);
      } catch {
        if (performance.now() >= deadline) return null;
        await Bun.sleep(500);
      }
    }
  }

  /**
   * 現在の入力を、指定した2つの論理名の間で往復させる。
   * Toggles the current input between the two given logical names.
   */
  async toggleInput(a: string, b: string): Promise<SwitchResult> {
    const valueA = this.resolveInput(a);
    const valueB = this.resolveInput(b);
    const display = await this.display();
    const current = await this.#ddc.getInput(display.id);
    let effectiveCurrent = current;

    // After an LG side-channel switch, VCP 0x60 continues to report the old
    // standard input. Prefer the persisted last target when the readback is
    // not one of the two inputs being toggled.
    if (current !== valueA && current !== valueB) {
      const state = await loadState();
      if (state.lastInput !== null) {
        try {
          const last = this.resolveInput(state.lastInput);
          if (last === valueA || last === valueB) effectiveCurrent = last;
        } catch {
          // Ignore stale state and use the standard readback.
        }
      }
    }

    return this.switchInput(effectiveCurrent === valueA ? b : a);
  }

  async setLuminance(value: number): Promise<number> {
    const display = await this.display();
    return this.#ddc.setLuminance(display.id, value);
  }

  async setContrast(value: number): Promise<number> {
    const display = await this.display();
    return this.#ddc.setContrast(display.id, value);
  }

  async setVolume(value: number): Promise<number> {
    const display = await this.display();
    return this.#ddc.setVolume(display.id, value);
  }

  async setMute(muted: boolean): Promise<number> {
    const display = await this.display();
    return this.#ddc.setMute(display.id, muted);
  }

  async setPbp(mode: number, secondInput?: string): Promise<{ mode: number; secondInput?: number }> {
    const display = await this.display();
    await this.#ddc.setPbp(display.id, mode);
    if (secondInput === undefined) return { mode };
    const value = this.resolveInput(secondInput);
    await this.#ddc.setPbpInput(display.id, value);
    return { mode, secondInput: value };
  }

  inputNames(): Record<string, number> {
    return { ...this.config.inputs };
  }

  /**
   * MCCS の capabilities 文字列と、そこから読み取った VCP 0x60 の対応値。
   * 新しいモニタの config.inputs を書くときの種になる。
   * 読めないバックエンド (macOS の m1ddc) では raw が null になる。
   * The MCCS capabilities string and the VCP 0x60 values parsed from it.
   * A starting point when writing config.inputs for a new monitor.
   * On backends that cannot read it (m1ddc on macOS), raw is null.
   */
  async capabilities(): Promise<{ display: DisplayInfo; raw: string | null; inputs: number[] }> {
    const display = await this.display();
    const raw = await this.#ddc.capabilities(display.id);
    return { display, raw, inputs: raw ? parseInputCodes(raw) : [] };
  }

  /**
   * 掴んだリソースを解放する。
   * Releases held resources.
   */
  close(): void {
    this.#ddc.close();
  }
}

/**
 * capabilities 文字列から VCP 0x60 が取りうる値を抜き出す。
 * 例: "...vcp(02 04 ... 60(1B 0F 11 ) AA(01 02 04 )...)" -> [27, 15, 17]
 * Extracts the possible VCP 0x60 values from a capabilities string.
 * e.g. "...vcp(02 04 ... 60(1B 0F 11 ) AA(01 02 04 )...)" -> [27, 15, 17]
 */
export function parseInputCodes(capabilities: string): number[] {
  const m = /(?:^|[\s(])60\(([0-9A-Fa-f\s]*)\)/.exec(capabilities);
  if (!m) return [];
  return (m[1] ?? "")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .map((token) => Number.parseInt(token, 16))
    .filter((value) => Number.isInteger(value));
}
