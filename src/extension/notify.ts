import { execFile } from "node:child_process";

export const DEFAULT_OS_NOTIFY_TIMEOUT_MS = 5_000;
const MAX_TITLE_LENGTH = 120;
const MAX_SUBTITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 360;

// C0/C1 control chars (excluding whitespace handled separately) and terminal escapes.
const TERMINAL_ESCAPE_REGEX =
  /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHAR_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const WHITESPACE_COLLAPSE_REGEX = /[\r\n\t\u2028\u2029\s]+/g;

// Static AppleScript templates using `on run argv` so title/body/subtitle are
// strictly passed as OS argv items after `--` and NEVER interpolated into script code.
const MACOS_NOTIFY_SCRIPT_TWO_ARGS: readonly string[] = [
  "-e",
  "on run argv",
  "-e",
  "display notification (item 2 of argv) with title (item 1 of argv)",
  "-e",
  "end run",
];

const MACOS_NOTIFY_SCRIPT_THREE_ARGS: readonly string[] = [
  "-e",
  "on run argv",
  "-e",
  "display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv)",
  "-e",
  "end run",
];

export interface LocalOsNotificationInput {
  readonly title: string;
  readonly body: string;
  readonly subtitle?: string;
}

export interface OsNotifyCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export type OsNotifyRunner = (
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number },
) => Promise<void> | void;

export interface LocalOsNotificationOptions {
  /** Whether an interactive UI is attached. When `false`, notification silently no-ops. */
  readonly hasUI?: boolean;
  /** Explicit kill switch to disable OS notifications. Default: `true`. */
  readonly enabled?: boolean;
  /** Environment variables inspected for `CI`, `PI_SUBAGENT_CHILD`, and `PI_SHERPA_NOTIFY`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Override `process.platform` (for deterministic tests). */
  readonly platform?: NodeJS.Platform;
  /** Subprocess timeout in milliseconds. Default: 5000. */
  readonly timeoutMs?: number;
  /** Injectable command runner for deterministic unit tests (defaults to non-blocking `execFile`). */
  readonly runner?: OsNotifyRunner;
}

export type LocalOsNotificationSkipReason =
  | "disabled"
  | "headless"
  | "ci"
  | "subagent_child"
  | "unsupported_platform"
  | "empty_content"
  | "runner_error";

export interface LocalOsNotificationResult {
  readonly dispatched: boolean;
  readonly skippedReason?: LocalOsNotificationSkipReason;
  readonly command?: string;
  readonly args?: readonly string[];
  /** Resolves once the underlying non-blocking runner settles (never rejects). */
  readonly done: Promise<void>;
}

/**
 * Strips terminal escape sequences and control characters, collapses newlines
 * and tabs into single spaces, and truncates safely to `maxLength`.
 * Quotes, backticks, backslashes, and `$()` remain literal text because
 * notifications are always dispatched via `execFile` + safe argv (never a shell).
 */
export function sanitizeNotificationText(
  raw: string,
  maxLength = MAX_BODY_LENGTH,
): string {
  if (typeof raw !== "string") {
    return "";
  }
  const clean = raw
    .replace(TERMINAL_ESCAPE_REGEX, "")
    .replace(CONTROL_CHAR_REGEX, "")
    .replace(WHITESPACE_COLLAPSE_REGEX, " ")
    .trim();
  const limit = Math.max(1, Math.floor(maxLength));
  if (clean.length <= limit) {
    return clean;
  }
  if (limit === 1) {
    return "…";
  }
  return `${clean.slice(0, limit - 1).trimEnd()}…`;
}

function isDisabledEnvFlag(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  const norm = value.trim().toLowerCase();
  return norm === "0" || norm === "false" || norm === "off" || norm === "no";
}

/**
 * Returns `true` when running inside a CI environment (`CI` env var set to any
 * non-empty value other than `"0"` / `"false"`).
 */
export function isCiEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.CI;
  if (typeof raw !== "string") {
    return false;
  }
  const norm = raw.trim().toLowerCase();
  return norm.length > 0 && norm !== "0" && norm !== "false";
}

/**
 * Builds the argv-safe command tuple for macOS (`osascript`) or Linux (`notify-send`).
 * Returns `null` on unsupported platforms or when both title and body are empty.
 */
export function buildLocalOsNotificationCommand(
  input: LocalOsNotificationInput,
  platform: NodeJS.Platform = process.platform,
): OsNotifyCommand | null {
  const cleanTitle = sanitizeNotificationText(input.title, MAX_TITLE_LENGTH);
  const cleanBody = sanitizeNotificationText(input.body, MAX_BODY_LENGTH);
  const cleanSubtitle = input.subtitle
    ? sanitizeNotificationText(input.subtitle, MAX_SUBTITLE_LENGTH)
    : "";

  if (!cleanTitle && !cleanBody) {
    return null;
  }

  const finalTitle = cleanTitle || "pi-sherpa";
  const finalBody = cleanBody || finalTitle;

  if (platform === "darwin") {
    if (cleanSubtitle) {
      return {
        command: "osascript",
        args: [
          ...MACOS_NOTIFY_SCRIPT_THREE_ARGS,
          "--",
          finalTitle,
          finalBody,
          cleanSubtitle,
        ],
      };
    }
    return {
      command: "osascript",
      args: [...MACOS_NOTIFY_SCRIPT_TWO_ARGS, "--", finalTitle, finalBody],
    };
  }

  if (platform === "linux") {
    const linuxBody = cleanSubtitle
      ? `${cleanSubtitle} — ${finalBody}`
      : finalBody;
    // `--` terminates option parsing so titles starting with `-` cannot act as flags.
    return {
      command: "notify-send",
      args: ["--", finalTitle, linuxBody],
    };
  }

  return null;
}

function defaultOsNotifyRunner(
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number },
): Promise<void> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        command,
        [...args],
        {
          timeout: options.timeoutMs,
          windowsHide: true,
        },
        () => {
          // Best-effort notification: ignore ENOENT (missing binary), exit codes, or timeouts.
          resolve();
        },
      );
      child.on("error", () => {
        resolve();
      });
      // Non-blocking: never keep Node's event loop alive waiting on a desktop popup.
      if (typeof child.unref === "function") {
        child.unref();
      }
    } catch {
      resolve();
    }
  });
}

/**
 * Dispatches a non-blocking local OS notification using `execFile` with strict
 * argv separation (zero shell interpolation and zero AppleScript string injection).
 *
 * Silently no-ops when:
 * - `opts.enabled === false` or `env.PI_SHERPA_NOTIFY` is `"0"`/`"false"`/`"off"`
 * - `opts.hasUI === false` (headless `pi -p` / non-interactive)
 * - `isCiEnvironment(env)` is true (`process.env.CI`)
 * - `env.PI_SUBAGENT_CHILD === "1"`
 * - platform is neither `"darwin"` nor `"linux"`
 * - notification binary is unavailable or fails
 */
export function sendLocalOsNotification(
  input: LocalOsNotificationInput,
  opts: LocalOsNotificationOptions = {},
): LocalOsNotificationResult {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;

  if (opts.enabled === false || isDisabledEnvFlag(env.PI_SHERPA_NOTIFY)) {
    return {
      dispatched: false,
      skippedReason: "disabled",
      done: Promise.resolve(),
    };
  }

  if (env.PI_SUBAGENT_CHILD === "1") {
    return {
      dispatched: false,
      skippedReason: "subagent_child",
      done: Promise.resolve(),
    };
  }

  if (opts.hasUI === false) {
    return {
      dispatched: false,
      skippedReason: "headless",
      done: Promise.resolve(),
    };
  }

  if (isCiEnvironment(env)) {
    return {
      dispatched: false,
      skippedReason: "ci",
      done: Promise.resolve(),
    };
  }

  if (platform !== "darwin" && platform !== "linux") {
    return {
      dispatched: false,
      skippedReason: "unsupported_platform",
      done: Promise.resolve(),
    };
  }

  const cmd = buildLocalOsNotificationCommand(input, platform);
  if (!cmd) {
    return {
      dispatched: false,
      skippedReason: "empty_content",
      done: Promise.resolve(),
    };
  }

  const timeoutMs =
    typeof opts.timeoutMs === "number" &&
    Number.isFinite(opts.timeoutMs) &&
    opts.timeoutMs > 0
      ? Math.round(opts.timeoutMs)
      : DEFAULT_OS_NOTIFY_TIMEOUT_MS;

  const runner = opts.runner ?? defaultOsNotifyRunner;

  try {
    const maybePromise = runner(cmd.command, cmd.args, { timeoutMs });
    const done = Promise.resolve(maybePromise).then(
      () => undefined,
      () => undefined,
    );
    return {
      dispatched: true,
      command: cmd.command,
      args: cmd.args,
      done,
    };
  } catch {
    return {
      dispatched: false,
      skippedReason: "runner_error",
      command: cmd.command,
      args: cmd.args,
      done: Promise.resolve(),
    };
  }
}
