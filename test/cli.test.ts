import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createPiSherpaExtension } from "../extensions/index.ts";
import { formatUsageText, parseSherpaCommand } from "../src/cli.ts";

test("parseSherpaCommand handles 3 commands and 0 flags", () => {
  assert.deepEqual(parseSherpaCommand(""), { kind: "status" });
  assert.deepEqual(parseSherpaCommand("   "), { kind: "status" });
  assert.deepEqual(parseSherpaCommand("models"), { kind: "models" });
  assert.deepEqual(parseSherpaCommand("  MODELS  "), { kind: "models" });
  assert.deepEqual(parseSherpaCommand("stop"), { kind: "stop" });
  assert.deepEqual(parseSherpaCommand("  Stop "), { kind: "stop" });

  // Multi-word inputs starting with reserved words or flags stay plain-English goals.
  assert.deepEqual(parseSherpaCommand("Make the JSON parser 2x faster"), {
    kind: "goal",
    goal: "Make the JSON parser 2x faster",
  });
  assert.deepEqual(parseSherpaCommand("stop allocating buffers in hot loop"), {
    kind: "goal",
    goal: "stop allocating buffers in hot loop",
  });
  assert.deepEqual(parseSherpaCommand("models serialization is slow --keep-api"), {
    kind: "goal",
    goal: "models serialization is slow --keep-api",
  });
});

test("formatUsageText lists all 3 commands", () => {
  const usage = formatUsageText();
  assert.match(usage, /\/sherpa <goal>/);
  assert.match(usage, /\/sherpa models/);
  assert.match(usage, /\/sherpa stop/);
});

test("extension early-returns inside PI_SUBAGENT_CHILD and registers /sherpa in main window", () => {
  const childCalls: string[] = [];
  const childApi = {
    registerCommand(name: string) {
      childCalls.push(name);
    },
  } as unknown as ExtensionAPI;

  createPiSherpaExtension({ env: { PI_SUBAGENT_CHILD: "1" } })(childApi);
  assert.deepEqual(childCalls, []);

  const mainCalls: string[] = [];
  const mainApi = {
    registerCommand(name: string) {
      mainCalls.push(name);
    },
  } as unknown as ExtensionAPI;

  createPiSherpaExtension({ env: {} })(mainApi);
  assert.deepEqual(mainCalls, ["sherpa"]);
});
