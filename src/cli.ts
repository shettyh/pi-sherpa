export type ParsedSherpaCommand =
  | { readonly kind: "status" }
  | { readonly kind: "models" }
  | { readonly kind: "stop" }
  | { readonly kind: "goal"; readonly goal: string };

/**
 * Parse `/sherpa` slash command arguments under the 3-command, 0-flag contract:
 * - Bare `/sherpa` -> status/usage
 * - `/sherpa models` -> model configuration overlay
 * - `/sherpa stop` -> deterministic 0-LLM kill switch
 * - Any other non-empty text (including multi-word text starting with "models" or "stop") -> goal / steering
 */
export function parseSherpaCommand(rawArgs: string): ParsedSherpaCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { kind: "status" };
  }

  const lower = trimmed.toLowerCase();
  if (lower === "models") {
    return { kind: "models" };
  }
  if (lower === "stop") {
    return { kind: "stop" };
  }

  return { kind: "goal", goal: trimmed };
}

export function formatUsageText(): string {
  return [
    "pi-sherpa — autonomous hill-climbing optimization for Pi (v0.1 scaffold)",
    "  /sherpa <goal>    Scout, calibrate, and start or steer an optimization run",
    "  /sherpa models    Configure role models (~/.pi/agent/sherpa.json)",
    "  /sherpa stop      Abort active run and clean temporary worktrees",
  ].join("\n");
}
