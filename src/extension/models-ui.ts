import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Input,
  Key,
  SelectList,
  SettingsList,
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type SelectItem,
  type SelectListTheme,
  type SettingItem,
  type SettingsListTheme,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { SherpaUserConfig } from "../types.ts";
import {
  formatSherpaModelsSummary,
  getClimberDefaultModelSpec,
  getSherpaConfigValue,
  loadSherpaUserConfig,
  parseModelSpec,
  resolveSherpaConfigPath,
  saveSherpaUserConfig,
  setSherpaConfigKey,
  unsetSherpaConfigKey,
  type SherpaConfigKey,
  type ThinkingLevel,
} from "../user-config.ts";

// ---------------------------------------------------------------------------
// Public Types & Slot Definitions
// ---------------------------------------------------------------------------

export interface AvailableModelInfo {
  readonly id: string;
  /** `true` if model supports reasoning, `false` if non-reasoning, `undefined` if unknown. */
  readonly reasoning?: boolean;
}

export interface ModelsOverlaySlotDef {
  readonly id: SherpaConfigKey | "reset";
  readonly label: string;
  readonly description: string;
  readonly isClimberTier?: boolean;
  readonly defaultsToOff?: boolean;
}

export interface ModelsCommandOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

export interface HandleModelsCommandResult {
  readonly mode: "overlay" | "select" | "text";
  readonly configPath: string;
  readonly text?: string;
}

export interface MinimalOverlayTheme {
  fg?: (token: string, text: string) => string;
  bold?: (text: string) => string;
}

export interface SherpaModelsOverlayOptions {
  readonly availableModels: readonly AvailableModelInfo[];
  readonly sessionModel?: string;
  readonly configOpts?: ModelsCommandOptions;
  readonly theme?: MinimalOverlayTheme;
  readonly onRequestRender?: () => void;
  readonly onClose: () => void;
}

export const SHERPA_MODELS_OVERLAY_SLOTS: ReadonlyArray<ModelsOverlaySlotDef> =
  Object.freeze([
    {
      id: "default",
      label: "Default (all roles)",
      description:
        "Fallback model for Scout, Verifier, and Climber unless overridden below (inherits session model).",
    },
    {
      id: "scout",
      label: "Scout",
      description:
        "Phase 0 target discovery, harness drafting, and baseline roadmap (inherits Default or session model).",
    },
    {
      id: "verifier",
      label: "Verifier",
      description:
        "Fresh-context read-only anti-cheat & correctness audit (inherits Default or session model).",
    },
    {
      id: "climber.default",
      label: "Climber (default)",
      description:
        "Default optimization climber model and fallback for unset fast/deep tiers.",
    },
    {
      id: "climber.fast",
      label: "Climber (fast)",
      description:
        "Fast/cheap greedy climber tier for iterative optimization attempts.",
      isClimberTier: true,
    },
    {
      id: "climber.deep",
      label: "Climber (deep)",
      description:
        "Escalation & Simplify-and-Prove climber tier (inherits Climber default, never downgrades to fast).",
      isClimberTier: true,
    },
    {
      id: "advisor",
      label: "Advisor (off by default)",
      description:
        "Optional stronger read-only model for plateau diagnosis when deep stalls (off unless explicitly set).",
      defaultsToOff: true,
    },
    {
      id: "reset",
      label: "Reset all to inherit",
      description:
        "Clear all model overrides (roles inherit active Pi session model; Advisor resets to off).",
    },
  ]);

const REASONING_PICKER_OPTIONS: ReadonlyArray<{
  readonly value: "default" | ThinkingLevel;
  readonly label: string;
  readonly hotkey: string;
  readonly description: string;
}> = Object.freeze([
  {
    value: "default",
    label: "default",
    hotkey: "d",
    description: "Inherit model default reasoning",
  },
  {
    value: "off",
    label: "off",
    hotkey: "o",
    description: "Disable reasoning",
  },
  {
    value: "minimal",
    label: "minimal",
    hotkey: "i",
    description: "Minimal reasoning effort",
  },
  {
    value: "low",
    label: "low",
    hotkey: "l",
    description: "Fast, low reasoning effort",
  },
  {
    value: "medium",
    label: "medium",
    hotkey: "m",
    description: "Balanced reasoning effort",
  },
  {
    value: "high",
    label: "high",
    hotkey: "h",
    description: "Deep reasoning effort",
  },
  {
    value: "xhigh",
    label: "xhigh",
    hotkey: "x",
    description: "Extended high reasoning effort",
  },
  {
    value: "max",
    label: "max",
    hotkey: "a",
    description: "Maximum reasoning effort",
  },
]);

const SELECT_FALLBACK_SLOTS: ReadonlyArray<{
  readonly key: SherpaConfigKey;
  readonly label: string;
  readonly promptLabel: string;
}> = Object.freeze([
  {
    key: "default",
    label: "Default (all roles)",
    promptLabel: "default model",
  },
  {
    key: "scout",
    label: "Scout",
    promptLabel: "scout model",
  },
  {
    key: "verifier",
    label: "Verifier",
    promptLabel: "verifier model",
  },
  {
    key: "climber.default",
    label: "Climber (default)",
    promptLabel: "climber default model",
  },
  {
    key: "climber.fast",
    label: "Climber (fast)",
    promptLabel: "climber fast model",
  },
  {
    key: "climber.deep",
    label: "Climber (deep)",
    promptLabel: "climber deep model",
  },
  {
    key: "advisor",
    label: "Advisor (off by default)",
    promptLabel: "advisor model",
  },
]);

// ---------------------------------------------------------------------------
// Helpers: Session Model, Available Models & Slot Formatting
// ---------------------------------------------------------------------------

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function getSessionModelLabel(
  ctx: Pick<ExtensionContext, "model"> | Record<string, unknown>,
): string | undefined {
  try {
    const rec = (
      ctx as {
        model?: { provider?: unknown; id?: unknown } | string;
      }
    ).model;
    if (typeof rec === "string" && rec.trim().length > 0) {
      return rec.trim();
    }
    if (rec && typeof rec === "object") {
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const provider =
        typeof rec.provider === "string" ? rec.provider.trim() : "";
      if (id) {
        return provider ? `${provider}/${id}` : id;
      }
    }
  } catch {
    // Ignore unavailable session model metadata.
  }
  return undefined;
}

export function getAvailableModels(
  ctx: Pick<ExtensionContext, "modelRegistry"> | Record<string, unknown>,
): AvailableModelInfo[] {
  try {
    const registry = (
      ctx as {
        modelRegistry?: { getAvailable?: () => unknown };
      }
    ).modelRegistry;
    const avail = registry?.getAvailable?.();
    if (!Array.isArray(avail)) {
      return [];
    }
    const out: AvailableModelInfo[] = [];
    const seen = new Set<string>();
    for (const item of avail) {
      let id: string | undefined;
      let reasoning: boolean | undefined;
      if (typeof item === "string") {
        id = item.trim();
      } else if (item && typeof item === "object") {
        const rec = item as {
          provider?: unknown;
          id?: unknown;
          reasoning?: unknown;
        };
        if (typeof rec.id === "string" && rec.id.trim().length > 0) {
          id =
            typeof rec.provider === "string" && rec.provider.trim().length > 0
              ? `${rec.provider.trim()}/${rec.id.trim()}`
              : rec.id.trim();
        }
        if (typeof rec.reasoning === "boolean") {
          reasoning = rec.reasoning;
        }
      }
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push({
          id,
          ...(reasoning !== undefined ? { reasoning } : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function isModelReasoningCapable(
  modelId: string,
  availableModels: readonly AvailableModelInfo[],
): boolean {
  const found = availableModels.find((m) => m.id === modelId);
  if (found && typeof found.reasoning === "boolean") {
    return found.reasoning;
  }
  // Allow reasoning selection for custom/unlisted models so power users are not blocked.
  return true;
}

export function formatOverlaySlotValue(
  config: SherpaUserConfig,
  slot: ModelsOverlaySlotDef,
  sessionModel?: string,
): string {
  if (slot.id === "reset") {
    return "";
  }
  const explicit = getSherpaConfigValue(config, slot.id);
  if (explicit) {
    return explicit;
  }
  if (slot.defaultsToOff || slot.id === "advisor") {
    return "off";
  }

  const sessionLabel = sessionModel
    ? `inherit (${sessionModel})`
    : "inherit (session)";
  if (slot.isClimberTier) {
    const climberDefault = getClimberDefaultModelSpec(config.models?.climber);
    if (climberDefault) {
      return `inherit → Climber (${climberDefault})`;
    }
    if (config.models?.default) {
      return `inherit (${config.models.default})`;
    }
    return sessionLabel;
  }
  if (slot.id !== "default" && config.models?.default) {
    return `inherit (${config.models.default})`;
  }
  return sessionLabel;
}

function filterModelPickerItems(
  allItems: readonly SelectItem[],
  filter: string,
): SelectItem[] {
  const tokens = filter
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) {
    return [...allItems];
  }
  return allItems.filter((item) => {
    const valuePart =
      item.value === "__inherit__" ||
      item.value === "__clear__" ||
      item.value === "__custom__"
        ? ""
        : item.value;
    const haystack =
      `${item.label} ${valuePart} ${item.description ?? ""}`.toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

function extractFilterTextInput(data: string): string | undefined {
  if (!data || isKeyRelease(data)) {
    return undefined;
  }
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined && decoded.length > 0) {
    return decoded;
  }
  if (!/[\x00-\x1f\x7f\x1b]/.test(data)) {
    return data;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Interactive Overlay Component (`/sherpa models`)
// ---------------------------------------------------------------------------

type ActiveSubView =
  | { readonly kind: "none" }
  | {
      readonly kind: "model_picker";
      readonly slot: ModelsOverlaySlotDef;
      readonly allItems: SelectItem[];
      readonly filteredItems: SelectItem[];
      readonly filter: string;
      readonly list: SelectList;
    }
  | {
      readonly kind: "custom_input";
      readonly slot: ModelsOverlaySlotDef;
      readonly input: Input;
      readonly error?: string;
    }
  | {
      readonly kind: "reasoning_picker";
      readonly slot: ModelsOverlaySlotDef;
      readonly modelId: string;
      readonly list: SelectList;
    };

export class SherpaModelsOverlayComponent implements Component {
  private readonly availableModels: readonly AvailableModelInfo[];
  private readonly sessionModel?: string;
  private readonly configOpts?: ModelsCommandOptions;
  private readonly theme?: MinimalOverlayTheme;
  private readonly onRequestRender?: () => void;
  private readonly onClose: () => void;

  private readonly settingsList: SettingsList;
  private selectedSlotIndex = 0;
  private subView: ActiveSubView = { kind: "none" };
  private statusNotice?: { readonly text: string; readonly isError?: boolean };

  constructor(opts: SherpaModelsOverlayOptions) {
    this.availableModels = opts.availableModels;
    this.sessionModel = opts.sessionModel;
    this.configOpts = opts.configOpts;
    this.theme = opts.theme;
    this.onRequestRender = opts.onRequestRender;
    this.onClose = opts.onClose;

    const fg = (token: string, text: string): string =>
      this.theme?.fg ? this.theme.fg(token, text) : text;
    const bold = (text: string): string =>
      this.theme?.bold ? this.theme.bold(text) : text;

    const settingsTheme: SettingsListTheme = {
      label: (text, selected) => (selected ? bold(fg("accent", text)) : text),
      value: (text, selected) =>
        selected ? fg("accent", text) : fg("muted", text),
      description: (text) => fg("dim", text),
      cursor: fg("accent", "▸ "),
      hint: () => "",
    };

    const cfg = this.loadConfigSafe();
    const items: SettingItem[] = SHERPA_MODELS_OVERLAY_SLOTS.map((slot) => ({
      id: slot.id,
      label: slot.label,
      description: slot.description,
      currentValue: formatOverlaySlotValue(cfg, slot, this.sessionModel),
    }));

    this.settingsList = new SettingsList(
      items,
      SHERPA_MODELS_OVERLAY_SLOTS.length + 1,
      settingsTheme,
      () => {},
      () => this.onClose(),
    );
  }

  private loadConfigSafe(): SherpaUserConfig {
    try {
      return loadSherpaUserConfig(
        this.configOpts?.env,
        this.configOpts?.homeDir,
      );
    } catch (err) {
      this.statusNotice = { text: formatError(err), isError: true };
      return {};
    }
  }

  private getSelectListTheme(): SelectListTheme {
    const fg = (token: string, text: string): string =>
      this.theme?.fg ? this.theme.fg(token, text) : text;
    const bold = (text: string): string =>
      this.theme?.bold ? this.theme.bold(text) : text;
    return {
      selectedPrefix: (text) => fg("accent", text),
      selectedText: (text) => bold(fg("accent", text)),
      description: (text) => fg("dim", text),
      scrollInfo: (text) => fg("dim", text),
      noMatch: (text) => fg("dim", text),
    };
  }

  private syncSelectedIndexFromSettingsList(): void {
    const idx = (this.settingsList as unknown as { selectedIndex?: unknown })
      .selectedIndex;
    if (
      typeof idx === "number" &&
      idx >= 0 &&
      idx < SHERPA_MODELS_OVERLAY_SLOTS.length
    ) {
      this.selectedSlotIndex = idx;
    }
  }

  getSelectedSlot(): ModelsOverlaySlotDef {
    this.syncSelectedIndexFromSettingsList();
    return (
      SHERPA_MODELS_OVERLAY_SLOTS[this.selectedSlotIndex] ??
      SHERPA_MODELS_OVERLAY_SLOTS[0]!
    );
  }

  getActiveSubViewKind(): ActiveSubView["kind"] {
    return this.subView.kind;
  }

  canEditReasoningForSelectedSlot(): boolean {
    const slot = this.getSelectedSlot();
    if (slot.id === "reset") {
      return false;
    }
    const cfg = this.loadConfigSafe();
    const raw = getSherpaConfigValue(cfg, slot.id);
    if (!raw) {
      return false;
    }
    try {
      const parsed = parseModelSpec(raw, {
        allowAdvisorOff: slot.id === "advisor",
      });
      if (!parsed.model) {
        return false;
      }
      return isModelReasoningCapable(parsed.model, this.availableModels);
    } catch {
      return false;
    }
  }

  private isOffByDefaultSlot(slot: ModelsOverlaySlotDef): boolean {
    return Boolean(slot.defaultsToOff || slot.id === "advisor");
  }

  private refreshValues(): void {
    const cfg = this.loadConfigSafe();
    for (const slot of SHERPA_MODELS_OVERLAY_SLOTS) {
      this.settingsList.updateValue(
        slot.id,
        formatOverlaySlotValue(cfg, slot, this.sessionModel),
      );
    }
    this.onRequestRender?.();
  }

  private saveSlotSpec(slot: ModelsOverlaySlotDef, spec: string): void {
    if (slot.id === "reset") {
      return;
    }
    try {
      const current = loadSherpaUserConfig(
        this.configOpts?.env,
        this.configOpts?.homeDir,
      );
      const updated = setSherpaConfigKey(current, slot.id, spec);
      saveSherpaUserConfig(
        updated,
        this.configOpts?.env,
        this.configOpts?.homeDir,
      );
      const savedVal = getSherpaConfigValue(updated, slot.id);
      const clearedLabel = this.isOffByDefaultSlot(slot) ? "off" : "inherit";
      this.statusNotice = {
        text: savedVal
          ? `${slot.label.trim()} → ${savedVal}`
          : `${slot.label.trim()} → ${clearedLabel}`,
      };
      this.subView = { kind: "none" };
      this.refreshValues();
    } catch (err) {
      this.statusNotice = { text: formatError(err), isError: true };
      this.onRequestRender?.();
    }
  }

  private clearSlot(slot: ModelsOverlaySlotDef): void {
    if (slot.id === "reset") {
      return;
    }
    try {
      const current = loadSherpaUserConfig(
        this.configOpts?.env,
        this.configOpts?.homeDir,
      );
      const updated = unsetSherpaConfigKey(current, slot.id);
      saveSherpaUserConfig(
        updated,
        this.configOpts?.env,
        this.configOpts?.homeDir,
      );
      const clearedLabel = this.isOffByDefaultSlot(slot) ? "off" : "inherit";
      this.statusNotice = { text: `${slot.label.trim()} → ${clearedLabel}` };
      this.subView = { kind: "none" };
      this.refreshValues();
    } catch (err) {
      this.statusNotice = { text: formatError(err), isError: true };
      this.onRequestRender?.();
    }
  }

  private resetAll(): void {
    try {
      saveSherpaUserConfig(
        {},
        this.configOpts?.env,
        this.configOpts?.homeDir,
      );
      this.statusNotice = {
        text: "All slots reset (roles inherit session model; Advisor off).",
      };
      this.subView = { kind: "none" };
      this.refreshValues();
    } catch (err) {
      this.statusNotice = { text: formatError(err), isError: true };
      this.onRequestRender?.();
    }
  }

  private openReasoningPicker(
    slot: ModelsOverlaySlotDef,
    modelId: string,
  ): void {
    const items: SelectItem[] = REASONING_PICKER_OPTIONS.map((opt) => ({
      value: opt.value,
      label: `[${opt.hotkey}] ${opt.label}`,
      description: opt.description,
    }));
    const list = new SelectList(items, items.length, this.getSelectListTheme());
    list.onSelect = (item) => {
      const spec =
        item.value === "default" ? modelId : `${modelId}:${item.value}`;
      this.saveSlotSpec(slot, spec);
    };
    list.onCancel = () => {
      this.subView = { kind: "none" };
      this.onRequestRender?.();
    };
    this.subView = { kind: "reasoning_picker", slot, modelId, list };
    this.onRequestRender?.();
  }

  private openCustomInput(slot: ModelsOverlaySlotDef): void {
    const isOffSlot = this.isOffByDefaultSlot(slot);
    const input = new Input({
      placeholder: isOffSlot
        ? "provider/model[:thinking] or off (blank keeps current)"
        : "provider/model[:thinking] (blank keeps current)",
    });
    input.focused = true;
    input.onSubmit = (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        this.subView = { kind: "none" };
        this.onRequestRender?.();
        return;
      }
      try {
        if (slot.id !== "reset") {
          const preview = setSherpaConfigKey({}, slot.id, trimmed);
          const normalized = getSherpaConfigValue(preview, slot.id);
          if (normalized === undefined) {
            this.clearSlot(slot);
            return;
          }
          const parsed = parseModelSpec(normalized, {
            allowAdvisorOff: slot.id === "advisor",
          });
          if (!parsed.model) {
            throw new Error("Missing model ID");
          }
          if (
            parsed.thinking !== undefined ||
            !isModelReasoningCapable(parsed.model, this.availableModels)
          ) {
            this.saveSlotSpec(slot, normalized);
          } else {
            this.openReasoningPicker(slot, parsed.model);
          }
        }
      } catch (err) {
        this.subView = {
          kind: "custom_input",
          slot,
          input,
          error: formatError(err),
        };
        this.onRequestRender?.();
      }
    };
    input.onEscape = () => {
      this.subView = { kind: "none" };
      this.onRequestRender?.();
    };
    this.subView = { kind: "custom_input", slot, input };
    this.onRequestRender?.();
  }

  private buildModelPickerList(
    slot: ModelsOverlaySlotDef,
    items: SelectItem[],
  ): SelectList {
    const list = new SelectList(
      items,
      Math.min(12, Math.max(1, items.length)),
      this.getSelectListTheme(),
    );
    list.onSelect = (item) => {
      if (item.value === "__inherit__" || item.value === "__clear__") {
        this.clearSlot(slot);
        return;
      }
      if (item.value === "__custom__") {
        this.openCustomInput(slot);
        return;
      }
      const modelId = item.value;
      if (isModelReasoningCapable(modelId, this.availableModels)) {
        this.openReasoningPicker(slot, modelId);
      } else {
        this.saveSlotSpec(slot, modelId);
      }
    };
    list.onCancel = () => {
      this.subView = { kind: "none" };
      this.onRequestRender?.();
    };
    return list;
  }

  private updateModelPickerFilter(nextFilter: string): void {
    if (this.subView.kind !== "model_picker") {
      return;
    }
    const filteredItems = filterModelPickerItems(
      this.subView.allItems,
      nextFilter,
    );
    const list = this.buildModelPickerList(this.subView.slot, filteredItems);
    this.subView = {
      kind: "model_picker",
      slot: this.subView.slot,
      allItems: this.subView.allItems,
      filteredItems,
      filter: nextFilter,
      list,
    };
    this.onRequestRender?.();
  }

  private openModelPicker(slot: ModelsOverlaySlotDef): void {
    if (slot.id === "reset") {
      this.resetAll();
      return;
    }

    const clearItem: SelectItem = this.isOffByDefaultSlot(slot)
      ? {
          value: "__clear__",
          label: "Off (disabled)",
          description:
            "Disable advisor consultations (default; zero extra calls/cost)",
        }
      : {
          value: "__inherit__",
          label: "Inherit (clear override)",
          description: slot.isClimberTier
            ? "Inherit from Climber (default), Default, or active session"
            : slot.id === "default"
              ? "Inherit active Pi session model"
              : "Inherit from Default (all roles) or active Pi session",
        };

    const allItems: SelectItem[] = [
      clearItem,
      {
        value: "__custom__",
        label: "Custom provider/model...",
        description:
          "Type an explicit provider/model or provider/model:thinking",
      },
      ...this.availableModels.map((m) => ({
        value: m.id,
        label: m.id,
        ...(m.reasoning === true
          ? { description: "reasoning" }
          : m.reasoning === false
            ? { description: "standard" }
            : {}),
      })),
    ];

    const list = this.buildModelPickerList(slot, allItems);
    this.subView = {
      kind: "model_picker",
      slot,
      allItems,
      filteredItems: allItems,
      filter: "",
      list,
    };
    this.onRequestRender?.();
  }

  invalidate(): void {
    this.settingsList.invalidate();
  }

  handleInput(data: string): void {
    if (this.subView.kind === "custom_input") {
      this.subView.input.handleInput(data);
      this.onRequestRender?.();
      return;
    }

    if (this.subView.kind === "model_picker") {
      if (isKeyRelease(data)) {
        return;
      }
      if (matchesKey(data, Key.escape)) {
        if (this.subView.filter.length > 0) {
          this.updateModelPickerFilter("");
        } else {
          this.subView = { kind: "none" };
          this.onRequestRender?.();
        }
        return;
      }
      if (matchesKey(data, Key.ctrl("c"))) {
        this.subView = { kind: "none" };
        this.onRequestRender?.();
        return;
      }
      if (matchesKey(data, Key.ctrl("u"))) {
        if (this.subView.filter.length > 0) {
          this.updateModelPickerFilter("");
        }
        return;
      }
      if (matchesKey(data, Key.backspace)) {
        if (this.subView.filter.length > 0) {
          const next = Array.from(this.subView.filter).slice(0, -1).join("");
          this.updateModelPickerFilter(next);
        }
        return;
      }
      if (
        matchesKey(data, Key.up) ||
        matchesKey(data, Key.down) ||
        matchesKey(data, Key.pageUp) ||
        matchesKey(data, Key.pageDown) ||
        matchesKey(data, Key.enter) ||
        matchesKey(data, Key.return)
      ) {
        if (this.subView.filteredItems.length > 0) {
          this.subView.list.handleInput(data);
          this.onRequestRender?.();
        }
        return;
      }
      const text = extractFilterTextInput(data);
      if (text !== undefined) {
        if (this.subView.filter.length === 0 && text.trim().length === 0) {
          return;
        }
        this.updateModelPickerFilter(this.subView.filter + text);
        return;
      }
      if (this.subView.filteredItems.length > 0) {
        this.subView.list.handleInput(data);
        this.onRequestRender?.();
      }
      return;
    }

    if (this.subView.kind === "reasoning_picker") {
      if (isKeyRelease(data)) {
        return;
      }
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        this.subView = { kind: "none" };
        this.onRequestRender?.();
        return;
      }
      const lower = data.length === 1 ? data.toLowerCase() : "";
      const hotkeyMatch = REASONING_PICKER_OPTIONS.find(
        (opt) => opt.hotkey === lower,
      );
      if (hotkeyMatch) {
        const { slot, modelId } = this.subView;
        const spec =
          hotkeyMatch.value === "default"
            ? modelId
            : `${modelId}:${hotkeyMatch.value}`;
        this.saveSlotSpec(slot, spec);
        return;
      }
      this.subView.list.handleInput(data);
      this.onRequestRender?.();
      return;
    }

    if (isKeyRelease(data)) {
      return;
    }

    // Main SettingsList view
    this.syncSelectedIndexFromSettingsList();
    const slot = this.getSelectedSlot();

    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.onClose();
      return;
    }

    if (
      matchesKey(data, Key.enter) ||
      matchesKey(data, Key.return) ||
      data === " "
    ) {
      this.openModelPicker(slot);
      return;
    }

    if (matchesKey(data, Key.backspace)) {
      if (slot.id !== "reset") {
        this.clearSlot(slot);
      }
      return;
    }

    if (data === "r" || data === "R") {
      if (slot.id !== "reset" && this.canEditReasoningForSelectedSlot()) {
        const cfg = this.loadConfigSafe();
        const raw = getSherpaConfigValue(cfg, slot.id);
        if (raw) {
          const parsed = parseModelSpec(raw, {
            allowAdvisorOff: slot.id === "advisor",
          });
          if (parsed.model) {
            this.openReasoningPicker(slot, parsed.model);
          }
        }
      }
      return;
    }

    this.settingsList.handleInput(data);
    this.syncSelectedIndexFromSettingsList();
    this.onRequestRender?.();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const innerX = Math.max(0, event.x - 2);
    if (this.subView.kind === "model_picker") {
      if (this.subView.filteredItems.length === 0) {
        return undefined;
      }
      const y = event.y - 5;
      if (y < 0) {
        return undefined;
      }
      const res = this.subView.list.handleMouse({ ...event, x: innerX, y });
      if (res) {
        this.onRequestRender?.();
      }
      return res;
    }
    if (this.subView.kind === "reasoning_picker") {
      const y = event.y - 4;
      if (y < 0) {
        return undefined;
      }
      const res = this.subView.list.handleMouse({ ...event, x: innerX, y });
      if (res) {
        this.onRequestRender?.();
      }
      return res;
    }
    if (this.subView.kind === "custom_input") {
      const y = event.y - 5;
      if (y !== 0) {
        return undefined;
      }
      const res = this.subView.input.handleMouse({ ...event, x: innerX, y });
      if (res) {
        this.onRequestRender?.();
      }
      return res;
    }

    const y = event.y - 3;
    if (y < 0) {
      return undefined;
    }
    const res = this.settingsList.handleMouse({ ...event, x: innerX, y });
    this.syncSelectedIndexFromSettingsList();
    if (res?.handled && event.button === "left" && event.type === "click") {
      this.openModelPicker(this.getSelectedSlot());
      return { handled: true };
    }
    if (res) {
      this.onRequestRender?.();
    }
    return res;
  }

  private padOrClampToWidth(line: string, targetWidth: number): string {
    const limit = Math.max(0, Math.floor(targetWidth));
    if (limit === 0) {
      return "";
    }
    const vw = visibleWidth(line);
    if (vw === limit) {
      return line;
    }
    if (vw < limit) {
      return `${line}${" ".repeat(limit - vw)}`;
    }
    const truncated = truncateToWidth(line, limit, "…");
    const tw = visibleWidth(truncated);
    return tw < limit ? `${truncated}${" ".repeat(limit - tw)}` : truncated;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(30, Math.floor(width));
    const innerWidth = Math.max(10, safeWidth - 4);
    const fg = (token: string, text: string): string => {
      if (!this.theme?.fg) {
        return text;
      }
      try {
        return this.theme.fg(token, text);
      } catch {
        if (token === "borderMuted") {
          try {
            return this.theme.fg("dim", text);
          } catch {
            return text;
          }
        }
        return text;
      }
    };
    const bold = (text: string): string =>
      this.theme?.bold ? this.theme.bold(text) : text;

    const side = fg("borderMuted", "│");
    const boxLine = (content: string): string =>
      `${side} ${this.padOrClampToWidth(content, innerWidth)} ${side}`;
    const divider = fg(
      "borderMuted",
      `├${"─".repeat(Math.max(0, safeWidth - 2))}┤`,
    );
    const bottomBorder = fg(
      "borderMuted",
      `└${"─".repeat(Math.max(0, safeWidth - 2))}┘`,
    );

    const titlePlain = "pi-sherpa Models";
    const fillCount = Math.max(1, safeWidth - 4 - visibleWidth(titlePlain) - 1);
    const topBorder = this.padOrClampToWidth(
      fg("borderMuted", "┌─ ") +
        bold(fg("accent", titlePlain)) +
        fg("borderMuted", ` ${"─".repeat(fillCount)}┐`),
      safeWidth,
    );

    const sessionSubtitle = this.sessionModel
      ? fg("dim", `Session: ${this.sessionModel}`)
      : fg("dim", "All roles inherit active session model by default");

    const lines: string[] = [topBorder, boxLine(sessionSubtitle), divider];

    if (this.subView.kind === "model_picker") {
      lines.push(
        boxLine(bold(`Select model for ${this.subView.slot.label.trim()}`)),
      );
      const filterLine =
        this.subView.filter.length > 0
          ? `${fg("accent", "Filter:")} ${this.subView.filter}${fg("accent", "▏")}  ${fg("dim", `(${this.subView.filteredItems.length}/${this.subView.allItems.length})`)}`
          : fg("dim", "Filter: type to search models…");
      lines.push(boxLine(filterLine));
      if (this.subView.filteredItems.length === 0) {
        lines.push(
          boxLine(
            fg("dim", `  No matching models for "${this.subView.filter}"`),
          ),
        );
      } else {
        for (const row of this.subView.list.render(innerWidth)) {
          lines.push(boxLine(row));
        }
      }
      lines.push(divider);
      const pickerHint =
        this.subView.filter.length > 0
          ? "[↑/↓ navigate]  [Enter choose]  [Backspace delete]  [Esc clear filter]"
          : "[type to filter]  [↑/↓ navigate]  [Enter choose]  [Esc back]";
      lines.push(boxLine(fg("dim", pickerHint)));
      lines.push(bottomBorder);
      return lines;
    }

    if (this.subView.kind === "custom_input") {
      lines.push(
        boxLine(bold(`Custom model for ${this.subView.slot.label.trim()}`)),
      );
      lines.push(
        boxLine(
          fg(
            "dim",
            "Enter provider/model or provider/model:thinking (blank keeps current)",
          ),
        ),
      );
      for (const row of this.subView.input.render(innerWidth)) {
        lines.push(boxLine(row));
      }
      if (this.subView.error) {
        lines.push(boxLine(fg("error", this.subView.error)));
      }
      lines.push(divider);
      lines.push(boxLine(fg("dim", "[Enter save]  [Esc cancel]")));
      lines.push(bottomBorder);
      return lines;
    }

    if (this.subView.kind === "reasoning_picker") {
      lines.push(
        boxLine(
          bold(
            `Reasoning for ${this.subView.slot.label.trim()} (${this.subView.modelId})`,
          ),
        ),
      );
      for (const row of this.subView.list.render(innerWidth)) {
        lines.push(boxLine(row));
      }
      lines.push(divider);
      lines.push(
        boxLine(
          fg("dim", "[d/o/i/l/m/h/x/a quick-pick]  [Enter select]  [Esc back]"),
        ),
      );
      lines.push(bottomBorder);
      return lines;
    }

    // Main SettingsList view — strip SettingsList's built-in trailing hint/blank lines
    const rawSettingsLines = this.settingsList
      .render(innerWidth)
      .filter((line) => !/enter\/space to change/i.test(line));
    while (
      rawSettingsLines.length > 0 &&
      rawSettingsLines[rawSettingsLines.length - 1]!.trim().length === 0
    ) {
      rawSettingsLines.pop();
    }
    for (const row of rawSettingsLines) {
      lines.push(boxLine(row));
    }

    if (this.statusNotice) {
      lines.push(boxLine(""));
      lines.push(
        boxLine(
          fg(
            this.statusNotice.isError ? "error" : "success",
            `  ${this.statusNotice.text}`,
          ),
        ),
      );
    }

    const canReason = this.canEditReasoningForSelectedSlot();
    const slot = this.getSelectedSlot();
    const clearHint = this.isOffByDefaultSlot(slot)
      ? "[Backspace off]"
      : "[Backspace inherit]";
    const hints = [
      "[Enter/Space select]",
      ...(canReason ? ["[r reasoning]"] : []),
      ...(slot.id !== "reset" ? [clearHint] : []),
      "[Esc close]",
    ];
    lines.push(divider);
    lines.push(boxLine(fg("dim", hints.join("  "))));
    lines.push(bottomBorder);
    return lines;
  }
}

// ---------------------------------------------------------------------------
// Select-Dialog Fallback (RPC / UI without ctx.ui.custom)
// ---------------------------------------------------------------------------

function formatFallbackMenuValue(
  config: SherpaUserConfig,
  key: SherpaConfigKey,
): string {
  const current = getSherpaConfigValue(config, key);
  if (current) {
    return current;
  }
  if (key === "advisor") {
    return "off";
  }
  if (key === "climber.fast" || key === "climber.deep") {
    const climberDefault = getClimberDefaultModelSpec(config.models?.climber);
    if (climberDefault) {
      return `inherit → Climber (${climberDefault})`;
    }
  }
  if (key !== "default" && config.models?.default) {
    return `inherit (${config.models.default})`;
  }
  return "inherit session";
}

async function editModelSlotFallback(
  ctx: ExtensionContext,
  item: (typeof SELECT_FALLBACK_SLOTS)[number],
  opts?: ModelsCommandOptions,
): Promise<void> {
  const cfg = loadSherpaUserConfig(opts?.env, opts?.homeDir);
  const current = getSherpaConfigValue(cfg, item.key);
  const isAdvisor = item.key === "advisor";
  const defaultLabel = isAdvisor ? "off" : "inherit";
  const keepOpt = `Keep current (${current ?? defaultLabel})`;
  const clearOpt = isAdvisor ? "Off (disabled)" : "Inherit (clear override)";
  const customOpt = "Custom provider/model[:thinking]...";
  const availableModels = getAvailableModels(ctx);

  const choice = await ctx.ui.select(`Select ${item.promptLabel}`, [
    keepOpt,
    clearOpt,
    customOpt,
    ...availableModels.map((m) => m.id),
    "Cancel",
  ]);
  if (!choice || choice === "Cancel" || choice === keepOpt) {
    return;
  }

  try {
    if (choice === clearOpt) {
      const saved = saveSherpaUserConfig(
        unsetSherpaConfigKey(
          loadSherpaUserConfig(opts?.env, opts?.homeDir),
          item.key,
        ),
        opts?.env,
        opts?.homeDir,
      );
      ctx.ui.notify(
        isAdvisor
          ? `Disabled advisor in ${saved}.`
          : `Cleared ${item.key} in ${saved}.`,
        "info",
      );
      return;
    }

    let spec: string = choice;
    if (choice === customOpt) {
      const raw = await ctx.ui.input(
        `Enter ${item.promptLabel} (provider/model or provider/model:high; blank keeps ${current ?? defaultLabel})`,
        isAdvisor
          ? "provider/model[:thinking] or off"
          : "provider/model[:thinking]",
      );
      if (raw === undefined || raw.trim().length === 0) {
        return;
      }
      spec = raw.trim();
    } else if (
      availableModels.some((m) => m.id === choice && m.reasoning === true)
    ) {
      const reasoningChoice = await ctx.ui.select(
        `Select reasoning for ${choice}`,
        ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
      );
      if (!reasoningChoice) {
        return;
      }
      if (reasoningChoice !== "default") {
        spec = `${choice}:${reasoningChoice}`;
      }
    }

    const updated = setSherpaConfigKey(
      loadSherpaUserConfig(opts?.env, opts?.homeDir),
      item.key,
      spec,
    );
    const saved = saveSherpaUserConfig(updated, opts?.env, opts?.homeDir);
    const normalized = getSherpaConfigValue(updated, item.key);
    ctx.ui.notify(
      normalized !== undefined
        ? `Updated ${item.key} = ${normalized} in ${saved}.`
        : isAdvisor
          ? `Disabled advisor in ${saved}.`
          : `Cleared ${item.key} in ${saved}.`,
      "info",
    );
  } catch (err) {
    ctx.ui.notify(formatError(err), "error");
  }
}

async function runSelectFallbackWizard(
  ctx: ExtensionContext,
  opts?: ModelsCommandOptions,
): Promise<void> {
  const configPath = resolveSherpaConfigPath(opts?.env, opts?.homeDir);
  const sessionModel = getSessionModelLabel(ctx);

  while (true) {
    const cfg = loadSherpaUserConfig(opts?.env, opts?.homeDir);
    const labelToItem = new Map<
      string,
      (typeof SELECT_FALLBACK_SLOTS)[number]
    >();
    const slotOptions: string[] = [];

    for (const item of SELECT_FALLBACK_SLOTS) {
      const label = `${item.label}: ${formatFallbackMenuValue(cfg, item.key)}`;
      labelToItem.set(label, item);
      slotOptions.push(label);
    }

    const showLabel = "Show effective models";
    const resetLabel = "Reset all to inherit";
    const choice = await ctx.ui.select(`pi-sherpa models (${configPath})`, [
      ...slotOptions,
      showLabel,
      resetLabel,
      "Done",
    ]);
    if (!choice || choice === "Done") {
      return;
    }

    const item = labelToItem.get(choice);
    if (item) {
      await editModelSlotFallback(ctx, item, opts);
      continue;
    }

    if (choice === showLabel) {
      ctx.ui.notify(
        formatSherpaModelsSummary(cfg, sessionModel, configPath),
        "info",
      );
      continue;
    }

    if (choice === resetLabel) {
      const confirmed = await ctx.ui.confirm(
        "Reset pi-sherpa models?",
        `Clear all saved model overrides in ${configPath}?`,
      );
      if (confirmed) {
        const saved = saveSherpaUserConfig({}, opts?.env, opts?.homeDir);
        ctx.ui.notify(`Reset pi-sherpa models (${saved}).`, "info");
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Command Entrypoint: `/sherpa models`
// ---------------------------------------------------------------------------

/**
 * Handles `/sherpa models`:
 * - In TUI (`ctx.hasUI && ctx.ui.custom`), opens the interactive `SherpaModelsOverlayComponent` overlay.
 * - In non-TUI UI modes (`ctx.hasUI` without `ctx.ui.custom`, e.g. RPC), runs a select-dialog fallback wizard.
 * - When `!ctx.hasUI` (headless / `pi -p`), emits a clean text summary via `ctx.ui.notify` and returns it.
 */
export async function handleModelsCommand(
  ctx: ExtensionContext,
  opts?: ModelsCommandOptions,
): Promise<HandleModelsCommandResult> {
  const configPath = resolveSherpaConfigPath(opts?.env, opts?.homeDir);
  const sessionModel = getSessionModelLabel(ctx);

  if (!ctx.hasUI) {
    let text: string;
    try {
      const cfg = loadSherpaUserConfig(opts?.env, opts?.homeDir);
      text = `${formatSherpaModelsSummary(cfg, sessionModel, configPath)}\n\nInteractive /sherpa models overlay requires a TUI session.`;
      ctx.ui?.notify?.(text, "info");
    } catch (err) {
      text = `Failed to load pi-sherpa models (${configPath}): ${formatError(err)}`;
      ctx.ui?.notify?.(text, "error");
    }
    return { mode: "text", configPath, text };
  }

  const canUseCustomOverlay =
    typeof ctx.ui?.custom === "function" &&
    (ctx.mode === "tui" || ctx.mode === undefined);

  if (canUseCustomOverlay) {
    const availableModels = getAvailableModels(ctx);
    await ctx.ui.custom<void>(
      (tui, theme, _keybindings, done) =>
        new SherpaModelsOverlayComponent({
          availableModels,
          sessionModel,
          configOpts: opts,
          theme: theme as unknown as MinimalOverlayTheme,
          onRequestRender: () => tui.requestRender(),
          onClose: () => done(undefined),
        }),
      {
        overlay: true,
        overlayOptions: {
          width: "80%",
          maxHeight: "85%",
          anchor: "center",
        },
      },
    );
    return { mode: "overlay", configPath };
  }

  if (typeof ctx.ui?.select === "function") {
    try {
      await runSelectFallbackWizard(ctx, opts);
      return { mode: "select", configPath };
    } catch (err) {
      const text = `Failed to load pi-sherpa models (${configPath}): ${formatError(err)}`;
      ctx.ui?.notify?.(text, "error");
      return { mode: "text", configPath, text };
    }
  }

  let text: string;
  try {
    const cfg = loadSherpaUserConfig(opts?.env, opts?.homeDir);
    text = `${formatSherpaModelsSummary(cfg, sessionModel, configPath)}\n\nInteractive /sherpa models overlay requires a TUI session.`;
    ctx.ui?.notify?.(text, "info");
  } catch (err) {
    text = `Failed to load pi-sherpa models (${configPath}): ${formatError(err)}`;
    ctx.ui?.notify?.(text, "error");
  }
  return { mode: "text", configPath, text };
}
