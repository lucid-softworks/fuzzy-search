# `@lucid-softworks/fuzzy-search`

Fast, dependency-free fuzzy search with reusable indexes and match
highlighting.

## One-shot search

```ts
import { fuzzySearch } from "@lucid-softworks/fuzzy-search";

const countries = [
  { code: "DK", name: "Denmark" },
  { code: "JP", name: "Japan" },
  { code: "US", name: "United States" },
];

const results = fuzzySearch(countries, "unit st", {
  getText: (country) => country.name,
  limit: 20,
});

console.log(results[0]?.item);
```

## Reusable indexes

Create an index once when the same collection will receive multiple queries:

```ts
import { createFuzzyIndex } from "@lucid-softworks/fuzzy-search";

const countries = [
  { code: "DK", name: "Denmark" },
  { code: "JP", name: "Japan" },
  { code: "US", name: "United States" },
];

const index = createFuzzyIndex(countries, {
  fields: [
    {
      getText: (country) => country.name,
      weight: 1,
    },
    {
      getText: (country) => country.code,
      weight: 2,
    },
  ],
});

const results = index.search("jp", { limit: 20 });
```

Results are ordered by match quality and then by their original collection
position. Exact, prefix, word-boundary, consecutive, and sparse ordered
matches receive progressively lower scores.

## Browser workers

Use a worker index for large collections so construction and searching do not
block rendering or input:

```ts
import { createFuzzyWorkerIndex } from "@lucid-softworks/fuzzy-search";

const countries = [
  { code: "DK", name: "Denmark" },
  { code: "JP", name: "Japan" },
  { code: "US", name: "United States" },
];

const index = await createFuzzyWorkerIndex(countries, {
  getText: (country) => country.name,
});

let activeSearch: AbortController | undefined;

async function searchCountries(query: string) {
  activeSearch?.abort();
  activeSearch = new AbortController();

  return index.search(query, {
    limit: 20,
    signal: activeSearch.signal,
  });
}
```

Construction sends searchable text to the worker in bounded chunks. Search
cancellation is cooperative, so a superseded query can stop between scan
chunks rather than occupying the worker until completion. Call
`index.dispose()` when the collection is no longer needed.

## Highlighting

Each result contains end-exclusive ranges mapped to the field's original text:

```ts
import { fuzzySearch } from "@lucid-softworks/fuzzy-search";

const [result] = fuzzySearch(["Café København"], "cafe kob", {
  getText: (value) => value,
});

console.log(result?.matches);
```

Matching is case-insensitive and ignores diacritics by default. Set
`ignoreDiacritics: false` when accents must be significant, or provide
`locale` for locale-aware case conversion.

The index snapshots searchable text but retains the original item references.
Rebuild it after changing a searchable field so highlighting continues to map
to the same text that was indexed.

Finite result limits use a bounded heap, so result-selection memory depends on
the requested limit rather than the number of matching items.

Normalized text is stored in compact shared pages with typed-array offsets and
count fingerprints. This avoids retaining separate original and normalized
strings for every field while safely rejecting most impossible matches before
full scoring.

## Benchmarks

Run the timing and memory benchmarks across collections from 100 through
10,000,000 items:

```sh
pnpm bench
```

The memory benchmark requires a Node.js runtime that supports `--expose-gc`.
Use `pnpm bench:smoke` for the small timing benchmark used by CI.
