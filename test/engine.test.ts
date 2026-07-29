import { describe, expect, it } from "vitest";

import { FuzzyEngineBuilder, normalizeText } from "../src/internal/engine.js";

const options = {
  fieldWeights: [1],
  ignoreDiacritics: true,
  locale: undefined,
};

describe("FuzzyEngineBuilder", () => {
  it("validates exact and flattened field data", () => {
    const builder = new FuzzyEngineBuilder(1, {
      ...options,
      fieldWeights: [1, 1],
    });

    expect(() => builder.add(["one"])).toThrow(
      "Every indexed item must contain the configured number of fields.",
    );
    for (const offset of [-1, 0.5, 2]) {
      expect(() => builder.addFrom(["one", "two"], offset)).toThrow(
        "Every indexed item must contain the configured number of fields.",
      );
    }
    expect(() => builder.add([42 as unknown as string, "two"])).toThrow(
      "Searchable field getters must return strings.",
    );

    builder.addFrom(["ignored", "one", "two"], 1);
    expect(() => builder.add(["three", "four"])).toThrow(
      "The fuzzy index received more items than expected.",
    );
  });

  it("requires every declared item before finishing", () => {
    const builder = new FuzzyEngineBuilder(1, options);
    expect(() => builder.finish()).toThrow(
      "The fuzzy index received fewer items than expected.",
    );
  });

  it("supports incremental searches and guards unfinished results", () => {
    const builder = new FuzzyEngineBuilder(3, options);
    builder.add(["alpha"]);
    builder.add(["beta"]);
    builder.add(["gamma"]);
    const engine = builder.finish();
    const search = engine.beginSearch("aa", Number.POSITIVE_INFINITY);

    expect(search.done).toBe(false);
    expect(() => search.results()).toThrow(
      "The fuzzy search has not finished.",
    );
    search.step(1);
    expect(search.done).toBe(false);
    search.step(10);
    expect(search.done).toBe(true);
    expect(search.results().map((result) => result.index)).toEqual([0, 2]);
  });

  it("uses its fingerprints only as a safe prefilter", () => {
    const builder = new FuzzyEngineBuilder(1, {
      ...options,
      fieldWeights: [1, 1],
    });
    // Space and "5" collide in both compact count fingerprints.
    builder.add(["5", " "]);
    const engine = builder.finish();

    expect(engine.search("5", Number.POSITIVE_INFINITY)).toEqual([
      {
        index: 0,
        matches: [{ fieldIndex: 0, indexes: [0] }],
        score: 1_000_000,
      },
    ]);
  });

  it("scores consecutive portions of an otherwise sparse match", () => {
    const builder = new FuzzyEngineBuilder(1, options);
    builder.add(["axbc"]);

    expect(builder.finish().search("abc", 1)[0]).toMatchObject({
      index: 0,
      matches: [{ fieldIndex: 0, indexes: [0, 2, 3] }],
    });
  });

  it("reads text across compact page and long-text storage paths", () => {
    const halfPage = "a".repeat(1 << 23);
    const pagedBuilder = new FuzzyEngineBuilder(3, options);
    pagedBuilder.add([halfPage]);
    pagedBuilder.add([halfPage]);
    pagedBuilder.add(["b"]);
    expect(pagedBuilder.finish().search("b", 1)[0]?.index).toBe(2);

    const overflowingBuilder = new FuzzyEngineBuilder(2, options);
    overflowingBuilder.add(["a".repeat((1 << 24) - 1)]);
    overflowingBuilder.add(["bb"]);
    expect(overflowingBuilder.finish().search("bb", 1)[0]?.index).toBe(1);

    const longBuilder = new FuzzyEngineBuilder(1, options);
    longBuilder.add([`${halfPage}${halfPage}`]);
    expect(longBuilder.finish().search("a", 1)[0]?.index).toBe(0);
  });

  it("normalizes with and without locale or diacritic folding", () => {
    expect(normalizeText("CAFÉ", true, undefined)).toBe("cafe");
    expect(normalizeText("CAFÉ", false, undefined)).toBe("café");
    expect(normalizeText("I", true, "tr")).toBe("ı");
  });
});
