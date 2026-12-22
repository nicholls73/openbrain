import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { codexHome } from "./paths.js";
import type { OpenBrainOptions } from "./types.js";

const TAIL_BYTES = 64 * 1024;
const MAX_AGE_MS = 10 * 60 * 1000;

// Distinctive terms, including single names and identifiers, stand alone.
// Only consult the previous turn for otherwise subjectless questions.
const generic = new Set(
  (
    "a about actually again all an and any are as at be better but can could did do does for from good " +
    "have help helpful here how i if in is it its just like me more much my now of on or our please " +
    "really should so some still tell than that the them then there these they this those to us useful " +
    "was we what when where which why will with work works worth would you your yes no ok okay thanks " +
    "check compare explain show give review look need want use using find get see " +
    "elaborate expand clarify continue proceed details detail further sure fine bit little " +
    "many few number total per by were has had been today yesterday recent recently last latest " +
    "hourly daily weekly monthly quarterly yearly annual " +
    "yeah yep yup alright absolutely right great perfect cheers thank let cool"
  ).split(" ")
);
const metrics = new Set(["cost", "price", "status", "event", "volume", "count", "rate", "time"]);
const requestVerbs = new Set(
  "list display return pull fetch retrieve report describe summarize summarise analyze analyse provide print".split(
    " "
  )
);

function normalize(word: string) {
  const lower = word.toLowerCase();
  const singular = lower === "statuses" ? "status" : lower.replace(/s$/, "");
  return metrics.has(singular) ? singular : lower;
}

function words(text: string) {
  return text.match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function contentWords(text: string) {
  const terms = words(text.replace(/['’](s|d|ve|re|ll)\b/gi, "")).filter(
    (word) => !generic.has(word.toLowerCase())
  );
  // An imperative at the start of a request isn't the name of a project.
  if (terms.length > 1 && requestVerbs.has(terms[0].toLowerCase())) terms.shift();
  return terms;
}

function singleName(tokens: string[]) {
  const names = new Set(
    tokens.filter((word) => /^[A-Z][a-zA-Z0-9]{2,31}$/.test(word) && !metrics.has(normalize(word)))
  );
  return names.size === 1 ? [...names][0] : undefined;
}

export async function codexRecallQuery(
  prompt: string,
  input: Record<string, unknown>,
  options: OpenBrainOptions
): Promise<{ text: string; subject?: string } | undefined> {
  // Keep subjects on either side of a continuation. Each part can have
  // its own request verb, e.g. "For Atlas, go ahead and list events".
  const parts = prompt.split(/\b(?:go\s+(?:ahead|on)|keep\s+going|do\s+(?:it|that|this)|sounds\s+good)\b/i);
  const raw = parts.flatMap(contentWords);
  const terms = raw.map(normalize);
  const specific = terms.filter((term) => !metrics.has(term));
  if (specific.length) {
    // Scope short metric questions. Longer requests can mention a metric
    // incidentally and should retain normal semantic ranking.
    const subject =
      terms.length > specific.length && specific.length <= 3
        ? (singleName(raw) ?? (specific.length === 1 ? specific[0] : undefined))
        : undefined;
    return { text: prompt, subject };
  }
  if (parts.length > 1 || (!terms.length && !/\b(it|that|this|they|those|them)\b/i.test(prompt))) {
    return;
  }
  const previous = await previousUserMessage(input, options);
  if (!previous) return;

  // Reuse one unambiguous name, never the message or assistant/tool output.
  const prior = contentWords(previous);
  const subject = singleName(prior);
  if (!subject) return;
  const normalized = prior.map(normalize);
  if (terms.length && !terms.some((term) => normalized.includes(term))) return;
  return { text: `${subject} ${prompt}`, subject };
}

// Codex's optional transcript is not a stable API. Only recognize a completed
// adjacent turn in the same workspace and session. Never scan older files.
async function previousUserMessage(input: Record<string, unknown>, options: OpenBrainOptions) {
  const { transcript_path: file, session_id: session, turn_id: turn } = input;
  if (
    input.agent_id != null ||
    input.agent_type != null ||
    typeof file !== "string" ||
    !path.isAbsolute(file) ||
    typeof session !== "string" ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(session) ||
    typeof turn !== "string" ||
    !turn
  ) {
    return;
  }

  const home = codexHome(options);
  const relative = path.relative(home, file);
  if (
    !/^sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-[a-f0-9-]{36}\.jsonl$/i.test(
      relative.split(path.sep).join("/")
    ) ||
    !file.endsWith(`-${session}.jsonl`)
  ) {
    return;
  }

  try {
    const canonical = await realpath(file);
    if (canonical !== path.join(await realpath(home), relative)) return;
    const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      const start = Math.max(0, stat.size - TAIL_BYTES);
      const buffer = Buffer.alloc(stat.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      if (bytesRead !== buffer.length || buffer.at(-1) !== 10) return;
      const lines = buffer.toString().trimEnd().split("\n");
      if (start) lines.shift(); // potentially partial first record
      const now = options.now?.().getTime() ?? Date.now();
      return adjacentMessage(lines, session, turn, input.cwd, now);
    } finally {
      await handle.close();
    }
  } catch {
    // Missing, malformed and inaccessible context are ordinary no-match cases.
    return;
  }
}

function adjacentMessage(
  lines: string[],
  session: string,
  turn: string,
  cwd: unknown,
  now: number
): string | undefined {
  let current = false;
  let started = false;
  let previous: string | undefined;
  let message: string | undefined;
  for (const line of lines.reverse()) {
    const { type, payload, timestamp } = JSON.parse(line);
    if (type === "turn_context") {
      if (payload.cwd !== cwd) return;
      if (current) return previous && payload.turn_id === previous ? message : undefined;
      if (payload.turn_id !== turn) return;
      current = true;
    } else if (type === "event_msg") {
      switch (payload.type) {
        case "task_started":
          if (!current || started || payload.turn_id !== turn) return;
          started = true;
          break;
        case "task_complete":
          if (
            !started ||
            previous ||
            payload.error ||
            typeof payload.turn_id !== "string" ||
            payload.turn_id === turn
          ) {
            return;
          }
          previous = payload.turn_id;
          break;
        case "item_completed": {
          if (payload.item.type !== "UserMessage") break;
          // A fork can copy parent history under a new filename. Verify the
          // message's own thread and turn before using any text.
          if (payload.thread_id !== session || payload.turn_id !== previous) return;
          const age = now - Date.parse(timestamp);
          if (!previous || message !== undefined || !(age >= 0 && age <= MAX_AGE_MS)) return;
          const content = payload.item.content;
          if (!Array.isArray(content) || content.length !== 1 || content[0].type !== "text") return;
          const text = content[0].text;
          if (typeof text !== "string" || text.length > 240 || /[\r\n]/.test(text)) return;
          message = text;
          break;
        }
        case "user_message": // Legacy records lack thread ownership.
        case "turn_aborted":
        case "thread_rolled_back":
        case "context_compacted":
          return;
      }
    } else if (type === "compacted" || type === "session_meta") return;
  }
}
