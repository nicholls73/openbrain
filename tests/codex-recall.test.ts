import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { updateConfig } from "../src/config.js";
import { addMemory, runUserPromptSubmitHook, searchMemories } from "../src/openbrain.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

const session = "01234567-89ab-cdef-0123-456789abcdef";
const now = new Date("2026-01-02T12:00:00Z");

function userMessage(text: string, thread = session, turn = "previous") {
  return {
    type: "event_msg",
    payload: {
      type: "item_completed",
      thread_id: thread,
      turn_id: turn,
      item: { type: "UserMessage", content: [{ type: "text", text }] }
    }
  };
}

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), "openbrain-recall-"));
  homes.push(home);
  const codexHome = path.join(home, "codex");
  const transcript = path.join(
    codexHome,
    "sessions/2026/01/02",
    `rollout-2026-01-02T11-58-00-${session}.jsonl`
  );
  await mkdir(path.dirname(transcript), { recursive: true });
  const embed = vi.fn(async (_text: string) => [1, 0]);
  const options = { home, codexHome, now: () => now, embedder: { embed } };
  const add = (text: string) =>
    addMemory({ type: "workflow", text, metadata: { confidence: "high" } }, options);
  await add("Atlas records event volume every hour and publishes monthly totals.");
  await add("Borealis records event volume every day. List of monthly Borealis events.");
  embed.mockClear();
  const hook = async (prompt: string, extra = {}) => {
    const input = { hook_event_name: "UserPromptSubmit", cwd: home, prompt, ...extra };
    return (await runUserPromptSubmitHook(JSON.stringify(input), options))?.hookSpecificOutput
      .additionalContext;
  };
  const context = { session_id: session, turn_id: "current", transcript_path: transcript };
  const followUp = (prompt: string) => hook(prompt, context);
  const events = [
    { type: "turn_context", payload: { cwd: home, turn_id: "previous" } },
    userMessage("How does Atlas count events?"),
    { type: "event_msg", payload: { type: "agent_message", message: "Borealis assistant text" } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "previous" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "current" } },
    { type: "turn_context", payload: { cwd: home, turn_id: "current" } }
  ];
  const history = (records: unknown[] = events, timestamp = "2026-01-02T11:59:00Z") =>
    writeFile(
      transcript,
      records.map((record) => JSON.stringify({ timestamp, ...record })).join("\n") + "\n"
    );
  return { home, hook, followUp, embed, history, events, options, transcript, context };
}

test("automatic recall has its own cutoff and respects existing explicit thresholds", async () => {
  const { hook, embed, home, options } = await fixture();
  embed.mockResolvedValue([1, 3]); // cosine 0.316, with a strong lexical match
  expect(await hook("Atlas")).toBeUndefined();
  expect((await searchMemories("Atlas", options))[0]?.match).toBe("hybrid");
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({ retrieval: { minVectorSimilarity: 0.25 } })
  );
  expect(await hook("Atlas")).toContain("Atlas records");
  await updateConfig((config) => {
    config.retrieval.minVectorSimilarity = 0.8;
  }, options);
  embed.mockResolvedValue([3, 4]);
  expect(await hook("Atlas")).toBeUndefined();
  await updateConfig((config) => {
    config.agents.codex.minVectorSimilarity = 0.4;
  }, options);
  expect(await hook("Atlas")).toContain("Atlas records");
  expect((await searchMemories("Atlas", options))[0]?.match).toBe("fts");
});

test("a recovered subject still requires an eligible memory in the active brain", async () => {
  const { followUp, history, options } = await fixture();
  await history();
  for (const metadata of [
    { confidence: "low" },
    { confidence: "high", sensitivity: "private" },
    { confidence: "high", expiresAt: "2026-01-01T00:00:00Z" }
  ] as const) {
    await addMemory(
      { type: "decision", text: `Atlas excluded ${JSON.stringify(metadata)}`, metadata },
      options
    );
  }
  await addMemory(
    { type: "episode", text: "Atlas excluded episode", metadata: { confidence: "high" } },
    options
  );
  await addMemory(
    { type: "workflow", text: "Atlas excluded elsewhere", metadata: { confidence: "high" } },
    { ...options, brain: "another" }
  );
  const context = await followUp("event volume?");
  expect(context).toContain("Atlas records");
  expect(context).not.toContain("excluded");
});

test("generic prompts without a subject skip even perfect matches, short specific prompts still work", async () => {
  const { hook, embed } = await fixture();
  for (const prompt of [
    "Is it useful?",
    "event volume?",
    "What about that?",
    "and the cost?",
    "what's the volume?",
    "Can you elaborate?",
    "Can you elaborate a bit?",
    "Could you expand a little more on that?",
    "Go ahead",
    "Yeah, go ahead",
    "Yep, please go ahead with it",
    "Absolutely, sounds good",
    "OK, let's go ahead",
    "Yeah, please continue",
    "Go ahead with that",
    "Please go ahead and do it",
    "Sure, go ahead please",
    "Please keep going",
    "events?",
    "How many events?",
    "What about the prices?",
    "ok",
    "??"
  ]) {
    expect(await hook(prompt)).toBeUndefined();
  }
  expect(embed).not.toHaveBeenCalled();
  for (const prompt of ["Atlas", "Go", "Atlas event volume?", "GA4?", "release checklist"]) {
    expect(await hook(prompt)).toBeDefined();
    expect(embed).toHaveBeenLastCalledWith(prompt);
  }
  for (const prompt of [
    "Atlas event volume?",
    "Atlas events?",
    "List atlas events",
    "List Atlas events",
    "Can you list Atlas events?",
    "Yeah, go ahead and list atlas events",
    "For Atlas, go ahead and list the monthly events",
    "For atlas, go ahead and list the monthly events",
    "List the monthly events for Atlas, go ahead",
    "Show me the latest Atlas events",
    "Atlas rates?",
    "Atlas statuses?",
    "How many Atlas events?",
    "How many atlas events?",
    "How many events did Atlas record yesterday?"
  ]) {
    const result = await hook(prompt);
    expect(result).toContain("Atlas records");
    expect(result).not.toContain("Borealis");
  }
});

test("only a matching named subject from the last user turn can narrow follow-ups", async () => {
  const { followUp, history, embed } = await fixture();
  await history();
  expect(await followUp("Go ahead")).toBeUndefined();
  expect(await followUp("Go ahead with that")).toBeUndefined();
  for (const prompt of ["Is it useful?", "event volume?", "events?"]) {
    const context = await followUp(prompt);
    expect(context).toContain("Atlas records");
    expect(context).not.toContain("Borealis");
    expect(context).not.toContain("How does");
    expect(embed).toHaveBeenLastCalledWith(`Atlas ${prompt}`);
  }
  expect(await followUp("cost?")).toBeUndefined();
  const changed = await followUp("Borealis status?");
  expect(changed).toContain("Borealis records");
  expect(changed).not.toContain("Atlas records");
  expect(embed).toHaveBeenLastCalledWith("Borealis status?");
});

test("a fork cannot borrow a copied parent turn or a message with unverifiable ownership", async () => {
  const { followUp, history, events, embed } = await fixture();
  const message = "Atlas event volume?";
  for (const item of [
    userMessage(message, "11234567-89ab-cdef-0123-456789abcdef"),
    userMessage(message, session, "wrong"),
    { type: "event_msg", payload: { type: "user_message", message } }
  ]) {
    await history([events[0], item, ...events.slice(2)]);
    expect(await followUp("is it useful?")).toBeUndefined();
  }
  expect(embed).not.toHaveBeenCalled();
});

test("skip missing, stale, ambiguous, oversized or interrupted history without searching further back", async () => {
  const { followUp, history, events, embed, transcript } = await fixture();
  const skip = async () => expect(await followUp("is it useful?")).toBeUndefined();
  await skip();
  await writeFile(transcript, "not json\n");
  await skip();
  await history(events, "2026-01-02T11:30:00Z");
  await skip();
  for (const message of [
    "and that?",
    "Compare Atlas with Borealis",
    "Atlas or Borealis?",
    "Atlas ".repeat(100),
    "Atlas\nsecret"
  ]) {
    await history([...events, events[0], userMessage(message), ...events.slice(2)]);
    await skip();
  }
  await history([...events, { type: "event_msg", payload: { type: "turn_aborted" } }]);
  await skip();
  await history([...events, { type: "response_item", payload: { message: "x".repeat(100_000) } }]);
  await skip();
  expect(embed).not.toHaveBeenCalled();
});

test("never borrow a subject across workspaces, sessions, turns, subagents or symlinks", async () => {
  const { home, hook, history, events, embed, transcript, context } = await fixture();
  const prompt = "is it useful?";
  await history();
  for (const extra of [
    { session_id: "unrelated" },
    { turn_id: "another" },
    { agent_id: "child" },
    { cwd: path.join(home, "elsewhere") }
  ]) {
    expect(await hook(prompt, { ...context, ...extra })).toBeUndefined();
  }
  await history([
    { type: "turn_context", payload: { cwd: "/different", turn_id: "previous" } },
    ...events.slice(1)
  ]);
  expect(await hook(prompt, context)).toBeUndefined();
  const outside = path.join(home, path.basename(transcript));
  await history();
  await rename(transcript, outside);
  expect(await hook(prompt, { ...context, transcript_path: outside })).toBeUndefined();
  await symlink(outside, transcript);
  expect(await hook(prompt, context)).toBeUndefined();
  expect(embed).not.toHaveBeenCalled();
});
