import type { IndexedMemoryRow } from "./db.js";
import { allRowsWithEmbeddings, decodeEmbedding, ftsSearch, openDatabase } from "./db.js";
import { embedWithTimeout } from "./embeddings.js";
import { packSearchResults } from "./evidence.js";
import { cosine, prepareOpenBrain, resolveEmbedder } from "./internal.js";
import { parseRelatedTo } from "./markdown.js";
import type { SearchMemoriesOptions, SearchResult, StoredMemoryType } from "./types.js";

interface SearchMemoriesOutcome {
  results: SearchResult[];
  embeddingStatus: "available" | "disabled" | "failed";
  dimensionMismatches: number;
}

interface SearchAdmission {
  vectorOnly?: boolean;
  codex?: { subject?: string };
}

export async function searchMemories(query: string, options: SearchMemoriesOptions = {}) {
  return packSearchResults((await searchMemoriesWithOutcome(query, options)).results).results;
}

// Delivery surfaces pack these full bodies after applying their own admission rules.
export async function searchMemoriesWithOutcome(
  query: string,
  options: SearchMemoriesOptions = {},
  admission: SearchAdmission = {}
): Promise<SearchMemoriesOutcome> {
  const { config, options: scopedOptions } = await prepareOpenBrain(options, { readonly: true });
  const db = await openDatabase(scopedOptions, { readonly: true });
  try {
    const limit = options.limit ?? config.retrieval.limit;
    const searchLimit = limit * 20;
    const now = options.now?.() ?? new Date();
    const minSimilarity = admission.codex
      ? (config.agents.codex.minVectorSimilarity ?? config.retrieval.minVectorSimilarity)
      : config.retrieval.minVectorSimilarity;

    // Reciprocal Rank Fusion combines the FTS and vector result lists by their
    // rank position, not by their raw scores. bm25 ranks and cosine similarity
    // live on different, incomparable scales, so a raw-score merge let whichever
    // scale ran larger dominate regardless of relevance.
    const RRF_K = 60;
    const fused = new Map<string, { row: IndexedMemoryRow; score: number; matches: Set<"fts" | "vector"> }>();
    const queryMatches = new Map<
      string,
      { row: IndexedMemoryRow; score: number; matches: Set<"fts" | "vector"> }
    >();

    const remember = (rows: IndexedMemoryRow[], match: "fts" | "vector") => {
      rows.forEach((row, index) => {
        const contribution = 1 / (RRF_K + index + 1);
        const existing = queryMatches.get(row.id);
        if (existing) {
          existing.score += contribution;
          existing.matches.add(match);
        } else {
          queryMatches.set(row.id, { row, score: contribution, matches: new Set([match]) });
        }
      });
    };

    const fuse = (rows: IndexedMemoryRow[], match: "fts" | "vector") => {
      rows.forEach((row, index) => {
        const contribution = 1 / (RRF_K + index + 1);
        const existing = fused.get(row.id);
        if (existing) {
          existing.score += contribution;
          existing.matches.add(match);
        } else {
          fused.set(row.id, { row, score: contribution, matches: new Set([match]) });
        }
      });
    };

    const subject = admission.codex?.subject?.toLowerCase();
    const eligible = (row: IndexedMemoryRow) =>
      rowMatchesSearchOptions(row, options, now) &&
      (!subject ||
        row.body
          .toLowerCase()
          .match(/[\p{L}\p{N}_]+/gu)
          ?.includes(subject));

    const ftsRows = ftsSearch(db, toFtsQuery(query), searchLimit).filter(eligible);
    remember(ftsRows, "fts");
    fuse(ftsRows.slice(0, limit), "fts");

    const provider = resolveEmbedder(config, options);
    const queryEmbedding = await embedWithTimeout(
      provider,
      query,
      config.embeddings.timeoutMs,
      config.embeddings.loadTimeoutMs
    );
    const embeddingStatus = queryEmbedding ? "available" : provider.disabled ? "disabled" : "failed";
    let dimensionMismatches = 0;
    if (!queryEmbedding && !provider.disabled && !options.quiet) {
      // Degrading to FTS-only used to be silent, which made semantic search
      // look enabled while it never actually ran.
      console.info(
        "openbrain: embedding the query failed or timed out; results are FTS-only. " +
          "A first search may still be downloading the local embedding model."
      );
    }
    if (queryEmbedding) {
      // Stored embeddings whose length differs from the current model's output
      // can never match (cosine returns 0). That used to be silent, so swapping
      // the embedding model quietly disabled semantic search for every existing
      // memory. Skip those rows explicitly and tell the user to re-embed.
      const vectorResults = allRowsWithEmbeddings(db)
        .filter(eligible)
        .map((row) => ({ row, embedding: decodeEmbedding(row.embedding) }))
        .filter((entry): entry is { row: IndexedMemoryRow; embedding: ArrayLike<number> } => {
          if (!entry.embedding) {
            return false;
          }
          if (entry.embedding.length !== queryEmbedding.length) {
            dimensionMismatches += 1;
            return false;
          }
          return true;
        })
        .map(({ row, embedding }) => ({ row, score: cosine(queryEmbedding, embedding) }))
        .filter((result) => result.score >= minSimilarity)
        .sort((left, right) => right.score - left.score);

      remember(
        vectorResults.map((result) => result.row),
        "vector"
      );
      const vectorRows = vectorResults.slice(0, limit).map((result) => result.row);

      if (dimensionMismatches > 0 && !options.quiet) {
        console.info(
          `openbrain: skipped ${dimensionMismatches} memor${dimensionMismatches === 1 ? "y" : "ies"} ` +
            `with embeddings that no longer match the current model (${queryEmbedding.length} dims). ` +
            `Run "openbrain index rebuild" to re-embed them.`
        );
      }

      fuse(vectorRows, "vector");
    }

    const direct = Array.from(fused.values())
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .filter(({ matches }) => !admission.vectorOnly || matches.has("vector"));

    const relatedLimit = Math.max(0, Math.min(Math.floor(limit / 2), limit - 1));
    const directIds = new Set(direct.map(({ row }) => row.id));
    const related = new Map<string, string>();
    for (const source of relatedLimit ? direct.slice(0, limit - relatedLimit) : []) {
      for (const id of parseRelatedTo(source.row.related_to ?? undefined) ?? []) {
        const candidate = queryMatches.get(id);
        if (
          !candidate ||
          directIds.has(id) ||
          related.has(id) ||
          (admission.vectorOnly && !candidate.matches.has("vector"))
        ) {
          continue;
        }
        related.set(id, source.row.id);
        if (related.size === relatedLimit) {
          break;
        }
      }
      if (related.size === relatedLimit) {
        break;
      }
    }

    const directCount = Math.min(direct.length, limit - related.size);
    const results = [
      ...direct.slice(0, directCount).map((result) => toSearchResult(result)),
      ...Array.from(related, ([id, relatedFrom]) => toSearchResult(queryMatches.get(id)!, relatedFrom))
    ];
    return { results, embeddingStatus, dimensionMismatches };
  } finally {
    db.close();
  }
}

function toSearchResult(
  { row, score, matches }: { row: IndexedMemoryRow; score: number; matches: Set<"fts" | "vector"> },
  relatedFrom?: string
): SearchResult {
  return {
    id: row.id,
    type: row.type as StoredMemoryType,
    title: row.title,
    path: row.path,
    source: row.source,
    scope: row.scope,
    confidence: row.confidence as SearchResult["confidence"],
    expiresAt: row.expires_at ?? undefined,
    relatedTo: parseRelatedTo(row.related_to ?? undefined),
    ...(relatedFrom ? { relatedFrom } : {}),
    promotedFrom: row.promoted_from ?? undefined,
    sensitivity: row.sensitivity as SearchResult["sensitivity"],
    promoteAs: (row.promote_as ?? undefined) as SearchResult["promoteAs"],
    score,
    excerpt: row.body,
    match: matches.size > 1 ? "hybrid" : ([...matches][0] as "fts" | "vector")
  };
}

function toFtsQuery(query: string) {
  return (
    query
      .toLowerCase()
      .match(/[a-z0-9]+/g)
      ?.map((token) => `${token}*`)
      .join(" OR ") ?? ""
  );
}

function rowMatchesSearchOptions(row: IndexedMemoryRow, options: SearchMemoriesOptions, now: Date) {
  if (!options.includePrivate && row.sensitivity === "private") {
    return false;
  }
  if (row.expires_at && new Date(row.expires_at).getTime() <= now.getTime()) {
    return false;
  }
  if (options.durableOnly && row.type === "episode") {
    return false;
  }
  if (options.type && row.type !== options.type) {
    return false;
  }
  if (options.scope && row.scope !== options.scope) {
    return false;
  }
  if (options.confidence && row.confidence !== options.confidence) {
    return false;
  }
  return true;
}
