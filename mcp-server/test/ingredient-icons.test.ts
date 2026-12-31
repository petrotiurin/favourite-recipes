// The ingredients' icons (lib/ingredient-icons.ts): made for a commit's new catalogue items, in that commit, and never in its way. GitHub and
// OpenRouter are fakes.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";

Object.assign(process.env, { GITHUB_TOKEN: "gh-test", MCP_AUTH_TOKEN: "secret", OPENROUTER_API_KEY: "or-test" });
const { createFakeGitHub } = await import("../scripts/fakes.ts");
const { ChangeSet, isAllowedPath } = await import("../lib/github.ts");
const { applyCatalogueChange, loadCatalogue, writeCatalogue } = await import("../lib/catalogue.ts");
const { MAX_ICONS } = await import("../lib/ingredient-icons.ts");
const { config } = await import("../lib/config.ts");

const agent = { role: "agent" } as const;
const png = (background: any) => sharp({ create: { width: 400, height: 400, channels: 4, background } });
let drawn: Buffer, opaque: Buffer, github: any, asked: any[], reply: (body: any) => Response;
const image = (b: Buffer) => Response.json({ data: [{ b64_json: b.toString("base64") }] });

before(async () => {
  // a tall thing off centre on nothing
  const bottle = await png("#a33").resize(100, 300).png().toBuffer();
  drawn = await png({ r: 0, g: 0, b: 0, alpha: 0 }).composite([{ input: bottle, left: 20, top: 60 }]).png().toBuffer();
  opaque = await png("#fff").png().toBuffer();
  globalThis.fetch = async (url: any, init: any) => {
    if (String(url).startsWith("https://api.github.com/")) return github.fetch(url, init);
    assert.equal(String(url), "https://openrouter.ai/api/v1/images");
    const body = JSON.parse(init.body);
    asked.push(body);
    return reply(body);
  };
});
beforeEach(() => {
  github = createFakeGitHub();
  asked = [];
  reply = () => image(drawn);
  config.openrouterKey = "or-test";
});

const add = (id: string, name: string, more = {}) => ({ add: { id, name, section: "Pantry", unit: "g", ...more } }) as any;
async function commit(...changes: any[]) {
  const cs = new ChangeSet();
  let cat = await loadCatalogue(cs);
  for (const c of changes) cat = applyCatalogueChange(cat, c).catalogue;
  writeCatalogue(cs, cat);
  await cs.commit("test", agent);
  return github.commitLog.at(-1).paths.sort();
}

test("a new ingredient's icon lands in the same commit: a transparent 192px square, centred", async () => {
  assert.deepEqual(await commit(add("sumac", "Sumac")), ["data/ingredients.json", "images/ingredients/sumac.webp"]);
  assert.equal(github.commitLog.length, 1);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].model, "openai/gpt-image-2.5-flare");
  assert.equal(asked[0].background, "transparent");
  assert.equal(asked[0].quality, "low");
  assert.match(asked[0].prompt, /photograph of Sumac, a cooking ingredient \(Pantry\)/);
  const { data, info } = await sharp(github.files.get("images/ingredients/sumac.webp")).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [192, 192]);
  const alpha = (x: number, y: number) => data[(y * 192 + x) * 4 + 3];
  assert.equal(alpha(2, 96), 0);
  assert.ok(alpha(96, 10) > 200 && alpha(96, 182) > 200, "fills the height, in the middle");
});

test("nothing is asked for without a new item to buy: another change, a never-bought item, a commit without the catalogue, or no key", async () => {
  assert.deepEqual(await commit({ alias: { item: "garlic", name: "stinking rose" } }), ["data/ingredients.json"]);
  assert.deepEqual(await commit({ add: { id: "ice", name: "Ice", skip: true } }), ["data/ingredients.json"]);
  const cs = new ChangeSet();
  cs.write("use-by.json", Buffer.from("{}"));
  await cs.commit("test", agent);
  config.openrouterKey = undefined;
  assert.deepEqual(await commit(add("sumac", "Sumac")), ["data/ingredients.json"]);
  assert.equal(asked.length, 0);
});

test("an icon that fails never stops the commit, and the next catalogue change tries it again", async () => {
  github.files.set("images/ingredients/garlic.webp", drawn);
  for (const id of Object.keys(JSON.parse(github.files.get("data/ingredients.json").toString()))) github.files.set(`images/ingredients/${id}.webp`, drawn);
  reply = (b) => (b.prompt.includes("Sumac") ? Response.json({ error: { message: "busy" } }, { status: 503 }) : image(opaque));
  assert.deepEqual(await commit(add("sumac", "Sumac"), add("mace", "Mace")), ["data/ingredients.json"], "one refused, one drawn on white");
  reply = () => image(drawn);
  assert.deepEqual(await commit({ alias: { item: "garlic", name: "stinking rose" } }), ["data/ingredients.json", "images/ingredients/mace.webp", "images/ingredients/sumac.webp"]);
});

test("a commit makes a few at most, and a removed item's icon goes with it", async () => {
  const many = Array.from({ length: MAX_ICONS + 3 }, (_, k) => add(`thing-${k}`, `Thing number ${k}`));
  assert.equal((await commit(...many)).length, MAX_ICONS + 1);
  assert.equal(asked.length, MAX_ICONS);
  assert.ok(github.files.has("images/ingredients/thing-0.webp"));
  await commit({ remove: { item: "thing-0" } });
  assert.equal(github.files.has("images/ingredients/thing-0.webp"), false);
});

test("the server may write icons there and nothing else", () => {
  assert.ok(isAllowedPath("images/ingredients/red-onion.webp"));
  for (const p of ["images/ingredients/red-onion.svg", "images/ingredients/../x.webp", "images/ingredients/a/b.webp"]) assert.equal(isAllowedPath(p), false, p);
});
