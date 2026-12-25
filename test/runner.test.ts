import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { FakeSherpaRunner } from "../src/runner/fake.ts";
import {
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  PiSubagentsRunner,
  RUNTIME_AGENT_REGISTER_EVENT,
  SUBAGENT_DELEGATION_CANCEL_EVENT,
  SUBAGENT_DELEGATION_REQUEST_EVENT,
  SUBAGENT_DELEGATION_RESPONSE_EVENT,
  SUBAGENT_DELEGATION_STARTED_EVENT,
  SUBAGENT_DELEGATION_UPDATE_EVENT,
  buildDelegationRequest,
  buildSherpaRuntimeRoleDefinitions,
  extractDelegationUsage,
  isValidThinkingLevel,
  parseModelAndThinking,
  registerSherpaRuntimeRoles,
  resolveEffectiveToolBudget,
  type RuntimeAgentRegisterPayload,
  type SubagentDelegationCancel,
  type SubagentDelegationRequest,
} from "../src/runner/pi-subagents.ts";
import {
  ADVISOR_OUTPUT_SCHEMA,
  CLIMBER_OUTPUT_SCHEMA,
  DEFAULT_READ_ONLY_TOOL_BUDGETS,
  MAX_STRUCTURED_SCHEMA_BYTES,
  ROLE_OUTPUT_SCHEMAS,
  SCOUT_OUTPUT_SCHEMA,
  SHERPA_ROLES,
  VERIFIER_OUTPUT_SCHEMA,
  validateAdvisorOutput,
  validateClimberOutput,
  validateJsonAgainstSchema,
  validateScoutOutput,
  validateStructuredOutputForRole,
  validateVerifierOutput,
  type AdvisorOutput,
  type ClimberOutput,
  type PiEventBus,
  type PiLike,
  type ScoutOutput,
  type SubagentUpdate,
  type VerifierOutput,
} from "../src/runner/types.ts";

// ---------------------------------------------------------------------------
// Mock Pi Event Bus
// ---------------------------------------------------------------------------

class MockPiEventBus implements PiEventBus {
  readonly emitted: Array<{ readonly channel: string; readonly data: unknown }> =
    [];
  private readonly handlers = new Map<string, Set<(data: unknown) => void>>();

  emit(channel: string, data: unknown): void {
    this.emitted.push({ channel, data });
    const set = this.handlers.get(channel);
    if (!set) return;
    for (const handler of [...set]) {
      handler(data);
    }
  }

  on(channel: string, handler: (data: unknown) => void): () => void {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  listenerCount(channel: string): number {
    return this.handlers.get(channel)?.size ?? 0;
  }

  getEmitted(channel: string): unknown[] {
    return this.emitted
      .filter((entry) => entry.channel === channel)
      .map((entry) => entry.data);
  }
}

function createMockPi(): { pi: PiLike; bus: MockPiEventBus } {
  const bus = new MockPiEventBus();
  return { pi: { events: bus }, bus };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 1. Runtime Role Registration
// ---------------------------------------------------------------------------

describe("registerSherpaRuntimeRoles", () => {
  it("registers all 4 Sherpa roles with expected minimal toolsets and disposes cleanly", () => {
    const { pi, bus } = createMockPi();
    const registered: RuntimeAgentRegisterPayload[] = [];
    const disposedNames: string[] = [];

    bus.on(RUNTIME_AGENT_REGISTER_EVENT, (raw) => {
      const req = raw as RuntimeAgentRegisterPayload;
      registered.push(req);
      req.result = {
        ok: true,
        registration: {
          dispose() {
            disposedNames.push(req.name);
          },
        },
      };
    });

    const result = registerSherpaRuntimeRoles(pi);
    assert.equal(result.ok, true);
    assert.equal(result.error, undefined);
    assert.deepEqual(
      registered.map((r) => r.name),
      [...SHERPA_ROLES],
    );

    const byName = new Map(registered.map((r) => [r.name, r.definition]));
    for (const req of registered) {
      assert.equal(req.version, 1);
      assert.equal(req.definition.allowNestedSubagents, false);
      assert.equal(req.definition.defaultContext, "fresh");
      assert.equal(req.definition.defaultAcceptance, false);
      assert.equal(req.definition.defaultTimeoutMs, DEFAULT_SUBAGENT_TIMEOUT_MS);
      assert.equal(req.definition.systemPromptMode, "replace");
      assert.equal(req.definition.inheritProjectContext, false);
      assert.equal(req.definition.inheritGlobalContext, false);
      assert.equal(req.definition.inheritSkills, false);
      assert.deepEqual(req.definition.subagentOnlyExtensions, []);
    }

    // Climber is writer inside slot-b, never configured with toolBudget
    const climber = byName.get("sherpa-climber")!;
    assert.equal(climber.acceptanceRole, "writer");
    assert.deepEqual(climber.tools, [
      "read",
      "bash",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
    ]);
    assert.equal("toolBudget" in climber, false);

    // Verifier and advisor are strictly read-only
    for (const roRole of ["sherpa-verifier", "sherpa-advisor"] as const) {
      const def = byName.get(roRole)!;
      assert.equal(def.acceptanceRole, "read-only");
      assert.deepEqual(def.tools, ["read", "grep", "find", "ls"]);
      assert.equal(def.tools.includes("write"), false);
      assert.equal(def.tools.includes("edit"), false);
      assert.equal(def.tools.includes("bash"), false);
    }

    // Scout has read-only tools + Phase 0 ephemeral bench write capability
    const scout = byName.get("sherpa-scout")!;
    assert.equal(scout.acceptanceRole, "read-only");
    assert.deepEqual(scout.tools, ["read", "grep", "find", "ls", "write"]);
    assert.equal(scout.tools.includes("bash"), false);
    assert.equal(scout.tools.includes("edit"), false);

    // Optional strict read-only scout override
    const roDefs = buildSherpaRuntimeRoleDefinitions({
      allowScoutHarnessWrite: false,
    });
    assert.deepEqual(roDefs["sherpa-scout"].tools, [
      "read",
      "grep",
      "find",
      "ls",
    ]);

    // Dispose is idempotent
    result.dispose();
    result.dispose();
    assert.deepEqual(disposedNames, [...SHERPA_ROLES].reverse());
  });

  it("rolls back already-registered roles on error or missing pi-subagents handler", () => {
    // Missing handler
    const { pi: noHandlerPi } = createMockPi();
    const missing = registerSherpaRuntimeRoles(noHandlerPi);
    assert.equal(missing.ok, false);
    assert.match(missing.error?.message ?? "", /did not handle/);

    // Partial failure on 3rd role rolls back first 2
    const { pi, bus } = createMockPi();
    const disposed: string[] = [];
    let count = 0;
    bus.on(RUNTIME_AGENT_REGISTER_EVENT, (raw) => {
      const req = raw as RuntimeAgentRegisterPayload;
      count += 1;
      if (count === 3) {
        req.result = { ok: false, error: new Error("collision on verifier") };
        return;
      }
      req.result = {
        ok: true,
        registration: {
          dispose() {
            disposed.push(req.name);
          },
        },
      };
    });

    const partial = registerSherpaRuntimeRoles(pi);
    assert.equal(partial.ok, false);
    assert.match(partial.error?.message ?? "", /collision on verifier/);
    assert.deepEqual(disposed, ["sherpa-climber", "sherpa-scout"]);
  });
});

// ---------------------------------------------------------------------------
// 2. Model/Thinking Parsing, ToolBudget Safety Guard & Delegation Payload
// ---------------------------------------------------------------------------

describe("parseModelAndThinking & buildDelegationRequest", () => {
  it("parses provider/model:thinking cleanly while preserving non-thinking model tags", () => {
    assert.equal(isValidThinkingLevel("high"), true);
    assert.equal(isValidThinkingLevel("XHIGH"), true);
    assert.equal(isValidThinkingLevel("turbo"), false);

    assert.deepEqual(
      parseModelAndThinking("anthropic/claude-sonnet-4-5:high"),
      { model: "anthropic/claude-sonnet-4-5", thinking: "high" },
    );
    assert.deepEqual(parseModelAndThinking("openai/gpt-5.3-codex:XHIGH"), {
      model: "openai/gpt-5.3-codex",
      thinking: "xhigh",
    });
    assert.deepEqual(parseModelAndThinking("ollama/qwen2.5:32b"), {
      model: "ollama/qwen2.5:32b",
    });
    assert.deepEqual(parseModelAndThinking("ollama/qwen2.5:32b:medium"), {
      model: "ollama/qwen2.5:32b",
      thinking: "medium",
    });
    // Explicit thinking overrides embedded suffix and still strips suffix from model
    assert.deepEqual(
      parseModelAndThinking("anthropic/claude-sonnet-4-5:high", "low"),
      { model: "anthropic/claude-sonnet-4-5", thinking: "low" },
    );
    assert.deepEqual(parseModelAndThinking("inherit"), {});
    assert.deepEqual(parseModelAndThinking("none", "minimal"), {
      thinking: "minimal",
    });

    assert.throws(() => parseModelAndThinking(":high"), /missing model name/);
    assert.throws(
      () => parseModelAndThinking("inherit:high"),
      /cannot attach/,
    );
    assert.throws(
      () => parseModelAndThinking("anthropic/claude sonnet"),
      /whitespace/,
    );
    assert.throws(
      () => parseModelAndThinking("anthropic/claude-sonnet-4-5", "bogus"),
      /Invalid thinking level/,
    );
  });

  it("enforces RFC-001 §6.1: NEVER passes toolBudget to sherpa-climber and applies defaults to read-only roles", () => {
    // Strip even if caller explicitly passed toolBudget for sherpa-climber
    assert.equal(
      resolveEffectiveToolBudget("sherpa-climber", { soft: 10, hard: 15 }),
      undefined,
    );
    assert.equal(resolveEffectiveToolBudget("sherpa-climber"), undefined);

    // Defaults for read-only roles
    assert.deepEqual(
      resolveEffectiveToolBudget("sherpa-scout"),
      DEFAULT_READ_ONLY_TOOL_BUDGETS["sherpa-scout"],
    );
    assert.deepEqual(resolveEffectiveToolBudget("sherpa-scout"), {
      soft: 20,
      hard: 25,
    });
    assert.deepEqual(resolveEffectiveToolBudget("sherpa-verifier"), {
      soft: 15,
      hard: 20,
    });
    assert.deepEqual(resolveEffectiveToolBudget("sherpa-advisor"), {
      soft: 15,
      hard: 20,
    });

    // Custom read-only override including zero-tool leaf
    assert.deepEqual(
      resolveEffectiveToolBudget("sherpa-verifier", { hard: 0, block: "*" }),
      { hard: 0, block: "*" },
    );

    // Invalid read-only budgets rejected
    assert.throws(
      () => resolveEffectiveToolBudget("sherpa-scout", { soft: 30, hard: 20 }),
      /toolBudget\.soft/,
    );
    assert.throws(
      () => resolveEffectiveToolBudget("sherpa-scout", { hard: -1 }),
      /toolBudget\.hard/,
    );

    const climberPayload = buildDelegationRequest(
      {
        role: "sherpa-climber",
        cwd: "/tmp/slot-b",
        prompt: "Optimize hot loop",
        model: "anthropic/claude-sonnet-4-5:medium",
        timeoutMs: 60_000,
        toolBudget: { soft: 5, hard: 10 }, // MUST be stripped!
        structuredSchema: CLIMBER_OUTPUT_SCHEMA,
      },
      { requestId: "req-1", ownerRunId: "run-1", nodeId: "climber-1" },
    );

    assert.equal("toolBudget" in climberPayload, false);
    assert.equal(climberPayload.toolBudget, undefined);
    assert.deepEqual(climberPayload.intercomBridge, { mode: "off" });
    assert.equal(climberPayload.context, "fresh");
    assert.equal(climberPayload.model, "anthropic/claude-sonnet-4-5");
    assert.equal(climberPayload.thinking, "medium");
    assert.deepEqual(climberPayload.result, {
      kind: "structured",
      schema: CLIMBER_OUTPUT_SCHEMA,
    });

    const verifierPayload = buildDelegationRequest(
      {
        role: "sherpa-verifier",
        cwd: "/tmp/slot-b",
        prompt: "Audit candidate diff",
        timeoutMs: 30_000,
        structuredSchema: VERIFIER_OUTPUT_SCHEMA,
      },
      { requestId: "req-2", ownerRunId: "run-1", nodeId: "verifier-1" },
    );
    assert.deepEqual(verifierPayload.toolBudget, { soft: 15, hard: 20 });
    assert.deepEqual(verifierPayload.intercomBridge, { mode: "off" });
  });

  it("rejects structured schemas exceeding 64 KiB and checks all canonical schemas fit easily", () => {
    for (const role of SHERPA_ROLES) {
      const schema = ROLE_OUTPUT_SCHEMAS[role];
      const bytes = Buffer.byteLength(JSON.stringify(schema), "utf8");
      assert.ok(
        bytes > 0 && bytes <= MAX_STRUCTURED_SCHEMA_BYTES,
        `${role} schema size ${bytes} must be <= 64 KiB`,
      );
    }

    const oversizedSchema = {
      type: "object",
      description: "x".repeat(MAX_STRUCTURED_SCHEMA_BYTES + 100),
    };
    assert.throws(
      () =>
        buildDelegationRequest(
          {
            role: "sherpa-scout",
            cwd: "/tmp/repo",
            prompt: "Inspect repo",
            timeoutMs: 10_000,
            structuredSchema: oversizedSchema,
          },
          { requestId: "req-big", ownerRunId: "run-1", nodeId: "scout-1" },
        ),
      /64 KiB/,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. PiSubagentsRunner Lifecycle: Delegation, Updates, Watchdog, Cancel, Cost
// ---------------------------------------------------------------------------

describe("PiSubagentsRunner", () => {
  it("uses foreground delegation ONLY, forwards updates, validates structured JSON, and extracts reconciled usage.costUsd", async () => {
    const { pi, bus } = createMockPi();
    const runner = new PiSubagentsRunner(pi, { ownerRunId: "sherpa-run-42" });

    const updates: SubagentUpdate[] = [];
    const expectedClimber: ClimberOutput = {
      targetHotspot: "parseObject() key allocation loop",
      singleMechanism: "reuse scratch byte buffer across object keys",
      expectedDelta: "-12% latency",
      rationale: "eliminates ~120k short-lived Uint8Array allocations",
      notes: "kept public signature unchanged",
      microFixTurnsUsed: 1,
    };

    bus.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (raw) => {
      const req = raw as SubagentDelegationRequest;
      queueMicrotask(() => {
        bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, {
          requestId: req.requestId,
          ownerRunId: req.ownerRunId,
          nodeId: req.nodeId,
        });
        bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
          requestId: req.requestId,
          ownerRunId: req.ownerRunId,
          nodeId: req.nodeId,
          runId: "sub-run-9",
          currentTool: "bash",
          currentToolArgs: "npm run typecheck",
          recentOutput: "checking types...",
          model: "anthropic/claude-sonnet-4-5",
          toolCount: 3,
          durationMs: 420,
          tokens: 1800,
        });
        // Ignore mismatched nodeId update
        bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
          requestId: req.requestId,
          ownerRunId: req.ownerRunId,
          nodeId: "wrong-node",
          currentTool: "read",
        });
        bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
          requestId: req.requestId,
          ownerRunId: req.ownerRunId,
          nodeId: req.nodeId,
          status: "completed",
          model: "anthropic/claude-sonnet-4-5",
          thinking: "high",
          result: { kind: "structured", value: expectedClimber },
          usage: {
            input: 3200,
            output: 650,
            cacheRead: 2100,
            cacheWrite: 150,
            cost: 0.0842,
            turns: 3,
            toolCalls: 5,
            durationMs: 1450,
          },
        });
      });
    });

    const res = await runner.run<ClimberOutput>({
      role: "sherpa-climber",
      cwd: "/tmp/slot-b",
      prompt: "Apply one atomic optimization",
      model: "anthropic/claude-sonnet-4-5:high",
      timeoutMs: 30_000,
      stallTimeoutMs: 5_000,
      toolBudget: { soft: 5, hard: 8 }, // MUST be stripped for climber!
      structuredSchema: CLIMBER_OUTPUT_SCHEMA,
      onUpdate: (u) => {
        updates.push(u);
        if (updates.length === 1) {
          throw new Error("UI callback crash should not break runner");
        }
      },
    });

    runner.dispose();

    // Never uses detached RPC
    assert.equal(
      bus.emitted.some((e) => e.channel.startsWith("subagents:rpc:")),
      false,
    );

    // Emitted payload check
    const reqs = bus.getEmitted(
      SUBAGENT_DELEGATION_REQUEST_EVENT,
    ) as SubagentDelegationRequest[];
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0]!.agent, "sherpa-climber");
    assert.equal(reqs[0]!.ownerRunId, "sherpa-run-42");
    assert.deepEqual(reqs[0]!.intercomBridge, { mode: "off" });
    assert.equal("toolBudget" in reqs[0]!, false);
    assert.equal(reqs[0]!.model, "anthropic/claude-sonnet-4-5");
    assert.equal(reqs[0]!.thinking, "high");

    // Streaming updates
    assert.equal(updates.length, 1);
    assert.equal(updates[0]!.currentTool, "bash");
    assert.equal(updates[0]!.currentAction, "bash: npm run typecheck");
    assert.equal(updates[0]!.toolCount, 3);
    assert.equal(updates[0]!.modelUsed, "anthropic/claude-sonnet-4-5");

    // Final result & reconciled cost
    assert.equal(res.ok, true);
    assert.deepEqual(res.structured, expectedClimber);
    assert.equal(res.costUsd, 0.0842);
    assert.equal(res.durationMs, 1450);
    assert.equal(res.aborted, false);
    assert.equal(res.stalled, false);
    assert.equal(res.modelUsed, "anthropic/claude-sonnet-4-5");
    assert.equal(res.thinkingUsed, "high");
    assert.deepEqual(res.usage, {
      inputTokens: 3200,
      outputTokens: 650,
      cacheReadTokens: 2100,
      cacheWriteTokens: 150,
      costUsd: 0.0842,
      turns: 3,
      toolCalls: 5,
      durationMs: 1450,
    });

    // Listeners cleaned up on dispose
    assert.equal(bus.listenerCount(SUBAGENT_DELEGATION_STARTED_EVENT), 0);
    assert.equal(bus.listenerCount(SUBAGENT_DELEGATION_UPDATE_EVENT), 0);
    assert.equal(bus.listenerCount(SUBAGENT_DELEGATION_RESPONSE_EVENT), 0);
  });

  it("resets stall watchdog on every :update and cancels with reconciled cost when stalled", async () => {
    const { pi, bus } = createMockPi();
    const runner = new PiSubagentsRunner(pi, { cancelGraceMs: 50 });

    // Case 1: Periodic updates keep run alive well past stallTimeoutMs
    let aliveReq: SubagentDelegationRequest | undefined;
    const unsubAlive = bus.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (raw) => {
      aliveReq = raw as SubagentDelegationRequest;
      setTimeout(() => {
        bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
          requestId: aliveReq!.requestId,
          ownerRunId: aliveReq!.ownerRunId,
          nodeId: aliveReq!.nodeId,
          currentTool: "read",
          toolCount: 1,
        });
      }, 25);
      setTimeout(() => {
        bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
          requestId: aliveReq!.requestId,
          ownerRunId: aliveReq!.ownerRunId,
          nodeId: aliveReq!.nodeId,
          currentTool: "grep",
          toolCount: 2,
        });
      }, 55);
      setTimeout(() => {
        bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
          requestId: aliveReq!.requestId,
          ownerRunId: aliveReq!.ownerRunId,
          nodeId: aliveReq!.nodeId,
          status: "completed",
          result: { kind: "text", text: "finished cleanly" },
          usage: { costUsd: 0.015 },
        });
      }, 85);
    });

    const aliveRes = await runner.run({
      role: "sherpa-scout",
      cwd: "/tmp/repo",
      prompt: "Explore codebase",
      timeoutMs: 2_000,
      stallTimeoutMs: 50,
    });
    unsubAlive();

    assert.equal(aliveRes.ok, true);
    assert.equal(aliveRes.stalled, false);
    assert.equal(aliveRes.outputText, "finished cleanly");
    assert.equal(aliveRes.costUsd, 0.015);
    assert.equal(bus.getEmitted(SUBAGENT_DELEGATION_CANCEL_EVENT).length, 0);

    // Case 2: No updates -> stall watchdog triggers :cancel and captures reconciled cost from :response
    bus.on(SUBAGENT_DELEGATION_CANCEL_EVENT, (raw) => {
      const cancel = raw as SubagentDelegationCancel;
      // Verify strictly 3 identity fields on cancel payload
      assert.deepEqual(Object.keys(cancel).sort(), [
        "nodeId",
        "ownerRunId",
        "requestId",
      ]);
      bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
        requestId: cancel.requestId,
        ownerRunId: cancel.ownerRunId,
        nodeId: cancel.nodeId,
        status: "cancelled",
        usage: { cost: 0.031 },
      });
    });

    const stalledRes = await runner.run({
      role: "sherpa-climber",
      cwd: "/tmp/slot-b",
      prompt: "Stalled edit",
      timeoutMs: 5_000,
      stallTimeoutMs: 40,
    });

    assert.equal(stalledRes.ok, false);
    assert.equal(stalledRes.stalled, true);
    assert.equal(stalledRes.aborted, false);
    assert.equal(stalledRes.costUsd, 0.031);
    assert.match(stalledRes.error ?? "", /stalled/i);

    runner.dispose();
  });

  it("handles hard timeout even when subagent ignores :cancel (cancelGraceMs fallback)", async () => {
    const { pi, bus } = createMockPi();
    const runner = new PiSubagentsRunner(pi, { cancelGraceMs: 25 });

    const res = await runner.run({
      role: "sherpa-climber",
      cwd: "/tmp/slot-b",
      prompt: "Hung subagent",
      timeoutMs: 35,
    });

    const cancels = bus.getEmitted(
      SUBAGENT_DELEGATION_CANCEL_EVENT,
    ) as SubagentDelegationCancel[];
    assert.equal(cancels.length, 1);
    assert.equal(res.ok, false);
    assert.equal(res.aborted, false);
    assert.equal(res.stalled, false);
    assert.equal(res.costUsd, 0);
    assert.match(res.error ?? "", /timed out/i);

    runner.dispose();
  });

  it("cancels via AbortSignal (pre-aborted and mid-flight) and captures reconciled cost", async () => {
    const { pi, bus } = createMockPi();
    const runner = new PiSubagentsRunner(pi, { cancelGraceMs: 40 });

    // Pre-aborted signal must not emit any delegation request
    const preAc = new AbortController();
    preAc.abort(new Error("user pressed /sherpa stop"));
    const preRes = await runner.run({
      role: "sherpa-climber",
      cwd: "/tmp/slot-b",
      prompt: "Should not run",
      timeoutMs: 5_000,
      signal: preAc.signal,
    });
    assert.equal(preRes.ok, false);
    assert.equal(preRes.aborted, true);
    assert.equal(preRes.stalled, false);
    assert.match(preRes.error ?? "", /\/sherpa stop/);
    assert.equal(bus.getEmitted(SUBAGENT_DELEGATION_REQUEST_EVENT).length, 0);

    // Mid-flight abort emits :cancel and collects reconciled response cost
    bus.on(SUBAGENT_DELEGATION_CANCEL_EVENT, (raw) => {
      const cancel = raw as SubagentDelegationCancel;
      bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
        requestId: cancel.requestId,
        ownerRunId: cancel.ownerRunId,
        nodeId: cancel.nodeId,
        status: "cancelled",
        usage: { cost: 0.022 },
      });
    });

    const midAc = new AbortController();
    const pending = runner.run({
      role: "sherpa-verifier",
      cwd: "/tmp/slot-b",
      prompt: "Verify diff",
      timeoutMs: 5_000,
      signal: midAc.signal,
    });

    await sleep(15);
    midAc.abort("stop requested");
    const midRes = await pending;

    assert.equal(midRes.ok, false);
    assert.equal(midRes.aborted, true);
    assert.equal(midRes.stalled, false);
    assert.equal(midRes.costUsd, 0.022);
    assert.equal(midRes.error, "stop requested");
    assert.equal(bus.getEmitted(SUBAGENT_DELEGATION_CANCEL_EVENT).length, 1);

    runner.dispose();
  });

  it("rejects malformed structured output while still returning reconciled usage.costUsd", async () => {
    const { pi, bus } = createMockPi();
    const runner = new PiSubagentsRunner(pi);

    bus.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (raw) => {
      const req = raw as SubagentDelegationRequest;
      bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
        requestId: req.requestId,
        ownerRunId: req.ownerRunId,
        nodeId: req.nodeId,
        status: "completed",
        result: {
          kind: "structured",
          value: { verdict: "invalid_verdict", reason: "bad" },
        },
        usage: { cost: 0.019, input: 500, output: 120 },
      });
    });

    const res = await runner.run<VerifierOutput>({
      role: "sherpa-verifier",
      cwd: "/tmp/slot-b",
      prompt: "Audit candidate",
      timeoutMs: 10_000,
      structuredSchema: VERIFIER_OUTPUT_SCHEMA,
    });

    assert.equal(res.ok, false);
    assert.equal(res.structured, undefined);
    assert.equal(res.costUsd, 0.019);
    assert.match(res.error ?? "", /Structured output validation failed/);

    runner.dispose();
  });

  it("handles dispose() while invocations are active and blocks post-dispose calls", async () => {
    const { pi, bus } = createMockPi();
    const runner = new PiSubagentsRunner(pi);

    const activePromise = runner.run({
      role: "sherpa-climber",
      cwd: "/tmp/slot-b",
      prompt: "Long running edit",
      timeoutMs: 60_000,
    });

    runner.dispose();
    const activeRes = await activePromise;
    assert.equal(activeRes.ok, false);
    assert.equal(activeRes.aborted, true);
    assert.match(activeRes.error ?? "", /disposed/);
    assert.equal(bus.getEmitted(SUBAGENT_DELEGATION_CANCEL_EVENT).length, 1);

    const afterDispose = await runner.run({
      role: "sherpa-scout",
      cwd: "/tmp/repo",
      prompt: "After dispose",
      timeoutMs: 5_000,
    });
    assert.equal(afterDispose.ok, false);
    assert.equal(afterDispose.aborted, true);
    assert.match(afterDispose.error ?? "", /disposed/);
  });

  it("extracts usage from multiple cost field formats cleanly", () => {
    assert.deepEqual(
      extractDelegationUsage({
        input: 100,
        output: 50,
        cost: 0.012,
        turns: 2,
      }),
      { inputTokens: 100, outputTokens: 50, costUsd: 0.012, turns: 2 },
    );
    assert.deepEqual(
      extractDelegationUsage({
        inputTokens: 200,
        outputTokens: 75,
        costUsd: 0.034,
      }),
      { inputTokens: 200, outputTokens: 75, costUsd: 0.034 },
    );
    assert.deepEqual(extractDelegationUsage({ cost: { total: 0.05 } }), {
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0.05,
    });
    assert.equal(extractDelegationUsage(undefined), undefined);
    assert.equal(extractDelegationUsage({}), undefined);
    assert.equal(
      extractDelegationUsage({ cost: -1, input: Number.NaN }),
      undefined,
    );
  });

  it("maps all non-completed delegation statuses, missing structured payload, emit errors, and concurrent runs cleanly", async () => {
    const { pi, bus } = createMockPi();
    const runner = new PiSubagentsRunner(pi);

    const allowedKeys = new Set([
      "requestId",
      "ownerRunId",
      "nodeId",
      "agent",
      "task",
      "context",
      "cwd",
      "model",
      "thinking",
      "timeoutMs",
      "toolBudget",
      "skill",
      "artifacts",
      "intercomBridge",
      "result",
    ]);

    const statusCases: Array<{
      readonly status: string;
      readonly error?: string;
      readonly expectAborted: boolean;
    }> = [
      { status: "failed", error: "process crashed", expectAborted: false },
      { status: "timed_out", error: "child deadline", expectAborted: false },
      { status: "tool_budget_exhausted", expectAborted: false },
      { status: "structured_output_failed", expectAborted: false },
      { status: "duplicate_node", expectAborted: false },
      { status: "unavailable_context", expectAborted: false },
      { status: "invalid_request", error: "bad payload", expectAborted: false },
      { status: "cancelled", expectAborted: true },
      { status: "interrupted", expectAborted: true },
    ];

    let idx = 0;
    const unsubStatuses = bus.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (raw) => {
      const req = raw as SubagentDelegationRequest;
      for (const key of Object.keys(req)) {
        assert.equal(allowedKeys.has(key), true, `unexpected key "${key}"`);
      }
      const c = statusCases[idx++]!;
      bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
        requestId: req.requestId,
        ...(c.status === "invalid_request"
          ? {}
          : { ownerRunId: req.ownerRunId, nodeId: req.nodeId }),
        status: c.status,
        ...(c.error ? { error: c.error } : {}),
        usage: { cost: 0.005 * idx },
      });
      // Duplicate response must be ignored safely
      bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
        requestId: req.requestId,
        ownerRunId: req.ownerRunId,
        nodeId: req.nodeId,
        status: "completed",
        result: { kind: "text", text: "stale duplicate" },
        usage: { cost: 99 },
      });
    });

    for (let i = 0; i < statusCases.length; i++) {
      const c = statusCases[i]!;
      const res = await runner.run({
        role: "sherpa-scout",
        cwd: "/tmp/repo",
        prompt: `Case ${c.status}`,
        timeoutMs: 5_000,
      });
      assert.equal(res.ok, false);
      assert.equal(res.aborted, c.expectAborted);
      assert.equal(res.stalled, false);
      assert.equal(res.costUsd, 0.005 * (i + 1));
      assert.match(res.error ?? "", new RegExp(c.status));
    }
    unsubStatuses();

    // Completed with text when structured output was required -> fail while keeping cost
    const unsubText = bus.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (raw) => {
      const req = raw as SubagentDelegationRequest;
      bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
        requestId: req.requestId,
        ownerRunId: req.ownerRunId,
        nodeId: req.nodeId,
        status: "completed",
        result: { kind: "text", text: "plain prose instead of structured" },
        usage: { cost: 0.011 },
      });
    });
    const missingStruct = await runner.run<VerifierOutput>({
      role: "sherpa-verifier",
      cwd: "/tmp/repo",
      prompt: "Audit",
      timeoutMs: 5_000,
      structuredSchema: VERIFIER_OUTPUT_SCHEMA,
    });
    unsubText();
    assert.equal(missingStruct.ok, false);
    assert.equal(missingStruct.costUsd, 0.011);
    assert.equal(missingStruct.outputText, "plain prose instead of structured");
    assert.match(missingStruct.error ?? "", /without returning structured/);

    // Concurrent invocations correlate independently without cross-talk
    const unsubConcurrent = bus.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (raw) => {
      const req = raw as SubagentDelegationRequest;
      const delay = req.agent === "sherpa-scout" ? 25 : 5;
      setTimeout(() => {
        bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
          requestId: req.requestId,
          ownerRunId: req.ownerRunId,
          nodeId: req.nodeId,
          status: "completed",
          result: { kind: "text", text: `reply:${req.agent}` },
          usage: { cost: req.agent === "sherpa-scout" ? 0.03 : 0.01 },
        });
      }, delay);
    });
    const [scoutRes, advisorRes] = await Promise.all([
      runner.run({
        role: "sherpa-scout",
        cwd: "/tmp/repo",
        prompt: "Scout work",
        timeoutMs: 5_000,
      }),
      runner.run({
        role: "sherpa-advisor",
        cwd: "/tmp/repo",
        prompt: "Advisor work",
        timeoutMs: 5_000,
      }),
    ]);
    unsubConcurrent();
    assert.equal(scoutRes.ok, true);
    assert.equal(scoutRes.outputText, "reply:sherpa-scout");
    assert.equal(scoutRes.costUsd, 0.03);
    assert.equal(advisorRes.ok, true);
    assert.equal(advisorRes.outputText, "reply:sherpa-advisor");
    assert.equal(advisorRes.costUsd, 0.01);

    // Synchronous emit throw resolves cleanly instead of leaking timers
    const unsubThrow = bus.on(SUBAGENT_DELEGATION_REQUEST_EVENT, () => {
      throw new Error("bus exploded");
    });
    const emitFail = await runner.run({
      role: "sherpa-scout",
      cwd: "/tmp/repo",
      prompt: "Will fail emit",
      timeoutMs: 5_000,
    });
    unsubThrow();
    assert.equal(emitFail.ok, false);
    assert.match(emitFail.error ?? "", /bus exploded/);

    runner.dispose();
  });
});

// ---------------------------------------------------------------------------
// 4. Structured Output Validators
// ---------------------------------------------------------------------------

describe("Structured output schemas & validators", () => {
  it("validates ClimberOutput, VerifierOutput, ScoutOutput, and AdvisorOutput accurately", () => {
    const validClimber: ClimberOutput = {
      targetHotspot: "tokenize()",
      singleMechanism: "ASCII fast-path charCode scan",
      expectedDelta: "-18%",
      rationale: "avoids regex allocation per token",
      microFixTurnsUsed: 0,
      followupHypotheses: [
        "pre-size token array based on input length",
        "pool identifier slices",
      ],
    };
    assert.equal(validateClimberOutput(validClimber).ok, true);
    assert.equal(
      validateClimberOutput({
        ...validClimber,
        followupHypotheses: ["a", "b", "c"],
      }).ok,
      false,
    );
    assert.equal(
      validateClimberOutput({ ...validClimber, targetHotspot: "   " }).ok,
      false,
    );
    assert.equal(
      validateClimberOutput({ ...validClimber, extraField: 1 }).ok,
      false,
    );

    const validVerifier: VerifierOutput = {
      verdict: "reject_cheat",
      reason: "Cross-iteration Map caches benchmark inputs across calls",
      findings: ["src/planner.ts:42 global cache bypasses computation"],
    };
    assert.equal(validateVerifierOutput(validVerifier).ok, true);
    assert.equal(
      validateVerifierOutput({ verdict: "approve", reason: "  " }).ok,
      false,
    );

    const validScout: ScoutOutput = {
      summary: "Found deterministic query planner benchmark",
      ambiguous: false,
      evalCommand: "node .pi/sherpa/bench.mjs --seed=train",
      fullTestCommand: "npm test",
      metric: {
        name: "latency_ms",
        unit: "ms",
        direction: "lower",
        kind: "hardware_sensitive",
        extractMode: "metric_line",
      },
      oracleRecommendation: {
        mode: "exact-hash",
        rationale: "Deterministic canonical JSON output",
      },
      roadmap: ["Pre-size hash buckets", "Avoid intermediate array copies"],
    };
    assert.equal(validateScoutOutput(validScout).ok, true);
    assert.equal(
      validateScoutOutput({
        ...validScout,
        metric: { ...validScout.metric!, extractMode: "regex" },
      }).ok,
      false,
    );

    const validAdvisor: AdvisorOutput = {
      diagnosis: "Local micro-opts exhausted; parser allocates AST nodes eagerly",
      queuedHypotheses: [
        {
          targetHotspot: "parseExpr()",
          singleMechanism: "flat typed-array AST arena",
          expectedDelta: "-25%",
          rationale: "eliminates GC pressure",
        },
      ],
      confidence: "high",
    };
    assert.equal(validateAdvisorOutput(validAdvisor).ok, true);
    assert.equal(
      validateAdvisorOutput({
        diagnosis: "too many hypotheses",
        queuedHypotheses: [
          validClimber,
          validClimber,
          validClimber,
        ],
      }).ok,
      false,
    );

    assert.equal(
      validateStructuredOutputForRole("sherpa-advisor", validAdvisor).ok,
      true,
    );
    assert.equal(
      validateJsonAgainstSchema(
        { count: 3 },
        {
          type: "object",
          required: ["count"],
          properties: { count: { type: "integer", minimum: 1, maximum: 5 } },
        },
      ).ok,
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// 5. FakeSherpaRunner
// ---------------------------------------------------------------------------

describe("FakeSherpaRunner", () => {
  it("supports queued & role handlers, cwd file mutations, updates, deterministic cost, errors, and prompt-prefix call history", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sherpa-fake-"));
    try {
      const fake = new FakeSherpaRunner({ defaultCostUsd: 0.04, defaultDurationMs: 12 });

      fake.enqueue<ClimberOutput>(
        "sherpa-climber",
        {
          structured: {
            targetHotspot: "sort()",
            singleMechanism: "insertion sort for tiny partitions",
            expectedDelta: "-10%",
            rationale: "reduces recursion overhead",
          },
          costUsd: 0.07,
          updates: [
            { currentTool: "edit", currentAction: "edit src/fast.ts", toolCount: 1 },
            { currentTool: "bash", currentAction: "bash: npm test", toolCount: 2 },
          ],
          writeFiles: {
            "src/fast.ts": "export const fast = true;\n",
            "obsolete.tmp": "delete me",
          },
        },
        async (inv, ctx) => {
          ctx.emitUpdate({ currentTool: "write", recentOutput: `attempt ${ctx.roleCallIndex}` });
          await fs.unlink(path.join(inv.cwd, "obsolete.tmp"));
          return {
            structured: {
              targetHotspot: "sort()",
              singleMechanism: "branchless swap",
              expectedDelta: "-5%",
              rationale: "avoids branch mispredictions",
            },
            costUsd: 0.09,
          };
        },
      );

      fake.onRole<VerifierOutput>("sherpa-verifier", () => ({
        structured: { verdict: "approve", reason: "Clean diff, no reward hack" },
        costUsd: 0.02,
      }));

      const staticPrefix = "=== STATIC CACHED PREFIX ===\nGoal: speed up sort\n";
      const observedUpdates: SubagentUpdate[] = [];

      const r1 = await fake.run<ClimberOutput>({
        role: "sherpa-climber",
        cwd: tmpDir,
        prompt: `${staticPrefix}\nDynamic notes: attempt 1`,
        model: "anthropic/claude-sonnet-4-5:medium",
        timeoutMs: 30_000,
        toolBudget: { soft: 5, hard: 10 }, // stripped even in fake!
        structuredSchema: CLIMBER_OUTPUT_SCHEMA,
        onUpdate: (u) => observedUpdates.push(u),
      });

      assert.equal(r1.ok, true);
      assert.equal(r1.costUsd, 0.07);
      assert.equal(r1.durationMs, 12);
      assert.equal(r1.modelUsed, "anthropic/claude-sonnet-4-5");
      assert.equal(r1.thinkingUsed, "medium");
      assert.equal(observedUpdates.length, 2);
      assert.equal(
        await fs.readFile(path.join(tmpDir, "src/fast.ts"), "utf8"),
        "export const fast = true;\n",
      );

      const r2 = await fake.run<ClimberOutput>({
        role: "sherpa-climber",
        cwd: tmpDir,
        prompt: `${staticPrefix}\nDynamic notes: attempt 2`,
        timeoutMs: 30_000,
        structuredSchema: CLIMBER_OUTPUT_SCHEMA,
        onUpdate: (u) => observedUpdates.push(u),
      });

      assert.equal(r2.ok, true);
      assert.equal(r2.costUsd, 0.09);
      assert.equal(observedUpdates.length, 3);
      await assert.rejects(() => fs.access(path.join(tmpDir, "obsolete.tmp")));

      const v1 = await fake.run<VerifierOutput>({
        role: "sherpa-verifier",
        cwd: tmpDir,
        prompt: "Audit candidate",
        timeoutMs: 15_000,
        structuredSchema: VERIFIER_OUTPUT_SCHEMA,
      });
      assert.equal(v1.ok, true);
      assert.equal(v1.structured?.verdict, "approve");
      assert.equal(v1.costUsd, 0.02);

      // Call history & prompt-prefix cache assertion
      assert.equal(fake.calls.length, 3);
      const climberCalls = fake.getCallsForRole("sherpa-climber");
      assert.equal(climberCalls.length, 2);
      assert.equal(climberCalls[0]!.toolBudget, undefined);
      assert.equal(climberCalls[1]!.roleCallIndex, 1);

      const verifierCalls = fake.getCallsForRole("sherpa-verifier");
      assert.deepEqual(verifierCalls[0]!.toolBudget, { soft: 15, hard: 20 });

      const climberPrompts = fake.getPromptsForRole("sherpa-climber");
      assert.equal(
        climberPrompts[0]!.slice(0, staticPrefix.length),
        climberPrompts[1]!.slice(0, staticPrefix.length),
      );

      // Reject path traversal in writeFiles
      fake.enqueue("sherpa-climber", {
        writeFiles: { "../escape.txt": "nope" },
      });
      const escapeRes = await fake.run({
        role: "sherpa-climber",
        cwd: tmpDir,
        prompt: "Escape test",
        timeoutMs: 5_000,
      });
      assert.equal(escapeRes.ok, false);
      assert.match(escapeRes.error ?? "", /escapes cwd/);

      // Timeout, stall, abort & schema mismatch simulation
      fake.enqueue(
        "sherpa-advisor",
        { timedOut: true, costUsd: 0.01 },
        { stalled: true, costUsd: 0.02 },
        { delayMs: 200, outputText: "should abort" },
        { structured: { bad: true } },
      );

      const tRes = await fake.run({
        role: "sherpa-advisor",
        cwd: tmpDir,
        prompt: "Timeout test",
        timeoutMs: 100,
      });
      assert.equal(tRes.ok, false);
      assert.equal(tRes.aborted, false);
      assert.equal(tRes.stalled, false);
      assert.equal(tRes.costUsd, 0.01);
      assert.match(tRes.error ?? "", /timed out/i);

      const sRes = await fake.run({
        role: "sherpa-advisor",
        cwd: tmpDir,
        prompt: "Stall test",
        timeoutMs: 1_000,
        stallTimeoutMs: 50,
      });
      assert.equal(sRes.ok, false);
      assert.equal(sRes.stalled, true);
      assert.equal(sRes.costUsd, 0.02);

      const ac = new AbortController();
      const abortPromise = fake.run({
        role: "sherpa-advisor",
        cwd: tmpDir,
        prompt: "Abort delay test",
        timeoutMs: 1_000,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort("cancelled in test"), 15);
      const aRes = await abortPromise;
      assert.equal(aRes.ok, false);
      assert.equal(aRes.aborted, true);
      assert.equal(aRes.error, "cancelled in test");

      const badStruct = await fake.run<AdvisorOutput>({
        role: "sherpa-advisor",
        cwd: tmpDir,
        prompt: "Bad schema test",
        timeoutMs: 1_000,
        structuredSchema: ADVISOR_OUTPUT_SCHEMA,
      });
      assert.equal(badStruct.ok, false);
      assert.match(badStruct.error ?? "", /Structured output validation failed/);

      // Unscripted role returns clean failure (not throw)
      const unscripted = await fake.run({
        role: "sherpa-scout",
        cwd: tmpDir,
        prompt: "Unscripted scout",
        timeoutMs: 1_000,
      });
      assert.equal(unscripted.ok, false);
      assert.match(unscripted.error ?? "", /no scripted response/);

      // Dotfile starting with ".." inside cwd is permitted (not treated as path traversal)
      fake.enqueue("sherpa-climber", {
        writeFiles: { "..keep.txt": "safe dotfile" },
        mutateCwd: async (cwd) => {
          await fs.writeFile(path.join(cwd, "mutated.txt"), "via callback");
        },
        outputText: "mutated",
      });
      const dotRes = await fake.run({
        role: "sherpa-climber",
        cwd: tmpDir,
        prompt: "Write dotfile",
        timeoutMs: 1_000,
      });
      assert.equal(dotRes.ok, true);
      assert.equal(
        await fs.readFile(path.join(tmpDir, "..keep.txt"), "utf8"),
        "safe dotfile",
      );
      assert.equal(
        await fs.readFile(path.join(tmpDir, "mutated.txt"), "utf8"),
        "via callback",
      );

      // onAny fallback + reset + dispose
      fake.onAny((inv) => ({
        ok: true,
        outputText: `fallback:${inv.role}`,
        costUsd: 0.01,
        durationMs: 3,
        aborted: false,
        stalled: false,
      }));
      const fbRes = await fake.run({
        role: "sherpa-scout",
        cwd: tmpDir,
        prompt: "Fallback test",
        timeoutMs: 1_000,
      });
      assert.equal(fbRes.ok, true);
      assert.equal(fbRes.outputText, "fallback:sherpa-scout");

      fake.reset({ clearScripts: false });
      assert.equal(fake.calls.length, 0);
      fake.dispose();
      const postDispose = await fake.run({
        role: "sherpa-scout",
        cwd: tmpDir,
        prompt: "After dispose",
        timeoutMs: 1_000,
      });
      assert.equal(postDispose.ok, false);
      assert.equal(postDispose.aborted, true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
