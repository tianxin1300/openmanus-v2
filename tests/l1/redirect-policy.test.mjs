import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

test("src contains no fetch redirect:error configuration", async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");
  const files = await sourceFiles(root);
  const forbidden = new RegExp(String.raw`\\bredirect\\s*:\\s*["']error["']`);
  const matches = [];
  for (const path of files) {
    const source = await readFile(path, "utf8");
    if (forbidden.test(source)) matches.push(path.slice(root.length + 1));
  }
  assert.deepEqual(matches, [], "Workers fetch must use redirect: manual or follow");
});
