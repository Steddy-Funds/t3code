import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const require = NodeModule.createRequire(import.meta.url);
const defaultDist = NodePath.resolve(NodePath.dirname(require.resolve("openpgp")), "..");
const defaultRoot = NodeURL.fileURLToPath(new URL("../.generated/openpgp/", import.meta.url));

export async function generateOpenPgpModule(root = defaultRoot, dist = defaultDist) {
  const source = await NodeFSP.readFile(NodePath.join(dist, "openpgp.min.js"), "utf8");
  if (!source.startsWith("/*! OpenPGP.js v6.3.3 ") || !/\r?\nvar openpgp=/.test(source)) {
    throw new Error("Retest the mobile OpenPGP factory before changing OpenPGP.js versions.");
  }
  const factory = `export function createMobileOpenPgp(crypto) { const window = { crypto }; ${source}\nreturn openpgp;\n}\n`;
  await NodeFSP.mkdir(root, { recursive: true });
  for (const [file, contents] of [
    ["index.js", factory],
    [
      "openpgp.min.js.map",
      await NodeFSP.readFile(NodePath.join(dist, "openpgp.min.js.map"), "utf8"),
    ],
    ["package.json", '{"main":"index.js","type":"module"}\n'],
    ["LICENSE", await NodeFSP.readFile(NodePath.resolve(dist, "../LICENSE"), "utf8")],
  ] as const) {
    const path = NodePath.join(root, file);
    const previous = await NodeFSP.readFile(path, "utf8").catch(() => null);
    if (previous === contents) continue;
    const temporary = `${path}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      await NodeFSP.writeFile(temporary, contents);
      await NodeFSP.rename(temporary, path);
    } catch (error) {
      await NodeFSP.rm(temporary, { force: true });
      throw error;
    }
  }
  return NodePath.join(root, "index.js");
}
