import { benchmarkPublicApi } from "@lucid-softworks/vitest-config/benchmark";
import { bench, describe } from "vitest";

import { createFuzzyIndex, fuzzySearch } from "../src/index.js";
import * as publicApi from "../src/index.js";

benchmarkPublicApi("@lucid-softworks/fuzzy-search", publicApi);

const smoke = process.env.VITEST_BENCHMARK_SMOKE === "1";
const scales = smoke ? [100] : [100, 10_000, 100_000, 1_000_000, 10_000_000];

function getBenchmarkText(item: number): string {
  return `item ${item.toString().padStart(8, "0")} searchable value`;
}

function getBenchmarkOptions(size: number): {
  iterations: number;
  time: number;
  warmupIterations: number;
  warmupTime: number;
} {
  const iterations =
    size >= 10_000_000
      ? 1
      : size >= 1_000_000
        ? 3
        : size >= 100_000
          ? 5
          : size >= 10_000
            ? 20
            : 100;

  return {
    iterations,
    time: 0,
    warmupIterations: size >= 1_000_000 ? 0 : 1,
    warmupTime: 0,
  };
}

for (const size of scales) {
  describe(`${size.toLocaleString()} items`, () => {
    const items = Array.from({ length: size }, (_, index) => index);
    const index = createFuzzyIndex(items, { getText: getBenchmarkText });
    const benchmarkOptions = getBenchmarkOptions(size);

    bench(
      "construct an index",
      () => {
        createFuzzyIndex(items, { getText: getBenchmarkText });
      },
      benchmarkOptions,
    );

    bench(
      "exact query, top 20",
      () => {
        index.search(`item ${(size - 1).toString().padStart(8, "0")}`, {
          limit: 20,
        });
      },
      benchmarkOptions,
    );

    bench(
      "prefix query, top 20",
      () => {
        index.search("item 000", { limit: 20 });
      },
      benchmarkOptions,
    );

    bench(
      "sparse query, top 20",
      () => {
        index.search("i999sv", { limit: 20 });
      },
      benchmarkOptions,
    );

    bench(
      "absent query, top 20",
      () => {
        index.search("no matching record", { limit: 20 });
      },
      benchmarkOptions,
    );

    if (size <= 100_000) {
      bench(
        "one-shot query, top 20",
        () => {
          fuzzySearch(items, "item 42", {
            getText: getBenchmarkText,
            limit: 20,
          });
        },
        benchmarkOptions,
      );
    }
  });
}
