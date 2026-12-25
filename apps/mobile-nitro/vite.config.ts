import * as NodeURL from "node:url";
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

const NATIVE_PACKAGE = /^(?:nitro-ui-|nitro-networking|app-t3)[\w/-]*$/;
const NATIVE_STAND_INS = NodeURL.fileURLToPath(
  new URL("./src/testing/native.tsx", import.meta.url),
);
const setupFiles = ["../../packages/shared/src/testing/i18n.ts"];

export default defineConfig({
  run: {
    tasks: {
      test: {
        command: "vp test run",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
        },
      },
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          setupFiles,
          include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
        },
      },
      {
        extends: true,
        resolve: { alias: [{ find: NATIVE_PACKAGE, replacement: NATIVE_STAND_INS }] },
        test: {
          name: "screens",
          environment: "jsdom",
          setupFiles,
          include: ["src/**/*.screens.test.tsx"],
        },
      },
    ],
  },
});
