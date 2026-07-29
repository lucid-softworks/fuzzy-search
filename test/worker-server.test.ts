import { describe, expect, it } from "vitest";

import type {
  WorkerRequest,
  WorkerResponse,
} from "../src/internal/worker-protocol.js";
import {
  attachFuzzyWorkerServer,
  serializeWorkerError,
  type FuzzyWorkerScope,
} from "../src/internal/worker-server.js";

const engineOptions = {
  fieldWeights: [1],
  ignoreDiacritics: true,
  locale: undefined,
};

function createServer(
  options: Parameters<typeof attachFuzzyWorkerServer>[1] = {},
): {
  readonly responses: WorkerResponse[];
  readonly send: (request: WorkerRequest) => void;
  readonly stop: () => void;
} {
  const responses: WorkerResponse[] = [];
  const listeners = new Set<(event: MessageEvent<WorkerRequest>) => void>();
  const scope: FuzzyWorkerScope = {
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    postMessage: (message) => {
      responses.push(message);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
  };
  const stop = attachFuzzyWorkerServer(scope, options);
  return {
    responses,
    send: (request) => {
      const event = { data: request } as MessageEvent<WorkerRequest>;
      for (const listener of listeners) {
        listener(event);
      }
    },
    stop,
  };
}

function waitForTasks(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
}

describe("worker server", () => {
  it("reports protocol ordering and field-shape errors", async () => {
    const server = createServer();

    server.send({ id: 1, texts: ["one"], type: "add" });
    server.send({ id: 2, type: "finish" });
    server.send({ id: 3, limit: 1, query: "one", type: "search" });
    await waitForTasks();

    expect(server.responses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          error: expect.objectContaining({
            message: "The fuzzy worker index has not been initialized.",
          }),
          id: 1,
          type: "error",
        }),
        expect.objectContaining({ id: 2, type: "error" }),
        expect.objectContaining({
          error: expect.objectContaining({
            message: "The fuzzy worker index has not finished building.",
          }),
          id: 3,
          type: "error",
        }),
      ]),
    );

    server.send({
      id: 4,
      options: { ...engineOptions, fieldWeights: [] },
      size: 0,
      type: "initialize",
    });
    expect(server.responses.at(-1)).toMatchObject({
      error: {
        message: "The fuzzy worker requires at least one searchable field.",
      },
      id: 4,
      type: "error",
    });

    server.send({
      id: 5,
      options: { ...engineOptions, fieldWeights: [1, 1] },
      size: 1,
      type: "initialize",
    });
    server.send({ id: 6, texts: ["incomplete"], type: "add" });
    expect(server.responses.at(-1)).toMatchObject({
      error: {
        message: "A worker build chunk did not contain complete field data.",
      },
      id: 6,
      type: "error",
    });
  });

  it("reports incomplete, excessive, and invalid build data", () => {
    const incomplete = createServer();
    incomplete.send({
      id: 1,
      options: engineOptions,
      size: 1,
      type: "initialize",
    });
    incomplete.send({ id: 2, type: "finish" });
    expect(incomplete.responses.at(-1)).toMatchObject({
      error: {
        message: "The fuzzy index received fewer items than expected.",
      },
      type: "error",
    });

    const excessive = createServer();
    excessive.send({
      id: 1,
      options: engineOptions,
      size: 1,
      type: "initialize",
    });
    excessive.send({ id: 2, texts: ["one", "two"], type: "add" });
    expect(excessive.responses.at(-1)).toMatchObject({
      error: {
        message: "The fuzzy index received more items than expected.",
      },
      type: "error",
    });

    const invalid = createServer();
    invalid.send({
      id: 1,
      options: engineOptions,
      size: 1,
      type: "initialize",
    });
    invalid.send({
      id: 2,
      texts: [42] as unknown as string[],
      type: "add",
    });
    expect(invalid.responses.at(-1)).toMatchObject({
      error: {
        message: "Searchable field getters must return strings.",
      },
      type: "error",
    });
  });

  it("queues searches, yields, and cancels cooperatively", async () => {
    const server = createServer({
      searchStepSize: 1,
      yieldToMessages: () => Promise.resolve(),
    });
    server.send({
      id: 1,
      options: engineOptions,
      size: 3,
      type: "initialize",
    });
    server.send({ id: 2, texts: ["one", "two", "three"], type: "add" });
    server.send({ id: 3, type: "finish" });
    server.send({ id: 4, limit: 2, query: "oe", type: "search" });
    server.send({ id: 5, limit: 2, query: "tw", type: "search" });
    server.send({ id: 4, type: "cancel" });

    await waitForTasks();

    expect(server.responses).toEqual(
      expect.arrayContaining([
        { id: 4, type: "cancelled" },
        expect.objectContaining({
          id: 5,
          results: [
            expect.objectContaining({
              index: 1,
            }),
          ],
          type: "results",
        }),
      ]),
    );
  });

  it("stops an in-progress search without posting a stale result", async () => {
    let resume: (() => void) | undefined;
    const server = createServer({
      searchStepSize: 1,
      yieldToMessages: () =>
        new Promise((resolve) => {
          resume = resolve;
        }),
    });
    server.send({
      id: 1,
      options: engineOptions,
      size: 2,
      type: "initialize",
    });
    server.send({ id: 2, texts: ["one", "two"], type: "add" });
    server.send({ id: 3, type: "finish" });
    server.send({ id: 4, limit: 2, query: "o", type: "search" });
    server.stop();
    resume?.();
    await waitForTasks();

    expect(server.responses).not.toContainEqual(
      expect.objectContaining({ id: 4, type: "results" }),
    );
  });

  it("serializes ordinary and non-Error failures", () => {
    const withoutStack = new Error("without stack");
    Object.defineProperty(withoutStack, "stack", { value: undefined });

    expect(serializeWorkerError(withoutStack)).toEqual({
      message: "without stack",
      name: "Error",
    });
    expect(serializeWorkerError("plain failure")).toEqual({
      message: "plain failure",
      name: "Error",
    });
  });
});
