/* v8 ignore file -- the worker server is tested through its injectable scope */

import {
  attachFuzzyWorkerServer,
  type FuzzyWorkerScope,
} from "./internal/worker-server.js";

attachFuzzyWorkerServer(globalThis as unknown as FuzzyWorkerScope);
