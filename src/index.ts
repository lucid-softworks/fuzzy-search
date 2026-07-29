import {
  FuzzyEngineBuilder,
  indexesToRanges,
  normalizeWithMapping,
  type EngineOptions,
  type EngineResult,
} from "./internal/engine.js";

export type FuzzySearchRange = readonly [start: number, end: number];

export interface FuzzySearchMatch {
  /** Zero-based position of the matching field in the configured field list. */
  readonly fieldIndex: number;
  /** End-exclusive ranges in the field's original, unnormalised text. */
  readonly ranges: readonly FuzzySearchRange[];
}

export interface FuzzySearchResult<T> {
  /** The item supplied when the index was created. */
  readonly item: T;
  /** The item's zero-based position in the source collection. */
  readonly index: number;
  /** Match locations for every field containing the query. */
  readonly matches: readonly FuzzySearchMatch[];
  /** A relative ranking score where larger values are better. */
  readonly score: number;
}

export interface FuzzySearchField<T> {
  /** Returns the searchable text for this field. */
  readonly getText: (item: T, index: number) => string;
  /** Multiplies this field's ranking score. Defaults to 1. */
  readonly weight?: number;
}

export interface FuzzySearchIndexOptions<T> {
  /**
   * A convenient single-field getter. Use `fields` instead when items have
   * multiple searchable values.
   */
  readonly getText?: (item: T, index: number) => string;
  /** Searchable fields in priority order. */
  readonly fields?: readonly FuzzySearchField<T>[];
  /** Ignore accents and other combining marks. Defaults to true. */
  readonly ignoreDiacritics?: boolean;
  /** Locale used for case conversion. */
  readonly locale?: string | readonly string[];
}

export interface FuzzySearchQueryOptions {
  /**
   * Maximum number of results. A finite limit uses a bounded heap so memory
   * use depends on the limit rather than the number of matches.
   */
  readonly limit?: number;
}

export interface FuzzySearchOptions<T>
  extends FuzzySearchIndexOptions<T>, FuzzySearchQueryOptions {}

export interface FuzzySearchIndex<T> {
  /** Number of indexed items. */
  readonly size: number;
  /** Searches the compact, immutable text snapshot. */
  search(
    query: string,
    options?: FuzzySearchQueryOptions,
  ): readonly FuzzySearchResult<T>[];
}

interface ResolvedField<T> {
  readonly getText: (item: T, index: number) => string;
  readonly weight: number;
}

interface ResultContext<T> {
  readonly fields: readonly ResolvedField<T>[];
  readonly ignoreDiacritics: boolean;
  readonly items: readonly T[];
  readonly locale: string | readonly string[] | undefined;
}

function resolveFields<T>(
  options: FuzzySearchIndexOptions<T>,
): readonly ResolvedField<T>[] {
  if (options.getText !== undefined && options.fields !== undefined) {
    throw new TypeError("Provide either getText or fields, not both.");
  }

  const fields =
    options.getText === undefined
      ? options.fields
      : [{ getText: options.getText, weight: 1 }];
  if (fields === undefined || fields.length === 0) {
    throw new TypeError("At least one searchable field is required.");
  }

  return fields.map((field) => {
    const weight = field.weight ?? 1;
    if (!Number.isFinite(weight) || weight <= 0) {
      throw new RangeError("Field weights must be positive finite numbers.");
    }
    return { getText: field.getText, weight };
  });
}

function resolveLimit(limit: number | undefined): number {
  if (limit === undefined || limit === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError(
      "The result limit must be a non-negative safe integer or Infinity.",
    );
  }
  return limit;
}

function materializeItems<T>(items: Iterable<T>): readonly T[] {
  return Array.isArray(items) ? items : [...items];
}

function createEngineOptions<T>(
  fields: readonly ResolvedField<T>[],
  options: FuzzySearchIndexOptions<T>,
): EngineOptions {
  return {
    fieldWeights: fields.map((field) => field.weight),
    ignoreDiacritics: options.ignoreDiacritics ?? true,
    locale: options.locale,
  };
}

function createResults<T>(
  results: readonly EngineResult[],
  context: ResultContext<T>,
): readonly FuzzySearchResult<T>[] {
  return results.map((result) => ({
    index: result.index,
    item: context.items[result.index]!,
    matches: result.matches.map((match) => {
      const original = context.fields[match.fieldIndex]!.getText(
        context.items[result.index]!,
        result.index,
      );
      if (typeof original !== "string") {
        throw new TypeError("Searchable field getters must return strings.");
      }
      const mapping = normalizeWithMapping(
        original,
        context.ignoreDiacritics,
        context.locale,
      );
      return {
        fieldIndex: match.fieldIndex,
        ranges: indexesToRanges(match.indexes, mapping),
      };
    }),
    score: result.score,
  }));
}

class FuzzySearchIndexImplementation<T> implements FuzzySearchIndex<T> {
  readonly #context: ResultContext<T>;
  readonly #engine;

  constructor(items: Iterable<T>, options: FuzzySearchIndexOptions<T>) {
    const materializedItems = materializeItems(items);
    const fields = resolveFields(options);
    const engineOptions = createEngineOptions(fields, options);
    const builder = new FuzzyEngineBuilder(
      materializedItems.length,
      engineOptions,
    );

    for (let index = 0; index < materializedItems.length; index += 1) {
      const item = materializedItems[index]!;
      builder.add(fields.map((field) => field.getText(item, index)));
    }

    this.#context = {
      fields,
      ignoreDiacritics: engineOptions.ignoreDiacritics,
      items: materializedItems,
      locale: engineOptions.locale,
    };
    this.#engine = builder.finish();
  }

  get size(): number {
    return this.#engine.size;
  }

  search(
    query: string,
    options: FuzzySearchQueryOptions = {},
  ): readonly FuzzySearchResult<T>[] {
    const results = this.#engine.search(query, resolveLimit(options.limit));
    return createResults(results, this.#context);
  }
}

/** Creates an immutable, reusable fuzzy-search index. */
export function createFuzzyIndex<T>(
  items: Iterable<T>,
  options: FuzzySearchIndexOptions<T>,
): FuzzySearchIndex<T> {
  return new FuzzySearchIndexImplementation(items, options);
}

/** Builds a temporary index and performs a single fuzzy search. */
export function fuzzySearch<T>(
  items: Iterable<T>,
  query: string,
  options: FuzzySearchOptions<T>,
): readonly FuzzySearchResult<T>[] {
  const { limit, ...indexOptions } = options;
  const index = createFuzzyIndex(items, indexOptions);
  return limit === undefined
    ? index.search(query)
    : index.search(query, { limit });
}

export { createFuzzyWorkerIndex } from "./worker.js";
export type {
  FuzzySearchWorkerIndex,
  FuzzySearchWorkerIndexOptions,
  FuzzySearchWorkerQueryOptions,
} from "./worker.js";
