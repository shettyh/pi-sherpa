import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { formatUsageText, parseSherpaCommand } from "../src/cli.ts";

export interface PiSherpaExtensionOptions {
  readonly env?: NodeJS.ProcessEnv;
}

export function createPiSherpaExtension(options: PiSherpaExtensionOptions = {}) {
  return function piSherpaExtension(pi: ExtensionAPI): void {
    const env = options.env ?? process.env;
    // Never register orchestrator commands/tools inside spawned subagents.
    if (env.PI_SUBAGENT_CHILD === "1") {
      return;
    }

    pi.registerCommand("sherpa", {
      description: "Autonomous hill-climbing & software optimization (v0.1 scaffold)",
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        const parsed = parseSherpaCommand(args);

        switch (parsed.kind) {
          case "status":
            ctx.ui.notify(formatUsageText(), "info");
            return;
          case "models":
            ctx.ui.notify(
              "pi-sherpa model configuration overlay is planned for Milestone 3 (see docs/rfc-001-v0.1-architecture.md).",
              "info",
            );
            return;
          case "stop":
            ctx.ui.notify("pi-sherpa: no active optimization run.", "info");
            return;
          case "goal":
            ctx.ui.notify(
              `pi-sherpa scaffold received goal: "${parsed.goal}". Controller implementation tracks docs/rfc-001-v0.1-architecture.md.`,
              "info",
            );
            return;
        }
      },
    });
  };
}

export default createPiSherpaExtension();
