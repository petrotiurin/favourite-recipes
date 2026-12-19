// Langfuse tracing outside the chat turn: a generated recipe photo (its own trace, linked to the turn that asked for it) and the
// photo grouping call (a generation with its usage and cost). The Langfuse SDK exports to memory; OpenRouter is a stubbed fetch.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";

process.env.OPENROUTER_API_KEY = "or-image-test";
process.env.OPENROUTER_IMAGE_MODEL = "test/image";

const spans = new InMemorySpanExporter();
const realFetch = globalThis.fetch;
let reply: () => unknown;
let langfuse: any, config: any, images: any, grouper: any;

before(async () => {
  ({ config } = await import("../lib/config.ts"));
  langfuse = await import("../lib/langfuse.ts");
  images = await import("../lib/image-generation.ts");
  grouper = await import("../lib/photo-grouper.ts");
  langfuse.useTestExporter(spans);
  globalThis.fetch = (async () => Response.json(reply())) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
  langfuse.useTestExporter(null);
});
beforeEach(() => {
  spans.reset();
  config.langfusePublicKey = "pk-lf-test";
  config.langfuseSecretKey = "sk-lf-test";
  config.langfuseBaseUrl = "https://langfuse.test";
});

const attr = (s: any, k: string) => s.attributes[k];
const meta = (s: any, k: string) => {
  const v = attr(s, `langfuse.observation.metadata.${k}`);
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

test("a generated photo is traced in the session of the turn that asked for it, with its model, cost and the photo itself", async () => {
  reply = () => ({ model: "test/image-v2", provider: "Pics", data: [{ b64_json: JPEG.toString("base64") }], usage: { prompt_tokens: 100, completion_tokens: 900, total_tokens: 1000, cost: 0.01 } });
  const bytes = await images.generateDishImage({ title: "Pie", ingredients: [] }, { link: { sessionId: "conv-9", userId: "u9", traceId: "abc123" }, source: "tray" });
  assert.deepEqual(bytes, JPEG);
  await langfuse.idle();
  const all = spans.getFinishedSpans();
  const root: any = all.find((s: any) => s.name === "generate-recipe-photo");
  const gen: any = all.find((s: any) => s.name === "generate-image");
  assert.ok(root && gen);
  for (const s of [root, gen]) {
    assert.equal(attr(s, "session.id"), "conv-9", `${s.name} is in the chat's session`);
    assert.equal(attr(s, "user.id"), "u9");
    assert.deepEqual(attr(s, "langfuse.trace.tags"), ["image", "tray"]);
  }
  assert.equal(attr(root, "langfuse.observation.model.name"), "test/image", "the root shows the model");
  assert.equal(meta(root, "requestedBy"), "abc123", "the turn that asked for it");
  assert.equal(attr(gen, "langfuse.observation.model.name"), "test/image-v2", "the model OpenRouter served");
  assert.equal(meta(gen, "requestedModel"), "test/image");
  assert.equal(meta(gen, "provider"), "Pics");
  assert.deepEqual(JSON.parse(attr(gen, "langfuse.observation.cost_details")), { total: 0.01 });
  assert.match(attr(gen, "langfuse.observation.output"), /@@@langfuseMedia:type=image\/jpeg\|/, "the photo goes to Langfuse as media");
});

test("photo grouping is a generation: its usage and cost count, and a failure shows as an error", async () => {
  const trace = langfuse.startTrace({ name: "photo lot", model: "test/vision" });
  reply = () => ({ model: "test/grouper", answers: { p1_2: { probabilities: { same: 0.9 } } }, usage: { prompt_tokens: 50, completion_tokens: 1, total_tokens: 51, cost: 0.002 } });
  const out = await grouper.askSame(["data:image/jpeg;base64,AA==", "data:image/jpeg;base64,AA=="], [[1, 2]], { trace });
  assert.equal(out.get("1_2"), 0.9);
  reply = () => ({ answers: {} });
  await assert.rejects(grouper.askSame(["data:image/jpeg;base64,AA==", "data:image/jpeg;base64,AA=="], [[1, 2]], { trace }));
  trace.finish("done");
  await langfuse.idle();
  const gens: any[] = spans.getFinishedSpans().filter((s: any) => s.name === "photo-grouping");
  assert.equal(gens.length, 2);
  assert.ok(gens.every((g) => attr(g, "langfuse.observation.type") === "generation"));
  const ok = gens.find((g) => attr(g, "langfuse.observation.level") !== "ERROR");
  assert.deepEqual(JSON.parse(attr(ok, "langfuse.observation.cost_details")), { total: 0.002 });
  assert.equal(JSON.parse(attr(ok, "langfuse.observation.usage_details")).total_tokens, 51);
  assert.ok(gens.some((g) => attr(g, "langfuse.observation.level") === "ERROR"), "the failed call is an error");
  const root: any = spans.getFinishedSpans().find((s: any) => s.name === "photo lot");
  assert.equal(attr(root, "langfuse.observation.model.name"), "test/vision");
});
