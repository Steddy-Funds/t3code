import * as NodeFS from "node:fs";
export const fixture = NodeFS.readFileSync(".t3/perf/records.tsp", "utf8");
export const large = fixture
  .repeat(Math.ceil(5000 / (fixture.split("\n").length - 1)))
  .split("\n")
  .slice(0, 5000)
  .join("\n");
export const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
export function report(name, samples, unit = "ms") {
  const sorted = samples.toSorted((a, b) => a - b);
  const p = (q) => sorted[Math.ceil(q * sorted.length) - 1]?.toFixed(3);
  console.log(
    name,
    samples.length,
    samples.length ? "p50 " + p(0.5) + " p95 " + p(0.95) + " " + unit : "no samples",
  );
}
