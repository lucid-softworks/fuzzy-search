import { describe, expect, it } from "vitest";

import {
  createFuzzyWorkerIndex,
  fuzzySearch,
  type FuzzySearchWorkerIndexOptions,
} from "../src/index.js";
import type {
  WorkerRequest,
  WorkerResponse,
} from "../src/internal/worker-protocol.js";
import {
  attachFuzzyWorkerServer,
  type FuzzyWorkerScope,
} from "../src/internal/worker-server.js";

type ErrorListener = (event: ErrorEvent) => void;
type MessageListener = (event: MessageEvent<WorkerResponse>) => void;

function identity(value: string): string {
  return value;
}

class InMemoryWorker {
  readonly #errorListeners = new Set<ErrorListener>();
  readonly #messageListeners = new Set<MessageListener>();
  readonly #serverMessageListeners = new Set<
    (event: MessageEvent<WorkerRequest>) => void
  >();
  readonly #scope: FuzzyWorkerScope;
  readonly #stopServer: () => void;
  terminated = false;

  constructor(searchStepSize?: number) {
    this.#scope = {
      addEventListener: (_type, listener) => {
        this.#serverMessageListeners.add(listener);
      },
      postMessage: (message) => {
        queueMicrotask(() => {
          const event = { data: message } as MessageEvent<WorkerResponse>;
          for (const listener of this.#messageListeners) {
            listener(event);
          }
        });
      },
      removeEventListener: (_type, listener) => {
        this.#serverMessageListeners.delete(listener);
      },
    };
    this.#stopServer = attachFuzzyWorkerServer(
      this.#scope,
      searchStepSize === undefined ? {} : { searchStepSize },
    );
  }

  addEventListener(type: string, listener: EventListener): void {
    if (type === "message") {
      this.#messageListeners.add(listener as unknown as MessageListener);
    } else if (type === "error") {
      this.#errorListeners.add(listener as unknown as ErrorListener);
    }
  }

  postMessage(message: WorkerRequest): void {
    queueMicrotask(() => {
      const event = { data: message } as MessageEvent<WorkerRequest>;
      for (const listener of this.#serverMessageListeners) {
        listener(event);
      }
    });
  }

  fail(message: string): void {
    const event = { message } as ErrorEvent;
    for (const listener of this.#errorListeners) {
      listener(event);
    }
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (type === "message") {
      this.#messageListeners.delete(listener as unknown as MessageListener);
    } else if (type === "error") {
      this.#errorListeners.delete(listener as unknown as ErrorListener);
    }
  }

  terminate(): void {
    this.terminated = true;
    this.#stopServer();
  }
}

class ScriptedWorker {
  readonly #errorListeners = new Set<ErrorListener>();
  readonly #messageListeners = new Set<MessageListener>();
  readonly #searchResponse: (
    request: Extract<WorkerRequest, { type: "search" }>,
  ) => WorkerResponse;
  terminated = false;

  constructor(
    searchResponse: (
      request: Extract<WorkerRequest, { type: "search" }>,
    ) => WorkerResponse,
  ) {
    this.#searchResponse = searchResponse;
  }

  addEventListener(type: string, listener: EventListener): void {
    if (type === "message") {
      this.#messageListeners.add(listener as unknown as MessageListener);
    } else if (type === "error") {
      this.#errorListeners.add(listener as unknown as ErrorListener);
    }
  }

  postMessage(request: WorkerRequest): void {
    if (request.type === "cancel") {
      return;
    }
    const response =
      request.type === "search"
        ? this.#searchResponse(request)
        : ({ id: request.id, type: "acknowledge" } satisfies WorkerResponse);
    queueMicrotask(() => {
      const event = { data: response } as MessageEvent<WorkerResponse>;
      for (const listener of this.#messageListeners) {
        listener(event);
      }
    });
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (type === "message") {
      this.#messageListeners.delete(listener as unknown as MessageListener);
    } else if (type === "error") {
      this.#errorListeners.delete(listener as unknown as ErrorListener);
    }
  }

  terminate(): void {
    this.terminated = true;
  }
}

function createOptions<T>(
  worker: InMemoryWorker,
  options: Omit<FuzzySearchWorkerIndexOptions<T>, "workerFactory">,
): FuzzySearchWorkerIndexOptions<T> {
  return {
    ...options,
    workerFactory: () => worker as unknown as Worker,
  };
}

describe("createFuzzyWorkerIndex", () => {
  it("builds in chunks and produces the same weighted results off-thread", async () => {
    const worker = new InMemoryWorker();
    const countries = [
      { code: "DK", name: "Denmark" },
      { code: "JP", name: "Japan" },
      { code: "US", name: "United States" },
    ];
    const fields = [
      { getText: (country: (typeof countries)[number]) => country.name },
      {
        getText: (country: (typeof countries)[number]) => country.code,
        weight: 2,
      },
    ];
    const index = await createFuzzyWorkerIndex(
      new Set(countries),
      createOptions(worker, { chunkSize: 1, fields }),
    );

    const expected = fuzzySearch(countries, "jp", { fields, limit: 2 });
    await expect(index.search("jp", { limit: 2 })).resolves.toEqual(expected);
    expect(index.size).toBe(3);

    index.dispose();
    expect(worker.terminated).toBe(true);
    await expect(index.search("jp")).rejects.toThrow(
      "The fuzzy worker index was disposed.",
    );
    index.dispose();
  });

  it("supports empty collections, unlimited results, and pre-aborted searches", async () => {
    const worker = new InMemoryWorker();
    const index = await createFuzzyWorkerIndex(
      [],
      createOptions<string>(worker, {
        getText: (value) => value,
      }),
    );

    await expect(
      index.search("", { limit: Number.POSITIVE_INFINITY }),
    ).resolves.toEqual([]);

    const controller = new AbortController();
    controller.abort();
    await expect(
      index.search("anything", { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(index.search("anything", { limit: -1 })).rejects.toThrow(
      "The result limit must be a non-negative safe integer or Infinity.",
    );
  });

  it("cooperatively cancels searches between index chunks", async () => {
    const worker = new InMemoryWorker(1);
    const values = Array.from({ length: 100 }, (_, index) => `item ${index}`);
    const index = await createFuzzyWorkerIndex(
      values,
      createOptions(worker, { getText: (value) => value }),
    );
    const controller = new AbortController();

    const search = index.search("ie9", { signal: controller.signal });
    controller.abort();

    await expect(search).rejects.toMatchObject({ name: "AbortError" });
  });

  it("validates worker configuration and searchable values", async () => {
    const worker = new InMemoryWorker();

    await expect(
      createFuzzyWorkerIndex(
        ["one"],
        createOptions(worker, {
          fields: [{ getText: identity }],
          getText: identity,
        }),
      ),
    ).rejects.toThrow("Provide either getText or fields, not both.");
    await expect(
      createFuzzyWorkerIndex(["one"], createOptions(worker, { fields: [] })),
    ).rejects.toThrow("At least one searchable field is required.");
    await expect(
      createFuzzyWorkerIndex(
        ["one"],
        createOptions(worker, {
          fields: [{ getText: identity, weight: 0 }],
        }),
      ),
    ).rejects.toThrow("Field weights must be positive finite numbers.");
    await expect(
      createFuzzyWorkerIndex(
        ["one"],
        createOptions(worker, { chunkSize: 0, getText: identity }),
      ),
    ).rejects.toThrow("The worker chunk size must be a positive integer.");

    const invalidGetter = (() => 42) as unknown as (value: string) => string;
    await expect(
      createFuzzyWorkerIndex(
        ["one"],
        createOptions(worker, { getText: invalidGetter }),
      ),
    ).rejects.toThrow("Searchable field getters must return strings.");
  });

  it("cancels construction and disposes its worker", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      createFuzzyWorkerIndex(["one"], {
        getText: (value) => value,
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    const worker = new InMemoryWorker();
    const controller = new AbortController();
    await expect(
      createFuzzyWorkerIndex(
        ["one"],
        createOptions(worker, {
          getText: (value) => {
            controller.abort();
            return value;
          },
          signal: controller.signal,
        }),
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(worker.terminated).toBe(true);
  });

  it("propagates worker protocol errors and unexpected responses", async () => {
    const protocolErrorWorker = new ScriptedWorker((request) => ({
      error: {
        message: "worker exploded",
        name: "RangeError",
        stack: "worker stack",
      },
      id: request.id,
      type: "error",
    }));
    const erroredIndex = await createFuzzyWorkerIndex(
      ["one"],
      createOptions(protocolErrorWorker as unknown as InMemoryWorker, {
        getText: (value) => value,
      }),
    );
    await expect(erroredIndex.search("one")).rejects.toMatchObject({
      message: "worker exploded",
      name: "RangeError",
      stack: "worker stack",
    });

    const stacklessErrorWorker = new ScriptedWorker((request) => ({
      error: {
        message: "stackless failure",
        name: "Error",
      },
      id: request.id,
      type: "error",
    }));
    const stacklessIndex = await createFuzzyWorkerIndex(
      ["one"],
      createOptions(stacklessErrorWorker as unknown as InMemoryWorker, {
        getText: (value) => value,
      }),
    );
    await expect(stacklessIndex.search("one")).rejects.toThrow(
      "stackless failure",
    );

    const cancelledWorker = new ScriptedWorker((request) => ({
      id: request.id,
      type: "cancelled",
    }));
    const cancelledIndex = await createFuzzyWorkerIndex(
      ["one"],
      createOptions(cancelledWorker as unknown as InMemoryWorker, {
        getText: (value) => value,
      }),
    );
    await expect(cancelledIndex.search("one")).rejects.toMatchObject({
      name: "AbortError",
    });

    const unexpectedWorker = new ScriptedWorker((request) => ({
      id: request.id,
      type: "acknowledge",
    }));
    const unexpectedIndex = await createFuzzyWorkerIndex(
      ["one"],
      createOptions(unexpectedWorker as unknown as InMemoryWorker, {
        getText: (value) => value,
      }),
    );
    await expect(unexpectedIndex.search("one")).rejects.toThrow(
      "The fuzzy worker returned an unexpected response.",
    );
  });

  it("rejects searches when the worker fails or is disposed while busy", async () => {
    const failingWorker = new InMemoryWorker(1);
    const failingIndex = await createFuzzyWorkerIndex(
      ["one", "two"],
      createOptions(failingWorker, { getText: (value) => value }),
    );
    const failedSearch = failingIndex.search("oe");
    failingWorker.fail("");
    await expect(failedSearch).rejects.toThrow(
      "The fuzzy search worker failed unexpectedly.",
    );

    const busyWorker = new InMemoryWorker(1);
    const busyIndex = await createFuzzyWorkerIndex(
      ["one", "two"],
      createOptions(busyWorker, { getText: (value) => value }),
    );
    const disposedSearch = busyIndex.search("oe");
    busyIndex.dispose();
    await expect(disposedSearch).rejects.toThrow(
      "The fuzzy worker index was disposed.",
    );
  });

  it("uses the default module worker and validates result getters", async () => {
    const scriptedWorker = new ScriptedWorker((request) => ({
      id: request.id,
      results: [
        {
          index: 0,
          matches: [{ fieldIndex: 0, indexes: [0] }],
          score: 1,
        },
      ],
      type: "results",
    }));
    const originalWorker = globalThis.Worker;
    globalThis.Worker = function WorkerStub() {
      return scriptedWorker;
    } as unknown as typeof Worker;

    try {
      let calls = 0;
      const index = await createFuzzyWorkerIndex(["one"], {
        getText: (value) => {
          calls += 1;
          return calls === 1 ? value : (42 as unknown as string);
        },
      });
      await expect(index.search("one")).rejects.toThrow(
        "Searchable field getters must return strings.",
      );
    } finally {
      globalThis.Worker = originalWorker;
    }
  });
});
