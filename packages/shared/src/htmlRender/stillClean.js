import { stillCleaner } from "./stillCleaner.ts";

const clean = stillCleaner();

Object.defineProperty(globalThis, "t3CleanStill", {
  value: (markup, reference, policy) => clean(markup, policy, reference),
});
