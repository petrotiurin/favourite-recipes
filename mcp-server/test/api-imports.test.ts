// Vercel compiles each api/*.ts to its own .js and ships only lib/**, workflows/** and ../shared/** as .ts
// (vercel.json includeFiles), so an api file importing another api file crashes in production with
// ERR_MODULE_NOT_FOUND (it did for /use-by importing ./stocktake.ts). Shared code goes in lib/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("no api/ file imports another api/ file", () => {
  const dir = new URL("../api/", import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const source = readFileSync(new URL(file, dir), "utf8");
    const bad = [...source.matchAll(/from\s+["'](\.\/[^"']+)["']/g)].map((m) => m[1]);
    assert.deepEqual(bad, [], `api/${file} imports ${bad.join(", ")}: move the shared code into lib/`);
  }
});
