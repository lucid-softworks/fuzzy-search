import { createFuzzyIndex } from "../dist/index.js";

const scales =
  process.env.VITEST_BENCHMARK_SMOKE === "1"
    ? [100]
    : [100, 10_000, 100_000, 1_000_000, 10_000_000];

if (globalThis.gc === undefined) {
  throw new Error("Run the memory benchmark with --expose-gc.");
}

function getText(item) {
  return `item ${item.toString().padStart(8, "0")} searchable value`;
}

function formatBytes(bytes) {
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unitIndex = 0;

  while (Math.abs(value) >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(2)} ${units[unitIndex]}`;
}

process.stdout.write(
  "items\tdataset heap\tindex heap\tindex buffers\tindex retained\tindex RSS\n",
);

for (const size of scales) {
  globalThis.gc();
  const baseline = process.memoryUsage();
  let items = Array.from({ length: size }, (_, index) => index);
  globalThis.gc();
  const withDataset = process.memoryUsage();
  let index = createFuzzyIndex(items, { getText });
  globalThis.gc();
  const withIndex = process.memoryUsage();

  process.stdout.write(
    `${[
      size.toLocaleString(),
      formatBytes(withDataset.heapUsed - baseline.heapUsed),
      formatBytes(withIndex.heapUsed - withDataset.heapUsed),
      formatBytes(withIndex.arrayBuffers - withDataset.arrayBuffers),
      formatBytes(
        withIndex.heapUsed -
          withDataset.heapUsed +
          (withIndex.arrayBuffers - withDataset.arrayBuffers),
      ),
      formatBytes(withIndex.rss - withDataset.rss),
    ].join("\t")}\n`,
  );

  if (index.size !== size) {
    throw new Error("The measured index did not contain every item.");
  }

  index = undefined;
  items = undefined;
}
