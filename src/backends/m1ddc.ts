/**
 * macOS バックエンド。[m1ddc](https://github.com/waydabber/m1ddc) を spawn する。
 * macOS backend. Spawns [m1ddc](https://github.com/waydabber/m1ddc).
 *
 * m1ddc は Apple Silicon の IOAVService 経由で DDC/CI を叩く。USB-C (DisplayPort
 * Alt Mode) で接続されたディスプレイが対象で、M1/M2 の内蔵 HDMI ポート経由の
 * ディスプレイは制御できない。
 * m1ddc drives DDC/CI through Apple Silicon's IOAVService. It targets displays connected
 * over USB-C (DisplayPort Alt Mode); displays on the M1/M2 built-in HDMI port cannot be controlled.
 *
 * 実測メモ (DELL U3223QE / M3 Pro):
 *   - 入力を HDMI に切り替えた後も USB-C 側の DDC は生きたままで、Mac 側から
 *     USB-C へ復帰させられる。外部ハードなしで往復できる。
 *   - `get input` は m1ddc の help に載っていないが動作し、VCP 0x60 の現在値を返す。
 * Measurement notes (DELL U3223QE / M3 Pro):
 *   - After switching input to HDMI, DDC on the USB-C side stays alive, so the Mac can
 *     switch back to USB-C. Round trips work without extra hardware.
 *   - `get input` is not in m1ddc's help but works, returning the current VCP 0x60 value.
 */

import {
  DdcError,
  type DdcBackend,
  type DisplayInfo,
  type VcpProperty,
  type VcpReading,
} from "./backend.ts";

const DISPLAY_LINE = /^\[(\d+)\]\s+(.*?)\s+\(([0-9A-Fa-f-]{36})\)\s*$/;

// m1ddc does not expose a separate manufacturer field in the basic list
// output, so use the product name for the conservative LG detection needed by
// the input-alt command.
function isLgName(name: string): boolean {
  return /\bLG\b/i.test(name);
}

// These are the alternate input values documented by m1ddc for some LG
// displays. Other values continue through the normal `input` command.
const LG_INPUT_ALT_VALUES = new Set([144, 145, 208, 209, 210]);

/**
 * m1ddc の読み取りが失敗したときに返ってくるゴミ値。
 *
 * U3223QE で計測したところ、どのプロパティを読んでも約 45% の確率でこの値が返る。
 * 0x6E は DDC/CI の応答フレームの宛先アドレスそのもので、応答の解釈に失敗して
 * 先頭バイトを値として拾っていると考えられる。実際 `max luminance` が 100 を返す
 * モニタで `get luminance` が 110 を返すので、正当な値ではありえない。
 * 読み取り間隔を 600ms まで延ばしても発生率は変わらなかったため、待つのではなく
 * 「この値が来たら読み直す」で対処する。
 *
 * Windows の dxva2 経由では同じモニタでもこの現象は起きないので、m1ddc か
 * IOAVService 側の問題と見ている (docs/ddc-findings.md)。
 *
 * Garbage value returned when an m1ddc read fails.
 *
 * Measured on a U3223QE, this value comes back about 45% of the time no matter which
 * property is read. 0x6E is the destination address of the DDC/CI reply frame itself, so
 * presumably the reply is misparsed and its first byte picked up as the value. Indeed,
 * `get luminance` returns 110 on a monitor whose `max luminance` is 100, so it can never be valid.
 * Stretching the read interval to 600ms did not change the rate, so instead of waiting
 * we handle it by re-reading whenever this value arrives.
 *
 * The same monitor never does this through dxva2 on Windows, so we consider it an issue
 * in m1ddc or IOAVService (docs/ddc-findings.md).
 */
const GARBAGE_VALUE = 0x6e; // = 110

/**
 * ddc のプロパティ名は m1ddc のサブコマンド名と一致しているのでそのまま渡せる
 * ddc's property names match m1ddc's subcommand names, so they can be passed through as is.
 */
const COMMAND: Record<VcpProperty, string> = {
  input: "input",
  luminance: "luminance",
  contrast: "contrast",
  volume: "volume",
  mute: "mute",
  pbp: "pbp",
  "pbp-input": "pbp-input",
};

export class M1ddcBackend implements DdcBackend {
  readonly name = "m1ddc";
  readonly minIntervalMs = 120;
  // 1 回の読み取りが約 55% でしか成功しないので、2 回一致を得るには余裕が要る
  // A single read succeeds only about 55% of the time, so getting two matches needs headroom.
  readonly readAttempts = 10;
  // USB-C 側のリンクは切替後も生きたままなので、応答が戻るのは速い
  // The USB-C link stays alive after a switch, so responses come back quickly.
  readonly verifyWindowMs = 5_000;
  readonly readFailureHint =
    "DDC reads through m1ddc fail about 45% of the time on this monitor; " +
    "retry, or check that no other app is talking to the display over DDC.";

  #bin: string | null;
  #resolved: string | null = null;
  #lgDisplayIds = new Set<string>();

  constructor(m1ddcPath: string | null = null) {
    this.#bin = m1ddcPath;
  }

  /**
   * m1ddc の実行パスを解決する。Homebrew の既定パスも探す。
   * Resolves the m1ddc executable path, also checking Homebrew's default locations.
   */
  async binary(): Promise<string> {
    if (this.#resolved) return this.#resolved;
    const candidates = [
      this.#bin,
      Bun.which("m1ddc"),
      "/opt/homebrew/bin/m1ddc",
      "/usr/local/bin/m1ddc",
    ].filter((p): p is string => typeof p === "string" && p.length > 0);

    for (const candidate of candidates) {
      if (await Bun.file(candidate).exists()) {
        this.#resolved = candidate;
        return candidate;
      }
    }
    throw new Error(
      "m1ddc not found. Install it with `brew install m1ddc`, " +
        "or set an absolute path in m1ddcPath in config.json.",
    );
  }

  async #run(args: string[]): Promise<string> {
    const bin = await this.binary();
    const proc = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      // m1ddc はエラーメッセージを stdout に出すことがあるので両方拾う
      // m1ddc sometimes prints errors to stdout, so capture both streams.
      const detail = (stderr.trim() || stdout.trim() || "(no output)").replace(/\s+/g, " ");
      throw new DdcError(detail, `${[bin, ...args].join(" ")} (exit ${exitCode})`);
    }
    return stdout.trim();
  }

  async listDisplays(): Promise<DisplayInfo[]> {
    const out = await this.#run(["display", "list"]);
    this.#lgDisplayIds.clear();
    const displays: DisplayInfo[] = [];
    for (const line of out.split("\n")) {
      const m = DISPLAY_LINE.exec(line.trim());
      if (!m) continue;
      const [, index, name, uuid] = m as unknown as [string, string, string, string];
      displays.push({
        index: Number(index),
        // 内蔵ディスプレイなどは名前が "(null)" で返ってくる
        // Built-in displays and the like come back with the name "(null)".
        name: name === "(null)" ? "" : name,
        brand: isLgName(name) ? "LG" : undefined,
        id: uuid,
      });
      if (isLgName(name)) this.#lgDisplayIds.add(uuid);
    }
    return displays;
  }

  async get(id: string, property: VcpProperty): Promise<VcpReading> {
    const raw = await this.#run(["display", id, "get", COMMAND[property]]);
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw new DdcError(`m1ddc returned "${raw}"`, `get ${property}`);
    }
    // m1ddc の `max` は別コマンドで、読むたびに DDC 往復が増える。
    // 妥当性の判定はゴミ値の除去で足りているので取りに行かない
    // m1ddc's `max` is a separate command and adds a DDC round trip per read.
    // Filtering the garbage value is enough for plausibility, so we don't fetch it.
    return { value, max: null };
  }

  async set(id: string, property: VcpProperty, value: number): Promise<number> {
    const command =
      property === "input" &&
      this.#lgDisplayIds.has(id) &&
      LG_INPUT_ALT_VALUES.has(value)
        ? "input-alt"
        : COMMAND[property];
    const out = await this.#run(["display", id, "set", command, String(value)]);
    const echoed = Number(out);
    return Number.isFinite(echoed) ? echoed : value;
  }

  /**
   * m1ddc は capabilities 文字列を読めない
   * m1ddc cannot read the capabilities string.
   */
  async capabilities(): Promise<string | null> {
    return null;
  }

  isPlausible(reading: VcpReading): boolean {
    const { value } = reading;
    if (!Number.isInteger(value)) return false;
    if (value < 0 || value > 255) return false;
    return value !== GARBAGE_VALUE;
  }

  close(): void {}
}
