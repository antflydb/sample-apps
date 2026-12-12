import { Inference } from "./antfly-client/inference.js";

const ASSETS = new URL("./antfly-runtime/", import.meta.url).href;
// GLiNER labels. Only people and organizations become rolodex lookups; "programming
// language" and "place name" give the model somewhere else to put Zig and Portland.
const LABELS = ["person", "company", "organization", "programming language", "place name"];
const KINDS = { person: "person", company: "org", organization: "org" };

// Keep each encoder pass short, preserving multiword mentions across windows.
function extractionWindows(text) {
  const words = text.match(/\S+/gu) ?? [];
  const windows = [];
  for (let start = 0; start < words.length; start += 64) {
    windows.push(words.slice(start, start + 72).join(" "));
    if (start + 72 >= words.length) break;
  }
  return windows;
}

// The client falls back to its CPU build by itself when WebGPU is unavailable.
async function loadTextModel(files, signal) {
  const client = await Inference.create({ assets: ASSETS });
  try {
    const model = await client.loadModel(files, { backend: "webgpu", precision: "fp32", signal });
    return { client, reason: model.backend === "webgpu" ? undefined : model.fallbackReason };
  } catch (error) { client.dispose(); throw error; }
}

/** Load only after the caller has obtained explicit model-download consent. */
export async function createTextModels(modelFiles, { signal } = {}) {
  let gliner, disposed = false, queue = Promise.resolve();
  const dispose = () => {
    disposed = true;
    signal?.removeEventListener("abort", dispose);
    gliner?.client.dispose();
  };
  const assertActive = () => {
    signal?.throwIfAborted();
    if (disposed) throw new Error("Text models have been disposed");
  };
  signal?.addEventListener("abort", dispose, { once: true });
  try {
    assertActive();
    gliner = await loadTextModel(await modelFiles("gliner"), signal);
    assertActive();
  } catch (error) { dispose(); throw error; }

  async function extract(text) {
    assertActive();
    const mentions = [], seen = new Set();
    for (const content of extractionWindows(String(text))) {
      assertActive();
      const result = await gliner.client.extract({
        schema_version: 2,
        model: "gliner2.5-base-v1",
        inputs: [{ content }],
        schema: { entities: LABELS },
      }, { signal });
      for (const entity of result.value.data[0].entities ?? []) {
        const kind = KINDS[entity.label], name = entity.text.trim();
        const key = `${kind}:${name.toLocaleLowerCase("en")}`;
        if (!kind || !name || seen.has(key)) continue;
        seen.add(key);
        mentions.push({ text: name, kind });
      }
    }
    return mentions;
  }

  return {
    get recognitionModel() {
      const model = gliner.client.state.model;
      return model && gliner.reason ? { backend: model.backend, fallbackReason: gliner.reason } : model;
    },
    /** People and organizations named in the text: [{text, kind: "person"|"org"}]. */
    mentions(text) {
      const result = queue.then(() => extract(text));
      queue = result.catch(() => {});
      return result;
    },
    dispose,
  };
}
