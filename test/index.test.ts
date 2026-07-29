import { describe, expect, it } from "vitest";

import {
  createFuzzyIndex,
  fuzzySearch,
  type FuzzySearchField,
} from "../src/index.js";

function identity(value: string): string {
  return value;
}

describe("fuzzySearch", () => {
  it("ranks exact, prefix, boundary, consecutive, and sparse matches", () => {
    const values = [
      "northern railway",
      "North Yorkshire",
      "tiny",
      "New York",
      "ny",
    ];

    const results = fuzzySearch(values, "ny", {
      getText: (value) => value,
    });

    expect(results.map((result) => result.item)).toEqual([
      "ny",
      "New York",
      "North Yorkshire",
      "tiny",
      "northern railway",
    ]);
    expect(results.map((result) => result.score)).toEqual(
      [...results]
        .map((result) => result.score)
        .toSorted((left, right) => right - left),
    );
  });

  it("keeps source order when scores are equal", () => {
    const results = fuzzySearch(["cat", "cat", "cat"], "cat", {
      getText: (value) => value,
      limit: 2,
    });

    expect(results.map((result) => result.index)).toEqual([0, 1]);
  });

  it("maintains the best bounded results as heap candidates are replaced", () => {
    const results = fuzzySearch(
      ["za", "a", "z---a", "ab", "x a", "another"],
      "a",
      {
        getText: identity,
        limit: 3,
      },
    );

    expect(results.map((result) => result.item)).toEqual([
      "a",
      "ab",
      "another",
    ]);

    const alternateHeapOrder = fuzzySearch(
      ["zzzzzzzza", "za", "a", "ab"],
      "a",
      {
        getText: identity,
        limit: 3,
      },
    );
    expect(alternateHeapOrder.map((result) => result.item)).toEqual([
      "a",
      "ab",
      "za",
    ]);
  });

  it("maps case, compatibility characters, emoji, and accents to original ranges", () => {
    const [result] = fuzzySearch(["☕ Café ﬁnale"], "cafe final", {
      getText: (value) => value,
    });

    expect(result?.matches).toEqual([
      {
        fieldIndex: 0,
        ranges: [[2, 11]],
      },
    ]);
  });

  it("supports significant diacritics and locale-aware casing", () => {
    const accentSensitive = createFuzzyIndex(["cafe", "café"], {
      getText: (value) => value,
      ignoreDiacritics: false,
    });
    expect(accentSensitive.search("café").map((result) => result.item)).toEqual(
      ["café"],
    );

    const turkish = createFuzzyIndex(["Isparta", "İzmir"], {
      getText: (value) => value,
      locale: "tr",
    });
    expect(turkish.search("ısp").map((result) => result.item)).toEqual([
      "Isparta",
    ]);
  });

  it("searches weighted fields and reports matches for every matching field", () => {
    const countries = [
      { code: "US", name: "United States" },
      { code: "GB", name: "United Kingdom" },
    ];
    const results = fuzzySearch(countries, "us", {
      fields: [
        { getText: (country) => country.name },
        { getText: (country) => country.code, weight: 2 },
      ],
    });

    expect(results[0]?.item).toBe(countries[0]);
    expect(results[0]?.matches).toEqual([
      {
        fieldIndex: 0,
        ranges: [
          [0, 1],
          [7, 8],
        ],
      },
      { fieldIndex: 1, ranges: [[0, 2]] },
    ]);

    const weighted = fuzzySearch(
      [{ primary: "alpha", secondary: "alpha" }],
      "alpha",
      {
        fields: [
          { getText: (item) => item.primary, weight: 2 },
          { getText: (item) => item.secondary },
          { getText: () => "unrelated" },
        ],
      },
    );
    expect(weighted[0]?.matches.map((match) => match.fieldIndex)).toEqual([
      0, 1,
    ]);
  });

  it("returns source items for a blank query and respects limits", () => {
    const index = createFuzzyIndex(["one", "two", "three"], {
      getText: (value) => value,
    });

    expect(index.search("  ", { limit: 2 })).toEqual([
      { index: 0, item: "one", matches: [], score: 0 },
      { index: 1, item: "two", matches: [], score: 0 },
    ]);
    expect(index.search("", { limit: 0 })).toEqual([]);
  });

  it("accepts iterables and reuses an immutable text snapshot", () => {
    const item = { name: "Original" };
    const items = new Set([item, { name: "Secondary" }]);
    const index = createFuzzyIndex(items, {
      getText: (value, sourceIndex) => `${sourceIndex} ${value.name}`,
    });
    item.name = "Changed";

    expect(index.size).toBe(2);
    expect(index.search("original")[0]?.item).toBe(item);
    expect(index.search("changed")).toEqual([]);
  });

  it("returns no results for empty collections and absent queries", () => {
    const empty = createFuzzyIndex<string>([], {
      getText: (value) => value,
    });
    const populated = createFuzzyIndex(["alpha"], {
      getText: (value) => value,
    });

    expect(empty.search("alpha")).toEqual([]);
    expect(populated.search("zulu")).toEqual([]);
  });

  it("validates field configuration, values, weights, and limits", () => {
    expect(() =>
      createFuzzyIndex(["one"], {
        fields: [{ getText: identity }],
        getText: identity,
      }),
    ).toThrow("Provide either getText or fields, not both.");
    expect(() => createFuzzyIndex(["one"], {})).toThrow(
      "At least one searchable field is required.",
    );
    expect(() => createFuzzyIndex(["one"], { fields: [] })).toThrow(
      "At least one searchable field is required.",
    );
    for (const weight of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createFuzzyIndex(["one"], {
          fields: [{ getText: identity, weight }],
        }),
      ).toThrow("Field weights must be positive finite numbers.");
    }
    const invalidGetter = (() => 42) as unknown as (value: string) => string;
    expect(() => createFuzzyIndex(["one"], { getText: invalidGetter })).toThrow(
      "Searchable field getters must return strings.",
    );

    const index = createFuzzyIndex(["one"], { getText: identity });
    for (const limit of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => index.search("one", { limit })).toThrow(
        "The result limit must be a non-negative safe integer or Infinity.",
      );
    }
    expect(
      index.search("one", { limit: Number.POSITIVE_INFINITY }),
    ).toHaveLength(1);
  });

  it("allows dynamically constructed field lists", () => {
    const fields: FuzzySearchField<{ name: string }>[] = [
      { getText: (item) => item.name },
    ];
    const index = createFuzzyIndex([{ name: "Alpha" }], { fields });

    expect(index.search("alp")[0]?.item.name).toBe("Alpha");
  });

  it("validates getters again when creating highlighted results", () => {
    let calls = 0;
    const getter = (value: string): string => {
      calls += 1;
      return calls === 1 ? value : (42 as unknown as string);
    };
    const index = createFuzzyIndex(["alpha"], { getText: getter });

    expect(() => index.search("alpha")).toThrow(
      "Searchable field getters must return strings.",
    );
  });
});
