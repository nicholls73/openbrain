import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { BrainUnavailableError } from "./brains.js";
import { codexRecallQuery } from "./codex-recall.js";
import { loadConfig } from "./config.js";
import { omittedResultsNotice, packSearchResults } from "./evidence.js";
import { getBrainStatus, initOpenBrain } from "./internal.js";
import { dreamMaybe, listPendingReviews } from "./maintenance.js";
import { claudeHome, claudeSettingsPath, codexHome, codexHooksPath } from "./paths.js";
import { searchMemoriesWithOutcome } from "./search.js";
import type { BrainStatus, OpenBrainOptions, PendingReview, SearchResult } from "./types.js";

export const OPENBRAIN_BEGIN = "<!-- BEGIN OPENBRAIN -->";
export const OPENBRAIN_END = "<!-- END OPENBRAIN -->";

// Stable marker for the Claude Code SessionStart hook command. The adapter keys
// idempotent settings.json merges off this substring, so it must not change.
export const CLAUDE_HOOK_COMMAND = "openbrain hook session-start";
export const CODEX_HOOK_COMMAND = "openbrain hook user-prompt-submit";
export const CODEX_DREAM_HOOK_COMMAND = "openbrain dream maybe --quiet";
const CODEX_HOOK_EVENTS = [
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "Stop"
] as const;

// Detection is deliberately just "does the agent's config directory exist".
// Both CLIs create their directory on first run, and it is the same location
// the adapters write to, so it never force-creates config for an absent agent.
export async function detectCodexAgent(options: OpenBrainOptions = {}) {
  return directoryExists(codexHome(options));
}

export async function detectClaudeAgent(options: OpenBrainOptions = {}) {
  return directoryExists(claudeHome(options));
}

async function directoryExists(dir: string) {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

export async function syncCodexAgent(options: OpenBrainOptions = {}, memoryMode?: "hook" | "manual") {
  const config = await loadConfig(options);
  const hookFirst = (memoryMode ?? config.agents.codex.memoryMode) === "hook";
  const file = await syncInstructionFile(
    codexHome(options),
    "AGENTS.md",
    renderCodexInstructionBlock(hookFirst ? "hook" : "manual"),
    options
  );
  await syncCodexHooks(options, hookFirst);
  return file;
}

export async function refreshConfiguredAgentAdapters(options: OpenBrainOptions = {}) {
  const config = await loadConfig(options);
  const refreshed: Array<{ agent: "codex" | "claude"; status: "refreshed" | "skipped" | "incomplete" }> = [];

  if (!config.agents.codex.enabled) {
    refreshed.push({ agent: "codex", status: "skipped" });
  } else {
    try {
      const instructions = path.join(codexHome(options), "AGENTS.md");
      const existing = await readOptionalText(instructions);
      const managed = inspectManagedBlock(existing);
      const hookFile = codexHooksPath(options);
      const rawHooks = await readOptionalText(hookFile);
      const hookInspection = inspectCodexHooks(rawHooks);
      if (managed.malformed) {
        refreshed.push({ agent: "codex", status: "incomplete" });
      } else if (managed.valid || hookInspection.owned) {
        await syncInstructionFile(
          codexHome(options),
          "AGENTS.md",
          config.agents.codex.memoryMode === "hook" ? codexMinimalBlock() : codexBlock(),
          options
        );
        refreshed.push({
          agent: "codex",
          status: hookInspection.problem ? "incomplete" : "refreshed"
        });
      }
    } catch {
      refreshed.push({ agent: "codex", status: "incomplete" });
    }
  }

  if (!config.agents.claude.enabled) {
    refreshed.push({ agent: "claude", status: "skipped" });
  } else {
    try {
      const instructions = path.join(claudeHome(options), "CLAUDE.md");
      const existing = await readOptionalText(instructions);
      const managed = inspectManagedBlock(existing);
      const rawSettings = await readOptionalText(claudeSettingsPath(options));
      const hookInspection = inspectClaudeSettings(rawSettings);
      if (managed.malformed) {
        refreshed.push({ agent: "claude", status: "incomplete" });
      } else if (managed.valid || hookInspection.owned) {
        await syncInstructionFile(claudeHome(options), "CLAUDE.md", codexBlock(), options);
        refreshed.push({
          agent: "claude",
          status: hookInspection.problem ? "incomplete" : "refreshed"
        });
      }
    } catch {
      refreshed.push({ agent: "claude", status: "incomplete" });
    }
  }

  return refreshed;
}

function inspectManagedBlock(text: string | undefined) {
  const beginCount = text ? text.split(OPENBRAIN_BEGIN).length - 1 : 0;
  const endCount = text ? text.split(OPENBRAIN_END).length - 1 : 0;
  const beginAt = text?.indexOf(OPENBRAIN_BEGIN) ?? -1;
  const endAt = text?.indexOf(OPENBRAIN_END) ?? -1;
  const valid = beginCount === 1 && endCount === 1 && endAt > beginAt;
  return { valid, malformed: (beginCount > 0 || endCount > 0) && !valid };
}

function readOptionalText(file: string) {
  return readFile(file, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  });
}

function inspectCodexHooks(raw: string | undefined) {
  if (raw === undefined) {
    return { owned: false, problem: null as string | null };
  }
  let parsed: unknown;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return { owned: false, problem: "hooks.json is not valid JSON" };
  }
  const problem = codexHooksShapeProblem(parsed);
  return { owned: hasCodexOwnedHook(parsed), problem };
}

function hasCodexOwnedHook(value: unknown) {
  if (!isRecord(value)) {
    return false;
  }
  const hookSettings = value.hooks;
  if (!isRecord(hookSettings)) {
    return false;
  }
  return ["UserPromptSubmit", "SessionStart"].some((event) => {
    const groups = hookSettings[event];
    return (
      Array.isArray(groups) &&
      groups.some(
        (group) =>
          isRecord(group) &&
          Array.isArray(group.hooks) &&
          group.hooks.some(
            (hook) =>
              isRecord(hook) &&
              hook.type === "command" &&
              (hook.command === CODEX_HOOK_COMMAND || hook.command === CODEX_DREAM_HOOK_COMMAND)
          )
      )
    );
  });
}

function inspectClaudeSettings(raw: string | undefined) {
  if (raw === undefined) {
    return { owned: false, problem: null as string | null };
  }
  let parsed: unknown;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return { owned: false, problem: "settings.json is not valid JSON" };
  }
  const problem = claudeSettingsShapeProblem(parsed);
  const groups = isRecord(parsed) && isRecord(parsed.hooks) ? parsed.hooks.SessionStart : undefined;
  const owned =
    Array.isArray(groups) &&
    groups.some(
      (group) =>
        isRecord(group) &&
        Array.isArray(group.hooks) &&
        group.hooks.some(
          (hook) => isRecord(hook) && hook.type === "command" && hook.command === CLAUDE_HOOK_COMMAND
        )
    );
  return { owned, problem };
}

// Merge a point-of-use retrieval hook into Codex's global hooks without
// replacing the user's other hook events or handlers.
export async function syncCodexHooks(options: OpenBrainOptions = {}, enabled = true) {
  const file = codexHooksPath(options);
  await mkdir(path.dirname(file), { recursive: true });

  let settings: Record<string, unknown> = {};
  try {
    const raw = await readFile(file, "utf8");
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    const problem = codexHooksShapeProblem(parsed);
    if (problem) {
      throw new Error(
        `OpenBrain cannot update ${file}: ${problem}. ` +
          "Fix or remove the malformed value, then rerun openbrain agents sync codex."
      );
    }
    settings = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const hooks = isRecord(settings.hooks) ? { ...settings.hooks } : {};
  const promptSubmit = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [];
  const cleaned = promptSubmit
    .map((group) => {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        return group;
      }
      return {
        ...group,
        hooks: group.hooks.filter((entry) => !(isRecord(entry) && entry.command === CODEX_HOOK_COMMAND))
      };
    })
    .filter((group) => !(isRecord(group) && Array.isArray(group.hooks) && group.hooks.length === 0));

  if (enabled) {
    cleaned.push({
      hooks: [
        {
          type: "command",
          command: CODEX_HOOK_COMMAND,
          statusMessage: "Searching OpenBrain memory",
          additionalContextLimit: 1000
        }
      ]
    });
  }
  if (cleaned.length) {
    hooks.UserPromptSubmit = cleaned;
  } else {
    delete hooks.UserPromptSubmit;
  }
  const sessionStart = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
  const cleanedSessionStart = sessionStart
    .map((group) => {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        return group;
      }
      return {
        ...group,
        hooks: group.hooks.filter((entry) => !(isRecord(entry) && entry.command === CODEX_DREAM_HOOK_COMMAND))
      };
    })
    .filter((group) => !(isRecord(group) && Array.isArray(group.hooks) && group.hooks.length === 0));
  if (enabled) {
    cleanedSessionStart.push({
      hooks: [
        { type: "command", command: CODEX_DREAM_HOOK_COMMAND, statusMessage: "Maintaining OpenBrain memory" }
      ]
    });
  }
  if (cleanedSessionStart.length) {
    hooks.SessionStart = cleanedSessionStart;
  } else {
    delete hooks.SessionStart;
  }
  settings.hooks = hooks;
  await writeFile(file, JSON.stringify(settings, null, 2) + "\n", "utf8");
  return file;
}

export function codexHooksShapeProblem(value: unknown): string | null {
  if (!isRecord(value)) {
    return "the top-level value is not an object";
  }
  const unknownField = Object.keys(value).find((field) => field !== "description" && field !== "hooks");
  if (unknownField) {
    return `unknown top-level field "${unknownField}"`;
  }
  if (
    value.description !== undefined &&
    value.description !== null &&
    typeof value.description !== "string"
  ) {
    return '"description" is not a string';
  }
  if (value.hooks !== undefined && !isRecord(value.hooks)) {
    return '"hooks" is not an object';
  }
  if (!isRecord(value.hooks)) {
    return null;
  }
  for (const event of CODEX_HOOK_EVENTS) {
    const groups = value.hooks[event];
    if (groups === undefined) {
      continue;
    }
    if (!Array.isArray(groups)) {
      return `"hooks.${event}" is not an array`;
    }
    for (const [groupIndex, group] of groups.entries()) {
      if (!isRecord(group)) {
        return `"hooks.${event}[${groupIndex}]" is not an object`;
      }
      if (group.matcher !== undefined && group.matcher !== null && typeof group.matcher !== "string") {
        return `"hooks.${event}[${groupIndex}].matcher" is not a string`;
      }
      if (group.hooks === undefined) {
        continue;
      }
      if (!Array.isArray(group.hooks)) {
        return `"hooks.${event}[${groupIndex}].hooks" is not an array`;
      }
      for (const [handlerIndex, handler] of group.hooks.entries()) {
        const problem = codexHookHandlerProblem(handler);
        if (problem) {
          return `"hooks.${event}[${groupIndex}].hooks[${handlerIndex}]" ${problem}`;
        }
      }
    }
  }
  return null;
}

function codexHookHandlerProblem(value: unknown) {
  if (!isRecord(value)) {
    return "is not an object";
  }
  if (value.type !== "command" && value.type !== "mcp_tool") {
    return value.type === "prompt" || value.type === "agent" ? null : 'has an unsupported "type"';
  }
  if (value.type === "command" && typeof value.command !== "string") {
    return 'requires a string "command"';
  }
  if (value.type === "mcp_tool" && (typeof value.server !== "string" || typeof value.tool !== "string")) {
    return 'requires string "server" and "tool" fields';
  }
  const stringFields =
    value.type === "command"
      ? (["commandWindows", "command_windows", "statusMessage"] as const)
      : (["statusMessage"] as const);
  const badString = stringFields.find(
    (field) => value[field] !== undefined && value[field] !== null && typeof value[field] !== "string"
  );
  if (badString) {
    return `has a non-string "${badString}"`;
  }
  const numberFields =
    value.type === "command" ? (["timeout", "additionalContextLimit"] as const) : (["timeout"] as const);
  const badNumber = numberFields.find(
    (field) =>
      value[field] !== undefined &&
      value[field] !== null &&
      !(typeof value[field] === "number" && Number.isSafeInteger(value[field]) && value[field] >= 0)
  );
  if (badNumber) {
    return `has an invalid "${badNumber}"`;
  }
  if (value.type === "command" && value.async !== undefined && typeof value.async !== "boolean") {
    return 'has a non-boolean "async"';
  }
  if (value.type === "mcp_tool" && value.input !== undefined && !isTomlCompatibleJson(value.input)) {
    return 'has an invalid "input"';
  }
  return null;
}

function isTomlCompatibleJson(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (typeof value !== "object") {
    return typeof value === "string" || typeof value === "boolean";
  }
  return Array.isArray(value)
    ? value.every(isTomlCompatibleJson)
    : isRecord(value) && Object.values(value).every(isTomlCompatibleJson);
}

// Codex injects this JSON as developer context before each user prompt. The
// hook is deliberately read-only and fail-open: malformed input, unavailable
// brains, and retrieval failures produce no context on stdout. Operational
// failures have sanitized diagnostics on stderr.
export async function runUserPromptSubmitHook(
  rawInput: string,
  options: OpenBrainOptions = {}
): Promise<
  | {
      hookSpecificOutput: { hookEventName: "UserPromptSubmit"; additionalContext: string };
    }
  | undefined
> {
  let input: unknown;
  try {
    input = JSON.parse(rawInput) as unknown;
  } catch {
    return undefined;
  }
  try {
    if (
      !isRecord(input) ||
      input.hook_event_name !== "UserPromptSubmit" ||
      typeof input.cwd !== "string" ||
      typeof input.prompt !== "string" ||
      !input.prompt.trim()
    ) {
      return undefined;
    }
    const query = await codexRecallQuery(input.prompt, input, options);
    if (!query) {
      return undefined;
    }
    const outcome = await searchMemoriesWithOutcome(
      query.text,
      {
        ...options,
        cwd: input.cwd,
        confidence: "high",
        durableOnly: true,
        includePrivate: false,
        limit: 3,
        quiet: true
      },
      { vectorOnly: true, codex: { subject: query.subject } }
    );
    if (outcome.embeddingStatus === "disabled") {
      console.error(
        "openbrain: semantic embeddings are disabled; automatic memory injection is unavailable."
      );
      return undefined;
    }
    if (outcome.embeddingStatus === "failed") {
      console.error("openbrain: semantic embeddings failed; automatic memory injection was skipped.");
      return undefined;
    }
    if (outcome.dimensionMismatches > 0) {
      console.error(
        `openbrain: skipped ${outcome.dimensionMismatches} memories with outdated embeddings; run "openbrain index rebuild".`
      );
    }
    // Lexical matches alone never qualify for automatic recall.
    const relevant = outcome.results.filter((result) => result.match !== "fts");
    if (!relevant.length) {
      return undefined;
    }
    const render = (results: SearchResult[], omitted: number) =>
      [
        "OpenBrain found relevant durable memories. Use only those applicable to this request:",
        ...results.map(
          (result) =>
            `- [${result.type}] [${result.id}]${result.relatedFrom ? ` (related context linked from [${result.relatedFrom}]; it also matches this request)` : ""} ${result.excerpt}`
        )
      ].join("\n") + omittedResultsNotice(omitted);
    const packed = packSearchResults(relevant, render);
    const additionalContext = render(packed.results, packed.omitted);
    return {
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext }
    };
  } catch (error) {
    if (error instanceof BrainUnavailableError) {
      console.error(
        error.resolution.unmatched === "disabled"
          ? "openbrain: memory is disabled for this workspace; retrieval was skipped."
          : "openbrain: no brain is assigned to this workspace; retrieval was skipped."
      );
      return undefined;
    }
    console.error("openbrain: memory retrieval failed; no context was injected.");
    return undefined;
  }
}

export async function syncClaudeAgent(options: OpenBrainOptions = {}, disableAutoMemory = false) {
  const file = await syncInstructionFile(
    claudeHome(options),
    "CLAUDE.md",
    renderClaudeInstructionBlock(),
    options
  );
  // The CLAUDE.md block is advisory only. Install a SessionStart hook so Claude
  // Code actually runs daily dreaming and is reminded to search memory on every
  // session, without relying on the agent to follow the instructions.
  await syncClaudeSettings(options, disableAutoMemory);
  return file;
}

// Merge the OpenBrain SessionStart hook into the user's Claude Code
// settings.json, preserving any existing settings and hooks. Idempotent: a
// re-sync replaces our prior entry rather than appending a duplicate.
export async function syncClaudeSettings(options: OpenBrainOptions = {}, disableAutoMemory = false) {
  const file = claudeSettingsPath(options);
  await mkdir(path.dirname(file), { recursive: true });

  let settings: Record<string, unknown> = {};
  try {
    const raw = await readFile(file, "utf8");
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    // Refuse to overwrite content we do not understand: this file belongs to
    // the user, and replacing an unexpected shape with our own would silently
    // discard their configuration.
    const problem = claudeSettingsShapeProblem(parsed);
    if (problem) {
      throw new Error(unexpectedSettingsMessage(file, problem));
    }
    settings = parsed as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  const hooks = isRecord(settings.hooks) ? { ...settings.hooks } : {};
  const sessionStart = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];

  // Drop any prior OpenBrain command entries, then any group left empty, so
  // repeated syncs never accumulate duplicate hooks.
  const cleaned = sessionStart
    .map((group) => {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        return group;
      }
      const remaining = group.hooks.filter(
        (entry) =>
          !(
            isRecord(entry) &&
            typeof entry.command === "string" &&
            entry.command.includes(CLAUDE_HOOK_COMMAND)
          )
      );
      return { ...group, hooks: remaining };
    })
    .filter((group) => !(isRecord(group) && Array.isArray(group.hooks) && group.hooks.length === 0));

  cleaned.push({
    hooks: [{ type: "command", command: CLAUDE_HOOK_COMMAND }]
  });

  hooks.SessionStart = cleaned;
  settings.hooks = hooks;
  if (disableAutoMemory) {
    settings.autoMemoryEnabled = false;
  }

  await writeFile(file, JSON.stringify(settings, null, 2) + "\n", "utf8");
  return file;
}

// Body of the `openbrain hook session-start` command. Claude Code runs this at
// session start and injects stdout as context. Never throws: a failing
// SessionStart hook must not block the session. The guidance it returns depends
// on whether a brain is actually available for the current workspace path, so
// it never tells the agent memory is active when it is not.
export async function runSessionStartHook(options: OpenBrainOptions = {}): Promise<string> {
  const cwd = options.cwd ?? process.cwd();

  let status: BrainStatus;
  try {
    status = await getBrainStatus(options);
  } catch {
    // Resolution itself failed; give safe guidance without claiming memory works.
    return [
      "OpenBrain could not resolve a brain for this workspace path.",
      `If this is unexpected, check ~/.openbrain/config.json. Do not assume memory is available for ${cwd}.`
    ].join("\n");
  }

  if (status.state === "ask") {
    return [
      "OpenBrain has no brain assigned to this workspace path.",
      `Ask the user which brain should own this path, then run: openbrain brain add-path <brain> "${cwd}"`,
      "Do not search or record memory until a brain is assigned."
    ].join("\n");
  }
  if (status.state === "disabled") {
    return [
      "OpenBrain is disabled for this workspace path.",
      "Skip memory search and recording for this session."
    ].join("\n");
  }

  // Brain is available: run daily maintenance (best-effort) and give the agent
  // the search/record reminder.
  try {
    await dreamMaybe(options);
  } catch {
    // Dreaming is best-effort. Swallow so the session always starts.
  }
  const lines = [
    `OpenBrain memory is active (brain: ${status.brain}).`,
    `Before starting a task, run: openbrain memory search "<short description of the task>" and use only relevant results.`,
    `After meaningful work, record useful evidence with: openbrain memory add --type episode --confidence low --text "...". Use a durable type only for an already-established conclusion.`,
    `Daily dreaming has already been handled for this session.`
  ];

  // Dream proposes; agents dispose. Without this nudge the review files have
  // no consumer and pile up unread, so surfacing them here closes the loop.
  const pending = await listPendingReviews(options).catch(() => [] as PendingReview[]);
  if (pending.length > 0) {
    lines.push(
      `Pending memory reviews (${pending.length}):`,
      ...pending.map((review) => `- ${review.path}`),
      `Read each review file and action its suggestions with openbrain memory promote/update/merge/delete, asking the user only where a judgement call is needed. Never merge or promote without reading the memories first.`,
      `After actioning a review, mark it handled: openbrain review done <file>.`
    );
  }
  return lines.join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Shapes the settings merge cannot handle losslessly. Shared with doctor so a
// file the sync would refuse is also reported as unhealthy instead of passing
// the hook check on a substring match.
export function claudeSettingsShapeProblem(value: unknown): string | null {
  if (!isRecord(value)) {
    return "the top-level value is not an object";
  }
  if (value.hooks !== undefined && !isRecord(value.hooks)) {
    return '"hooks" is not an object';
  }
  if (
    isRecord(value.hooks) &&
    value.hooks.SessionStart !== undefined &&
    !Array.isArray(value.hooks.SessionStart)
  ) {
    return '"hooks.SessionStart" is not an array';
  }
  return null;
}

function unexpectedSettingsMessage(file: string, problem: string) {
  return (
    `OpenBrain cannot update ${file}: ${problem}. ` +
    "Fix or remove the malformed value, then rerun openbrain agents sync claude."
  );
}

async function syncInstructionFile(
  dir: string,
  fileName: string,
  block: string,
  options: OpenBrainOptions = {}
) {
  const config = await loadConfig(options);
  await initOpenBrain({ ...options, brain: config.brains.default });
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, fileName);
  let existing = "";
  try {
    existing = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const pattern = new RegExp(`${escapeRegExp(OPENBRAIN_BEGIN)}[\\s\\S]*?${escapeRegExp(OPENBRAIN_END)}`);
  const next = pattern.test(existing)
    ? existing.replace(pattern, block)
    : [existing.trimEnd(), block].filter(Boolean).join("\n\n") + "\n";

  await writeFile(file, next, "utf8");
  return file;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function codexMinimalBlock() {
  return `${OPENBRAIN_BEGIN}
## OpenBrain Memory

OpenBrain is local, brain-routed memory. Relevant high-confidence durable memories are injected before each prompt; use only those that apply.

Do not run OpenBrain dream or memory search manually. Store only durable guidance or short-lived evidence, never secrets or credentials. Before recording memory, reviewing promotion candidates, or troubleshooting OpenBrain, run \`openbrain agents guide codex\` for detailed guidance.

After meaningful work, record useful observations before finishing the task. Confirm that each memory write succeeds. If a write fails, stop further memory mutations and follow the guide's recovery instructions.
${OPENBRAIN_END}`;
}

export async function codexManualGuide(options: OpenBrainOptions = {}) {
  const config = await loadConfig(options);
  return codexBlock(config.agents.codex.memoryMode === "hook");
}

export function renderCodexInstructionBlock(memoryMode: "hook" | "manual") {
  return memoryMode === "hook" ? codexMinimalBlock() : codexBlock();
}

export function renderClaudeInstructionBlock() {
  return codexBlock();
}

function codexBlock(hookFirst = false) {
  return `${OPENBRAIN_BEGIN}
## OpenBrain Memory

OpenBrain selects the active brain from the current workspace path using
\`~/.openbrain/config.json\`. Use one default brain for the whole machine, or
map filesystem paths to separate memory containers when the user wants
isolation between contexts.

OpenBrain uses the current workspace path only to choose the active brain.
Treat that brain as the memory container. Refer to memory by brain name or
active brain. Refer to paths only when configuring brain routing or discussing
files. Git worktrees automatically use the brain of their source repository,
so a worktree created from a mapped path needs no extra configuration.

If OpenBrain reports that the current workspace path is not assigned to a brain,
ask the user which brain should own that workspace path, then run:

\`\`\`bash
openbrain brain add-path <brain> "<current workspace path>"
\`\`\`

${
  hookFirst
    ? "Daily maintenance and relevant durable-memory retrieval run automatically. Do not run OpenBrain dream or memory search manually."
    : `Before starting a task, run daily maintenance, then search:

\`\`\`bash
openbrain dream maybe --quiet
openbrain memory search "<short description of the user's current task>"
\`\`\`

Use only relevant returned memories.`
}

After meaningful work, record useful observations. When an observation is
evidence rather than an already-established durable conclusion, save it as a
low-confidence episode so recurring evidence can accumulate:

Durable \`memory add\` defaults to medium confidence. Medium- and
low-confidence durable memories remain available to manual search, but Codex
automatically injects only relevant, unexpired, non-private, high-confidence
durable memories. Use \`--confidence high\` only for established, supported
conclusions; keep uncertain durable guidance at medium confidence. Do not
raise confidence just to make a memory inject. Promoting an episode creates a
medium-confidence durable memory, so promotion alone does not make it inject
automatically.

\`\`\`bash
openbrain memory add --type episode --confidence low --text "..."
openbrain memory add --type workflow --confidence high --text "..."
openbrain memory add --type workspace --confidence high --text "..."
openbrain memory add --type preference --confidence high --text "..."
openbrain memory add --type decision --confidence high --text "..."
openbrain memory add --type episode --promote-as workflow --text "..."
openbrain memory promote <episode-id> --type workflow --text "..."
\`\`\`

When an existing memory is outdated or a search result already covers the same
fact, revise it instead of adding a near-duplicate:

\`\`\`bash
openbrain memory update <id> --text "..."
openbrain memory merge <source-id> --into <target-id> --text "..."
\`\`\`

If \`memory add\` reports a possible duplicate, follow its suggestion: fold the
fact into the existing memory with \`memory update\` and delete the new copy.

When adding a memory, link it to an existing memory only when the connection is
direct and clear and its ID is already available in the current task context.
Use relatedTo with memory_add or repeat --related-to <id> flags with openbrain
memory add. Do not run an extra memory search solely to create graph links or
infer links from embedding similarity alone. When updating a memory, omit
relatedTo unless changing its links. Supplying relatedTo replaces the full list,
so include every link to keep; if the current list is unknown, omit the field to
preserve it.

Record durable memories only when the guidance is likely to stay useful across
future tasks. Prefer principles, preferences, repeated workflows, stable
workspace conventions, and durable decisions. Do not store branch names, PR
numbers, commit IDs, stale local state, exact files touched, copied fixture
values, one-off implementation details, or anything likely to drift quickly as
durable memory. If short-lived handoff context is useful, store it as
\`episode\`. Episodes are evidence; durable memories are conclusions.

Use memory types this way:
- \`preference\`: user preferences and standing instructions.
- \`workflow\`: repeated process knowledge, checklists, and classification rules.
- \`workspace\`: stable workspace, toolchain, or recurring task conventions.
- \`decision\`: durable choices and their reason.
- \`episode\`: short-lived session notes, handoff state, or fast-changing facts.

Use metadata only when it materially helps retrieval or review:
- \`--scope <value>\`: narrow retrieval scope.
- \`--confidence low|medium|high\`: confidence in the stored statement.
- \`--sensitivity private\`: memory that requires explicit search opt-in and is never embedded. It still follows the brain's configured storage location.
- \`--promote-as <durable-type>\`: marks an episode for later review.

Dream writes promotion candidate review files for episodes marked with
\`--promote-as\` and for recurring semantically similar episodes. Review all
source text before running \`openbrain memory promote\`. Do not promote
automatically.

Dream also writes a consolidation review of likely duplicate durable memories
with ready-to-run merge commands. Review the memories before merging; never
merge automatically.

Dream proposes; you dispose. Check for unactioned review files with:

\`\`\`bash
openbrain review list
\`\`\`

Read each pending file and action its suggestions with \`memory promote\`,
\`update\`, \`merge\`, or \`delete\`, asking the user only where a judgement call
is needed. Then mark it handled:

\`\`\`bash
openbrain review done <file>
\`\`\`

If an \`openbrain\` command fails with a sandbox or permission message, the
memory store is outside the sandbox's write allowlist. Ask the user to
approve elevated filesystem access, then rerun the exact same command. Do
not silently skip memory search or recording.

For any other memory mutation failure, stop further writes. Report the exact
error and the affected memory ID or file path, if available. An add, update,
merge, or delete can fail after changing a file, leaving partial state.
Request repair or reconciliation from the user before retrying.

For POC or reference work, classify details before storing them. Keep the
reusable rule, such as how to separate UI, calculation, data contract, fixture,
and product assumption. Avoid storing copied constants or prior implementation
shape unless the user explicitly asks for that context to be remembered.

Never store secrets, credentials, sensitive details, or temporary one-off facts.
${OPENBRAIN_END}`;
}
