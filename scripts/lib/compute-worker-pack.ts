// oxlint-disable effecttsgo/node-builtin-import -- Build configs read this before any Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const NAME = "compute-worker";
const require = NodeModule.createRequire(
  NodePath.join(import.meta.dirname, "../../apps/server/package.json"),
);

/**
 * Packs the sandbox worker and its Linux terminal addon as one file. The desktop app keeps the
 * server inside an ASAR and the CLI ships only its own platform's addon, so no host has the parts.
 */
export const computeWorkerPack = (outDir: string) => ({
  entry: { [NAME]: `src/compute/worker/main.ts` },
  outDir,
  sourcemap: false,
  minify: true,
  clean: false,
  outputOptions: { codeSplitting: false, charset: "ascii" as const, keepNames: true },
  deps: { alwaysBundle: [/^(?!node-pty$)/], neverBundle: ["node-pty"], onlyBundle: false as const },
  plugins: [
    {
      name: "t3code:compute-worker-archive",
      writeBundle(output: { readonly dir?: string | undefined }) {
        const dir = NodePath.resolve(output.dir ?? outDir);
        const script = `${NAME}.mjs`;
        const pty = NodePath.dirname(require.resolve("node-pty/package.json"));
        const addons = ["linux-x64", "linux-arm64"].map(
          (target) => `node-pty/prebuilds/${target}/pty.node`,
        );
        // Relative, since GNU tar reads "C:" in an archive's name as a remote host.
        NodeChildProcess.execFileSync(
          "tar",
          [
            "-cf",
            `${NAME}.tar`,
            script,
            "-C",
            NodePath.dirname(NodeFS.realpathSync(pty)),
            "node-pty/package.json",
            "node-pty/LICENSE",
            "node-pty/lib",
            ...addons,
          ],
          { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: "inherit" },
        );
        NodeFS.rmSync(NodePath.join(dir, script));
      },
    },
  ],
});
