export type EngineRange = readonly [start: number, end: number];

export interface EngineMatch {
  readonly fieldIndex: number;
  readonly indexes: readonly number[];
}

export interface EngineResult {
  readonly index: number;
  readonly matches: readonly EngineMatch[];
  readonly score: number;
}

export interface EngineOptions {
  readonly fieldWeights: readonly number[];
  readonly ignoreDiacritics: boolean;
  readonly locale: string | readonly string[] | undefined;
}

export interface NormalizedMapping {
  readonly ends: readonly number[];
  readonly starts: readonly number[];
  readonly text: string;
}

interface Candidate {
  readonly index: number;
  readonly score: number;
}

interface StoredTextRange {
  readonly end: number;
  readonly start: number;
  readonly text: string;
}

const combiningMarksPattern = /\p{M}+/gu;
const wordCharacterPattern = /[\p{L}\p{N}]/u;

const exactScore = 1_000_000;
const prefixScore = 900_000;
const boundarySubstringScore = 850_000;
const boundarySubsequenceScore = 800_000;
const substringScore = 750_000;
const subsequenceScore = 500_000;
const compactPageSize = 1 << 24;
const compactPageMask = compactPageSize - 1;
const fingerprintHighBits = 0x88888888 | 0;
const primaryFingerprintMultiplier = 0x9e3779b1;
const secondaryFingerprintMultiplier = 0x85ebca6b;

export function normalizeText(
  text: string,
  ignoreDiacritics: boolean,
  locale: string | readonly string[] | undefined,
): string {
  const normalised = text.normalize(ignoreDiacritics ? "NFKD" : "NFC");
  const lower =
    locale === undefined
      ? normalised.toLowerCase()
      : normalised.toLocaleLowerCase(locale);
  return ignoreDiacritics ? lower.replace(combiningMarksPattern, "") : lower;
}

export function normalizeWithMapping(
  text: string,
  ignoreDiacritics: boolean,
  locale: string | readonly string[] | undefined,
): NormalizedMapping {
  const starts: number[] = [];
  const ends: number[] = [];
  let normalised = "";

  for (let start = 0; start < text.length;) {
    const codePoint = text.codePointAt(start)!;
    const character = String.fromCodePoint(codePoint);
    const end = start + character.length;
    const segment = normalizeText(character, ignoreDiacritics, locale);
    normalised += segment;
    for (let index = 0; index < segment.length; index += 1) {
      starts.push(start);
      ends.push(end);
    }
    start = end;
  }

  return { ends, starts, text: normalised };
}

export function indexesToRanges(
  indexes: readonly number[],
  mapping: NormalizedMapping,
): EngineRange[] {
  const ranges: EngineRange[] = [];

  for (const index of indexes) {
    const start = mapping.starts[index]!;
    const end = mapping.ends[index]!;
    const previous = ranges.at(-1);
    if (previous !== undefined && start <= previous[1]) {
      ranges[ranges.length - 1] = [previous[0], Math.max(previous[1], end)];
    } else {
      ranges.push([start, end]);
    }
  }

  return ranges;
}

function createFingerprint(text: string, multiplier: number): number {
  let fingerprint = 0;

  for (let index = 0; index < text.length; index += 1) {
    const bucket = Math.imul(text.charCodeAt(index), multiplier) >>> 29;
    const shift = bucket * 4;
    const count = (fingerprint >>> shift) & 0b111;
    if (count < 0b111) {
      fingerprint = (fingerprint + (1 << shift)) >>> 0;
    }
  }

  return fingerprint;
}

function fingerprintIncludes(
  textFingerprint: number,
  queryFingerprint: number,
): boolean {
  const difference =
    ((textFingerprint | fingerprintHighBits) - queryFingerprint) | 0;
  return (difference & fingerprintHighBits) === fingerprintHighBits;
}

class CompactTextStoreBuilder {
  readonly #longTexts = new Map<number, string>();
  readonly #pages: string[] = [];
  readonly #primaryFingerprints: Uint32Array;
  readonly #secondaryFingerprints: Uint32Array;
  readonly #starts: Uint32Array;
  readonly #size: number;
  #currentLength = 0;
  #currentParts: string[] = [];

  constructor(size: number) {
    this.#primaryFingerprints = new Uint32Array(size);
    this.#secondaryFingerprints = new Uint32Array(size);
    this.#starts = new Uint32Array(size + 1);
    this.#size = size;
  }

  add(index: number, text: string): void {
    this.#primaryFingerprints[index] = createFingerprint(
      text,
      primaryFingerprintMultiplier,
    );
    this.#secondaryFingerprints[index] = createFingerprint(
      text,
      secondaryFingerprintMultiplier,
    );

    if (text.length >= compactPageSize) {
      this.#flush();
      this.#starts[index] = this.#pages.length * compactPageSize;
      this.#longTexts.set(index, text);
      return;
    }

    if (
      this.#currentLength === compactPageSize ||
      this.#currentLength + text.length > compactPageSize
    ) {
      this.#flush();
    }
    const location = this.#pages.length * compactPageSize + this.#currentLength;
    /* v8 ignore next -- unreachable before a multi-gigabyte field corpus */
    if (location > 0xffffffff) {
      throw new RangeError(
        "The compact search index cannot exceed 4,294,967,295 characters per field.",
      );
    }

    this.#starts[index] = location;
    this.#currentParts.push(text);
    this.#currentLength += text.length;
  }

  finish(): CompactTextStore {
    this.#flush();
    this.#starts[this.#size] = this.#pages.length * compactPageSize;
    return new CompactTextStore(
      this.#longTexts,
      this.#pages,
      this.#primaryFingerprints,
      this.#secondaryFingerprints,
      this.#starts,
    );
  }

  #flush(): void {
    if (this.#currentParts.length === 0) {
      return;
    }
    this.#pages.push(this.#currentParts.join(""));
    this.#currentLength = 0;
    this.#currentParts = [];
  }
}

class CompactTextStore {
  readonly #longTexts: ReadonlyMap<number, string>;
  readonly #pages: readonly string[];
  readonly #primaryFingerprints: Uint32Array;
  readonly #secondaryFingerprints: Uint32Array;
  readonly #starts: Uint32Array;

  constructor(
    longTexts: ReadonlyMap<number, string>,
    pages: readonly string[],
    primaryFingerprints: Uint32Array,
    secondaryFingerprints: Uint32Array,
    starts: Uint32Array,
  ) {
    this.#longTexts = longTexts;
    this.#pages = pages;
    this.#primaryFingerprints = primaryFingerprints;
    this.#secondaryFingerprints = secondaryFingerprints;
    this.#starts = starts;
  }

  mightContain(
    index: number,
    primaryQueryFingerprint: number,
    secondaryQueryFingerprint: number,
  ): boolean {
    return (
      fingerprintIncludes(
        this.#primaryFingerprints[index]!,
        primaryQueryFingerprint,
      ) &&
      fingerprintIncludes(
        this.#secondaryFingerprints[index]!,
        secondaryQueryFingerprint,
      )
    );
  }

  rangeAt(index: number): StoredTextRange {
    const longText = this.#longTexts.get(index);
    if (longText !== undefined) {
      return { end: longText.length, start: 0, text: longText };
    }

    const location = this.#starts[index]!;
    const nextLocation = this.#starts[index + 1]!;
    const pageIndex = location >>> 24;
    const start = location & compactPageMask;
    const text = this.#pages[pageIndex]!;
    const end =
      nextLocation >>> 24 === pageIndex
        ? nextLocation & compactPageMask
        : text.length;
    return { end, start, text };
  }
}

function isWordBoundary(
  text: string,
  index: number,
  rangeStart: number,
): boolean {
  return index === rangeStart || !wordCharacterPattern.test(text[index - 1]!);
}

function findSubstringIndex(
  text: string,
  query: string,
  start: number,
  end: number,
): number {
  const lastStart = end - query.length;

  search: for (let index = start; index <= lastStart; index += 1) {
    for (let queryIndex = 0; queryIndex < query.length; queryIndex += 1) {
      if (text[index + queryIndex] !== query[queryIndex]) {
        continue search;
      }
    }
    return index;
  }

  return -1;
}

function scoreTextRange(
  text: string,
  start: number,
  end: number,
  query: string,
): number | undefined {
  const textLength = end - start;

  if (textLength === query.length && text.startsWith(query, start)) {
    return exactScore;
  }
  if (text.startsWith(query, start)) {
    return prefixScore - (textLength - query.length);
  }

  const substringIndex = findSubstringIndex(text, query, start, end);
  if (substringIndex !== -1) {
    const category = isWordBoundary(text, substringIndex, start)
      ? boundarySubstringScore
      : substringScore;
    return (
      category - (substringIndex - start) * 2 - (textLength - query.length)
    );
  }

  let queryIndex = 0;
  let firstIndex = -1;
  let previousIndex = -2;
  let lastIndex = -1;
  let consecutiveCount = 0;
  let boundaryCount = 0;

  for (
    let textIndex = start;
    textIndex < end && queryIndex < query.length;
    textIndex += 1
  ) {
    if (text[textIndex] !== query[queryIndex]) {
      continue;
    }
    if (firstIndex === -1) {
      firstIndex = textIndex - start;
    }
    if (textIndex === previousIndex + 1) {
      consecutiveCount += 1;
    }
    if (isWordBoundary(text, textIndex, start)) {
      boundaryCount += 1;
    }
    previousIndex = textIndex;
    lastIndex = textIndex - start;
    queryIndex += 1;
  }

  if (queryIndex !== query.length) {
    return undefined;
  }

  const category =
    boundaryCount === query.length
      ? boundarySubsequenceScore
      : subsequenceScore;
  const span = lastIndex - firstIndex + 1;
  const gaps = span - query.length;
  return (
    category +
    consecutiveCount * 100 +
    boundaryCount * 50 -
    gaps * 10 -
    firstIndex * 2 -
    (textLength - query.length)
  );
}

function findMatchedIndexes(
  text: string,
  query: string,
  start: number,
  end: number,
): number[] {
  const textLength = end - start;
  if (
    (textLength === query.length && text.startsWith(query, start)) ||
    text.startsWith(query, start)
  ) {
    return Array.from({ length: query.length }, (_, index) => index);
  }

  const substringIndex = findSubstringIndex(text, query, start, end);
  if (substringIndex !== -1) {
    return Array.from(
      { length: query.length },
      (_, index) => substringIndex - start + index,
    );
  }

  const indexes: number[] = [];
  let queryIndex = 0;
  for (
    let textIndex = start;
    textIndex < end && queryIndex < query.length;
    textIndex += 1
  ) {
    if (text[textIndex] === query[queryIndex]) {
      indexes.push(textIndex - start);
      queryIndex += 1;
    }
  }
  return indexes;
}

function isBetter(left: Candidate, right: Candidate): boolean {
  return (
    left.score > right.score ||
    (left.score === right.score && left.index < right.index)
  );
}

function isWorse(left: Candidate, right: Candidate): boolean {
  return (
    left.score < right.score ||
    (left.score === right.score && left.index > right.index)
  );
}

class BoundedCandidateHeap {
  readonly #candidates: Candidate[] = [];
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  add(candidate: Candidate): void {
    if (this.#candidates.length < this.#limit) {
      this.#candidates.push(candidate);
      this.#bubbleUp(this.#candidates.length - 1);
      return;
    }
    const worst = this.#candidates[0]!;
    if (!isBetter(candidate, worst)) {
      return;
    }
    this.#candidates[0] = candidate;
    this.#bubbleDown(0);
  }

  values(): Candidate[] {
    return [...this.#candidates];
  }

  #bubbleDown(startIndex: number): void {
    let parentIndex = startIndex;
    while (true) {
      const leftIndex = parentIndex * 2 + 1;
      if (leftIndex >= this.#candidates.length) {
        return;
      }
      const rightIndex = leftIndex + 1;
      const worstChildIndex =
        rightIndex < this.#candidates.length &&
        isWorse(this.#candidates[rightIndex]!, this.#candidates[leftIndex]!)
          ? rightIndex
          : leftIndex;
      if (
        !isWorse(
          this.#candidates[worstChildIndex]!,
          this.#candidates[parentIndex]!,
        )
      ) {
        return;
      }
      [this.#candidates[parentIndex], this.#candidates[worstChildIndex]] = [
        this.#candidates[worstChildIndex]!,
        this.#candidates[parentIndex]!,
      ];
      parentIndex = worstChildIndex;
    }
  }

  #bubbleUp(startIndex: number): void {
    let childIndex = startIndex;
    while (childIndex > 0) {
      const parentIndex = Math.floor((childIndex - 1) / 2);
      const child = this.#candidates[childIndex]!;
      const parent = this.#candidates[parentIndex]!;
      if (!isWorse(child, parent)) {
        return;
      }
      [this.#candidates[parentIndex], this.#candidates[childIndex]] = [
        child,
        parent,
      ];
      childIndex = parentIndex;
    }
  }
}

export class FuzzyEngineBuilder {
  readonly #builders: readonly CompactTextStoreBuilder[];
  readonly #options: EngineOptions;
  readonly #size: number;
  #nextIndex = 0;

  constructor(size: number, options: EngineOptions) {
    this.#builders = options.fieldWeights.map(
      () => new CompactTextStoreBuilder(size),
    );
    this.#options = options;
    this.#size = size;
  }

  add(texts: readonly string[]): void {
    if (texts.length !== this.#builders.length) {
      throw new RangeError(
        "Every indexed item must contain the configured number of fields.",
      );
    }
    this.#add(texts, 0);
  }

  addFrom(texts: readonly string[], offset: number): void {
    if (
      offset < 0 ||
      !Number.isSafeInteger(offset) ||
      offset + this.#builders.length > texts.length
    ) {
      throw new RangeError(
        "Every indexed item must contain the configured number of fields.",
      );
    }
    this.#add(texts, offset);
  }

  #add(texts: readonly string[], offset: number): void {
    if (this.#nextIndex >= this.#size) {
      throw new RangeError(
        "The fuzzy index received more items than expected.",
      );
    }

    for (
      let fieldIndex = 0;
      fieldIndex < this.#builders.length;
      fieldIndex += 1
    ) {
      const text = texts[offset + fieldIndex];
      if (typeof text !== "string") {
        throw new TypeError("Searchable field getters must return strings.");
      }
      this.#builders[fieldIndex]!.add(
        this.#nextIndex,
        normalizeText(
          text,
          this.#options.ignoreDiacritics,
          this.#options.locale,
        ),
      );
    }
    this.#nextIndex += 1;
  }

  finish(): FuzzyEngine {
    if (this.#nextIndex !== this.#size) {
      throw new RangeError(
        "The fuzzy index received fewer items than expected.",
      );
    }
    return new FuzzyEngine(
      this.#size,
      this.#options,
      this.#builders.map((builder) => builder.finish()),
    );
  }
}

export class FuzzyEngine {
  readonly #options: EngineOptions;
  readonly #size: number;
  readonly #stores: readonly CompactTextStore[];

  constructor(
    size: number,
    options: EngineOptions,
    stores: readonly CompactTextStore[],
  ) {
    this.#options = options;
    this.#size = size;
    this.#stores = stores;
  }

  get size(): number {
    return this.#size;
  }

  beginSearch(query: string, limit: number): FuzzyEngineSearch {
    return new FuzzyEngineSearch(
      this.#options,
      this.#size,
      this.#stores,
      query,
      limit,
    );
  }

  search(query: string, limit: number): readonly EngineResult[] {
    const search = this.beginSearch(query, limit);
    search.step(this.#size);
    return search.results();
  }
}

export class FuzzyEngineSearch {
  readonly #candidates: Candidate[] = [];
  readonly #heap: BoundedCandidateHeap | undefined;
  readonly #limit: number;
  readonly #normalisedQuery: string;
  readonly #options: EngineOptions;
  readonly #primaryQueryFingerprint: number;
  readonly #secondaryQueryFingerprint: number;
  readonly #size: number;
  readonly #stores: readonly CompactTextStore[];
  #nextIndex = 0;

  constructor(
    options: EngineOptions,
    size: number,
    stores: readonly CompactTextStore[],
    query: string,
    limit: number,
  ) {
    this.#limit = limit;
    this.#normalisedQuery = normalizeText(
      query.trim(),
      options.ignoreDiacritics,
      options.locale,
    );
    this.#options = options;
    this.#primaryQueryFingerprint = createFingerprint(
      this.#normalisedQuery,
      primaryFingerprintMultiplier,
    );
    this.#secondaryQueryFingerprint = createFingerprint(
      this.#normalisedQuery,
      secondaryFingerprintMultiplier,
    );
    this.#size = size;
    this.#stores = stores;
    this.#heap = Number.isFinite(limit)
      ? new BoundedCandidateHeap(limit)
      : undefined;

    if (limit === 0 || this.#normalisedQuery.length === 0) {
      this.#nextIndex = size;
    }
  }

  get done(): boolean {
    return this.#nextIndex >= this.#size;
  }

  step(maximumItems: number): void {
    const end = Math.min(this.#size, this.#nextIndex + maximumItems);

    for (let itemIndex = this.#nextIndex; itemIndex < end; itemIndex += 1) {
      let bestFieldIndex = -1;
      let bestScore = Number.NEGATIVE_INFINITY;

      for (
        let fieldIndex = 0;
        fieldIndex < this.#stores.length;
        fieldIndex += 1
      ) {
        const store = this.#stores[fieldIndex]!;
        if (
          !store.mightContain(
            itemIndex,
            this.#primaryQueryFingerprint,
            this.#secondaryQueryFingerprint,
          )
        ) {
          continue;
        }
        const range = store.rangeAt(itemIndex);
        const score = scoreTextRange(
          range.text,
          range.start,
          range.end,
          this.#normalisedQuery,
        );
        if (score === undefined) {
          continue;
        }
        const weightedScore = score * this.#options.fieldWeights[fieldIndex]!;
        if (weightedScore > bestScore) {
          bestFieldIndex = fieldIndex;
          bestScore = weightedScore;
        }
      }

      if (bestFieldIndex !== -1) {
        const candidate = { index: itemIndex, score: bestScore };
        if (this.#heap === undefined) {
          this.#candidates.push(candidate);
        } else {
          this.#heap.add(candidate);
        }
      }
    }

    this.#nextIndex = end;
  }

  results(): readonly EngineResult[] {
    if (!this.done) {
      throw new Error("The fuzzy search has not finished.");
    }
    if (this.#limit === 0) {
      return [];
    }
    if (this.#normalisedQuery.length === 0) {
      const resultCount = Math.min(this.#size, this.#limit);
      return Array.from({ length: resultCount }, (_, index) => ({
        index,
        matches: [],
        score: 0,
      }));
    }

    const ranked = this.#heap?.values() ?? this.#candidates;
    ranked.sort((left, right) => {
      if (left.score !== right.score) {
        return right.score - left.score;
      }
      return left.index - right.index;
    });

    return ranked.map((candidate) => ({
      index: candidate.index,
      matches: this.#createMatches(candidate.index),
      score: candidate.score,
    }));
  }

  #createMatches(index: number): readonly EngineMatch[] {
    const matches: EngineMatch[] = [];

    for (
      let fieldIndex = 0;
      fieldIndex < this.#stores.length;
      fieldIndex += 1
    ) {
      const store = this.#stores[fieldIndex]!;
      if (
        !store.mightContain(
          index,
          this.#primaryQueryFingerprint,
          this.#secondaryQueryFingerprint,
        )
      ) {
        continue;
      }
      const range = store.rangeAt(index);
      if (
        scoreTextRange(
          range.text,
          range.start,
          range.end,
          this.#normalisedQuery,
        ) === undefined
      ) {
        continue;
      }
      matches.push({
        fieldIndex,
        indexes: findMatchedIndexes(
          range.text,
          this.#normalisedQuery,
          range.start,
          range.end,
        ),
      });
    }

    return matches;
  }
}
