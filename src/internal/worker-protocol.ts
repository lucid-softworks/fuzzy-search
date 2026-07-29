import type { EngineOptions, EngineResult } from "./engine.js";

export interface SerializedWorkerError {
  readonly message: string;
  readonly name: string;
  readonly stack?: string;
}

export type WorkerRequest =
  | {
      readonly id: number;
      readonly options: EngineOptions;
      readonly size: number;
      readonly type: "initialize";
    }
  | {
      readonly id: number;
      readonly texts: readonly string[];
      readonly type: "add";
    }
  | {
      readonly id: number;
      readonly type: "finish";
    }
  | {
      readonly id: number;
      readonly limit: number;
      readonly query: string;
      readonly type: "search";
    }
  | {
      readonly id: number;
      readonly type: "cancel";
    };

export type WorkerResponse =
  | {
      readonly id: number;
      readonly type: "acknowledge";
    }
  | {
      readonly id: number;
      readonly results: readonly EngineResult[];
      readonly type: "results";
    }
  | {
      readonly id: number;
      readonly type: "cancelled";
    }
  | {
      readonly error: SerializedWorkerError;
      readonly id: number;
      readonly type: "error";
    };
