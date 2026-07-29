import type {
  FuzzySearchField,
  FuzzySearchIndexOptions,
  FuzzySearchQueryOptions,
  FuzzySearchResult,
} from "./index.js";
import {
  indexesToRanges,
  normalizeWithMapping,
  type EngineOptions,
  type EngineResult,
} from "./internal/engine.js";
import type {
  SerializedWorkerError,
  WorkerRequest,
  WorkerResponse,
} from "./internal/worker-protocol.js";

export interface FuzzySearchWorkerIndexOptions<
  T,
> extends FuzzySearchIndexOptions<T> {
  /** Number of items extracted and sent to the worker at once. */
  readonly chunkSize?: number;
  /** Cancels construction and terminates the worker. */
  readonly signal?: AbortSignal;
  /** Creates the worker, primarily for custom CSP or bundler requirements. */
  readonly workerFactory?: () => Worker;
}

export interface FuzzySearchWorkerQueryOptions extends FuzzySearchQueryOptions {
  /** Cancels an in-progress or queued search. */
  readonly signal?: AbortSignal;
}

export interface FuzzySearchWorkerIndex<T> {
  /** Number of indexed items. */
  readonly size: number;
  /** Terminates the worker and rejects outstanding searches. */
  dispose(): void;
  /** Searches away from the main thread. */
  search(
    query: string,
    options?: FuzzySearchWorkerQueryOptions,
  ): Promise<readonly FuzzySearchResult<T>[]>;
}

interface ResolvedWorkerField<T> {
  readonly getText: (item: T, index: number) => string;
  readonly weight: number;
}

interface PendingRequest {
  readonly reject: (error: unknown) => void;
  readonly resolve: (response: WorkerResponse) => void;
}

interface WorkerRequestHandle {
  readonly id: number;
  readonly promise: Promise<WorkerResponse>;
}

type WorkerRequestWithoutId = WorkerRequest extends infer Request
  ? Request extends { readonly id: number }
    ? Omit<Request, "id">
    : never
  : never;

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function deserializeError(error: SerializedWorkerError): Error {
  const deserialized = new Error(error.message);
  deserialized.name = error.name;
  if (error.stack !== undefined) {
    deserialized.stack = error.stack;
  }
  return deserialized;
}

function resolveWorkerFields<T>(
  options: FuzzySearchIndexOptions<T>,
): readonly ResolvedWorkerField<T>[] {
  if (options.getText !== undefined && options.fields !== undefined) {
    throw new TypeError("Provide either getText or fields, not both.");
  }

  const fields: readonly FuzzySearchField<T>[] | undefined =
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

function resolveWorkerLimit(limit: number | undefined): number {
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

function resolveChunkSize(chunkSize: number | undefined): number {
  const resolved = chunkSize ?? 25_000;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new RangeError("The worker chunk size must be a positive integer.");
  }
  return resolved;
}

function createDefaultWorker(): Worker {
  return new Worker(new URL("./worker-runtime.js", import.meta.url), {
    name: "@lucid-softworks/fuzzy-search",
    type: "module",
  });
}

class WorkerClient {
  readonly #pending = new Map<number, PendingRequest>();
  readonly #worker: Worker;
  #disposeError: unknown = new Error("The fuzzy worker index was disposed.");
  #disposed = false;
  #nextId = 1;

  constructor(worker: Worker) {
    this.#worker = worker;
    worker.addEventListener("message", this.#handleMessage);
    worker.addEventListener("error", this.#handleError);
  }

  cancel(id: number): void {
    const pending = this.#pending.get(id);
    /* v8 ignore next -- guards a cancellation racing a completed response */
    if (pending === undefined) {
      return;
    }
    this.#pending.delete(id);
    pending.reject(createAbortError());
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker messages do not accept targetOrigin.
    this.#worker.postMessage({ id, type: "cancel" } satisfies WorkerRequest);
  }

  dispose(
    error: unknown = new Error("The fuzzy worker index was disposed."),
  ): void {
    if (this.#disposed) {
      return;
    }
    this.#disposeError = error;
    this.#disposed = true;
    this.#worker.removeEventListener("message", this.#handleMessage);
    this.#worker.removeEventListener("error", this.#handleError);
    this.#worker.terminate();
    for (const pending of this.#pending.values()) {
      pending.reject(error);
    }
    this.#pending.clear();
  }

  request(request: WorkerRequestWithoutId): WorkerRequestHandle {
    if (this.#disposed) {
      return {
        id: 0,
        promise: Promise.reject(this.#disposeError),
      };
    }

    const id = this.#nextId;
    this.#nextId += 1;
    const promise = new Promise<WorkerResponse>((resolve, reject) => {
      this.#pending.set(id, { reject, resolve });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker messages do not accept targetOrigin.
      this.#worker.postMessage({ ...request, id } as WorkerRequest);
    });
    return { id, promise };
  }

  readonly #handleError = (event: ErrorEvent): void => {
    this.dispose(
      new Error(
        event.message || "The fuzzy search worker failed unexpectedly.",
      ),
    );
  };

  readonly #handleMessage = (event: MessageEvent<WorkerResponse>): void => {
    const response = event.data;
    const pending = this.#pending.get(response.id);
    if (pending === undefined) {
      return;
    }
    this.#pending.delete(response.id);

    if (response.type === "error") {
      pending.reject(deserializeError(response.error));
    } else if (response.type === "cancelled") {
      pending.reject(createAbortError());
    } else {
      pending.resolve(response);
    }
  };
}

class FuzzySearchWorkerIndexImplementation<
  T,
> implements FuzzySearchWorkerIndex<T> {
  readonly #client: WorkerClient;
  readonly #engineOptions: EngineOptions;
  readonly #fields: readonly ResolvedWorkerField<T>[];
  readonly #items: readonly T[];

  constructor(
    client: WorkerClient,
    engineOptions: EngineOptions,
    fields: readonly ResolvedWorkerField<T>[],
    items: readonly T[],
  ) {
    this.#client = client;
    this.#engineOptions = engineOptions;
    this.#fields = fields;
    this.#items = items;
  }

  get size(): number {
    return this.#items.length;
  }

  dispose(): void {
    this.#client.dispose();
  }

  async search(
    query: string,
    options: FuzzySearchWorkerQueryOptions = {},
  ): Promise<readonly FuzzySearchResult<T>[]> {
    if (options.signal?.aborted === true) {
      throw createAbortError();
    }

    const handle = this.#client.request({
      limit: resolveWorkerLimit(options.limit),
      query,
      type: "search",
    });
    const abort = (): void => {
      this.#client.cancel(handle.id);
    };
    options.signal?.addEventListener("abort", abort, { once: true });

    try {
      const response = await handle.promise;
      if (response.type !== "results") {
        throw new Error("The fuzzy worker returned an unexpected response.");
      }
      return this.#createResults(response.results);
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  }

  #createResults(
    results: readonly EngineResult[],
  ): readonly FuzzySearchResult<T>[] {
    return results.map((result) => ({
      index: result.index,
      item: this.#items[result.index]!,
      matches: result.matches.map((match) => {
        const original = this.#fields[match.fieldIndex]!.getText(
          this.#items[result.index]!,
          result.index,
        );
        if (typeof original !== "string") {
          throw new TypeError("Searchable field getters must return strings.");
        }
        const mapping = normalizeWithMapping(
          original,
          this.#engineOptions.ignoreDiacritics,
          this.#engineOptions.locale,
        );
        return {
          fieldIndex: match.fieldIndex,
          ranges: indexesToRanges(match.indexes, mapping),
        };
      }),
      score: result.score,
    }));
  }
}

/** Builds a compact fuzzy index incrementally in a browser worker. */
export async function createFuzzyWorkerIndex<T>(
  items: Iterable<T>,
  options: FuzzySearchWorkerIndexOptions<T>,
): Promise<FuzzySearchWorkerIndex<T>> {
  const { chunkSize, signal, workerFactory, ...indexOptions } = options;
  if (signal?.aborted === true) {
    throw createAbortError();
  }

  const materializedItems = Array.isArray(items) ? items : [...items];
  const fields = resolveWorkerFields(indexOptions);
  const resolvedChunkSize = resolveChunkSize(chunkSize);
  const engineOptions: EngineOptions = {
    fieldWeights: fields.map((field) => field.weight),
    ignoreDiacritics: indexOptions.ignoreDiacritics ?? true,
    locale: indexOptions.locale,
  };
  const client = new WorkerClient((workerFactory ?? createDefaultWorker)());
  const abort = (): void => {
    client.dispose(createAbortError());
  };
  signal?.addEventListener("abort", abort, { once: true });

  try {
    await client.request({
      options: engineOptions,
      size: materializedItems.length,
      type: "initialize",
    }).promise;

    for (
      let start = 0;
      start < materializedItems.length;
      start += resolvedChunkSize
    ) {
      const end = Math.min(materializedItems.length, start + resolvedChunkSize);
      const texts: string[] = [];
      for (let index = start; index < end; index += 1) {
        const item = materializedItems[index]!;
        for (const field of fields) {
          const text = field.getText(item, index);
          if (typeof text !== "string") {
            throw new TypeError(
              "Searchable field getters must return strings.",
            );
          }
          texts.push(text);
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- backpressure bounds transient cloned strings in both threads.
      await client.request({ texts, type: "add" }).promise;
    }

    await client.request({ type: "finish" }).promise;
    return new FuzzySearchWorkerIndexImplementation(
      client,
      engineOptions,
      fields,
      materializedItems,
    );
  } catch (error) {
    client.dispose(error);
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
