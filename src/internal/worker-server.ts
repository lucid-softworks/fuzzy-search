import { FuzzyEngine, FuzzyEngineBuilder } from "./engine.js";
import type {
  SerializedWorkerError,
  WorkerRequest,
  WorkerResponse,
} from "./worker-protocol.js";

export interface FuzzyWorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<WorkerRequest>) => void,
  ): void;
  postMessage(message: WorkerResponse): void;
  removeEventListener(
    type: "message",
    listener: (event: MessageEvent<WorkerRequest>) => void,
  ): void;
}

interface WorkerServerOptions {
  readonly searchStepSize?: number;
  readonly yieldToMessages?: () => Promise<void>;
}

export function serializeWorkerError(error: unknown): SerializedWorkerError {
  if (error instanceof Error) {
    return {
      message: error.message,
      name: error.name,
      ...(error.stack === undefined ? {} : { stack: error.stack }),
    };
  }
  return {
    message: String(error),
    name: "Error",
  };
}

/** Attaches the fuzzy-search protocol to a worker-like message scope. */
export function attachFuzzyWorkerServer(
  workerScope: FuzzyWorkerScope,
  options: WorkerServerOptions = {},
): () => void {
  const cancelledSearches = new Set<number>();
  const searchQueue: Extract<WorkerRequest, { type: "search" }>[] = [];
  const searchStepSize = options.searchStepSize ?? 250_000;
  const yieldToMessages =
    options.yieldToMessages ??
    (() =>
      new Promise((resolve) => {
        setTimeout(resolve, 0);
      }));

  let builder: FuzzyEngineBuilder | undefined;
  let engine: FuzzyEngine | undefined;
  let fieldCount = 0;
  let processingSearches = false;
  let disposed = false;

  function postError(id: number, error: unknown): void {
    workerScope.postMessage({
      error: serializeWorkerError(error),
      id,
      type: "error",
    }); // oxlint-disable-line unicorn/require-post-message-target-origin -- Worker messages do not accept targetOrigin.
  }

  function acknowledge(id: number): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker messages do not accept targetOrigin.
    workerScope.postMessage({ id, type: "acknowledge" });
  }

  async function processSearches(): Promise<void> {
    if (processingSearches) {
      return;
    }
    processingSearches = true;

    while (searchQueue.length > 0) {
      const request = searchQueue.shift()!;
      try {
        if (engine === undefined) {
          throw new Error("The fuzzy worker index has not finished building.");
        }
        const search = engine.beginSearch(request.query, request.limit);

        while (!search.done && !cancelledSearches.has(request.id)) {
          if (disposed) {
            break;
          }
          search.step(searchStepSize);
          if (!search.done) {
            // oxlint-disable-next-line no-await-in-loop -- yielding lets cancellation messages interrupt a long scan.
            await yieldToMessages();
          }
        }

        if (disposed) {
          break;
        }
        if (cancelledSearches.delete(request.id)) {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker messages do not accept targetOrigin.
          workerScope.postMessage({ id: request.id, type: "cancelled" });
        } else {
          workerScope.postMessage({
            id: request.id,
            results: search.results(),
            type: "results",
          }); // oxlint-disable-line unicorn/require-post-message-target-origin -- Worker messages do not accept targetOrigin.
        }
      } catch (error) {
        postError(request.id, error);
      }
    }

    processingSearches = false;
  }

  const handleMessage = (event: MessageEvent<WorkerRequest>): void => {
    const request = event.data;

    try {
      switch (request.type) {
        case "initialize": {
          if (request.options.fieldWeights.length === 0) {
            throw new RangeError(
              "The fuzzy worker requires at least one searchable field.",
            );
          }
          builder = new FuzzyEngineBuilder(request.size, request.options);
          engine = undefined;
          fieldCount = request.options.fieldWeights.length;
          acknowledge(request.id);
          break;
        }
        case "add": {
          if (builder === undefined) {
            throw new Error("The fuzzy worker index has not been initialized.");
          }
          if (request.texts.length % fieldCount !== 0) {
            throw new RangeError(
              "A worker build chunk did not contain complete field data.",
            );
          }
          for (
            let offset = 0;
            offset < request.texts.length;
            offset += fieldCount
          ) {
            builder.addFrom(request.texts, offset);
          }
          acknowledge(request.id);
          break;
        }
        case "finish": {
          if (builder === undefined) {
            throw new Error("The fuzzy worker index has not been initialized.");
          }
          engine = builder.finish();
          builder = undefined;
          acknowledge(request.id);
          break;
        }
        case "search": {
          searchQueue.push(request);
          void processSearches();
          break;
        }
        case "cancel": {
          cancelledSearches.add(request.id);
          break;
        }
      }
    } catch (error) {
      postError(request.id, error);
    }
  };
  workerScope.addEventListener("message", handleMessage);

  return () => {
    disposed = true;
    builder = undefined;
    engine = undefined;
    searchQueue.length = 0;
    cancelledSearches.clear();
    workerScope.removeEventListener("message", handleMessage);
  };
}
