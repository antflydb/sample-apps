// Package the pinned Antfly browser inference runtime and the Whisper and GLiNER weights.
// Network access, if any, is build-time only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, copyFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const app = dirname(fileURLToPath(import.meta.url));
const output = process.argv[2];
if (!output || output.startsWith("--") || process.argv.length !== 3) {
  throw new Error("Usage: node build_static_models.mjs <output-directory>");
}
const dist = resolve(output);
const cache = join(app, ".cache");
const vendor = join(app, "vendor");
const GLINER = {
  repository: "fastino/gliner2.5-base-v1",
  revision: "72ac19b486cd4557424c8d61114e7530c243e9b0",
  pins: {
    "config.json": "0eb92d00584d613aab32b2178f84a85176b62c87ae3689ce9084e83f6eba64d1",
    "encoder_config/config.json": "d36a845b9f25dcaf1ec45a1c4bdf65ea4ac20596537e14530ec9f660a63aeca4",
    "tokenizer.json": "cbc8ae6037812709c9c26f2a160f8dc48b0440bcb79c8141804259ae2d6adac3",
    "tokenizer_config.json": "0bf3ea0873234bd9bfdd3853c440395009ac6365a925b91654daed5396d655e1",
    "model.safetensors": "7274094de2e0c2a37a386f55fc4e23061a954da5bd7a335e7dfe56f2743c277a",
  },
};
// The official OpenAI checkpoint, unconverted. Antfly's browser runtime cannot load small.en yet.
const WHISPER = {
  repository: "openai/whisper-base.en",
  revision: "911407f4214e0e1d82085af863093ec0b66f9cd6",
  pins: {
    "config.json": "160c1df40a60d4ef5a6014d536fd845c33aabfd1f318458ac7f87cfe91ebbe76",
    "generation_config.json": "c5750f05d94777579e00ce26ef65e5d87c108439f90e3ac519df2587b9d5d41f",
    "tokenizer.json": "5eb60cec1e77aeeb6869a2bb5a8e01a84c3fe5d072d75369343021fe6f5310d0",
    "model.safetensors": "d4dd5542fd6a1d35639e21384238f3bfe6c557c849d392b5905d33ee29e71db5",
  },
};

function run(command, args) {
  const result = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal})`);
}
async function exists(path) {
  try { await access(path); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
async function hash(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
async function verify(path, expected) {
  if (await hash(path) !== expected) throw new Error(`Checksum mismatch: ${path}`);
}
async function acquire(model, root) {
  for (const [name, digest] of Object.entries(model.pins)) {
    const path = join(root, name);
    if (!(await exists(path))) {
      await mkdir(dirname(path), { recursive: true });
      const partial = `${path}.download`;
      run("curl", ["-fLsS", "--retry", "3", "--remove-on-error", `https://huggingface.co/${model.repository}/resolve/${model.revision}/${name}`, "-o", partial]);
      await verify(partial, digest);
      await rename(partial, path);
    } else {
      await verify(path, digest);
    }
  }
}
// Reuse the checkpoint a local Antfly install already downloaded, if it is the pinned one.
async function installedGliner() {
  const models = resolve(process.env.ANTFLY_INFERENCE_MODELS_DIR ?? join(homedir(), ".antfly/inference/models"));
  const owner = join(models, "fastino");
  if (!(await exists(owner))) return null;
  for (const name of (await readdir(owner)).sort()) {
    if (!name.startsWith("gliner2.5-base-v1")) continue;
    const directory = join(owner, name);
    const receipt = join(directory, ".antfly-download-complete.json");
    if (!(await exists(receipt))) continue;
    if (JSON.parse(await readFile(receipt, "utf8")).source?.resolved_revision !== GLINER.revision) continue;
    for (const [file, digest] of Object.entries(GLINER.pins)) await verify(join(directory, file), digest);
    return directory;
  }
  return null;
}
async function copy(path, destination) {
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(path, destination, constants.COPYFILE_FICLONE);
}

// One client and runtime serve both models; the runtime holds a CPU and a WebGPU build.
const pin = JSON.parse(await readFile(join(vendor, "antfly-runtime-provenance.json"), "utf8"));
async function packageRuntime() {
  const archive = join(vendor, pin.archive);
  await verify(archive, pin.archiveSha256);
  const root = join(cache, "antfly-runtime");
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  run("tar", ["-xzf", archive, "-C", root]);
  const packageManifest = JSON.parse(await readFile(join(root, "package-manifest.json"), "utf8"));
  for (const file of packageManifest.files) await verify(join(root, file.path), file.sha256);
  const manifest = JSON.parse(await readFile(join(root, "runtime/runtime-manifest.json"), "utf8"));
  const { RUNTIME_COMPATIBILITY } = await import(pathToFileURL(join(root, "client/runtime-compatibility.js")).href);
  for (const [key, value] of Object.entries(RUNTIME_COMPATIBILITY)) {
    if (manifest[key] !== value) throw new Error(`Antfly runtime compatibility mismatch: ${key}`);
  }
  if (manifest.runtimeId !== pin.runtimeId || manifest.sourceFingerprint !== pin.sourceFingerprint) {
    throw new Error("Unexpected Antfly runtime identity");
  }
  for (const name of ["client", "runtime"]) {
    await rm(join(dist, `antfly-${name}`), { recursive: true, force: true });
    await cp(join(root, name), join(dist, `antfly-${name}`), { recursive: true });
  }
  await cp(join(root, "licenses"), join(dist, "licenses/antfly-runtime"), { recursive: true });
}
await mkdir(dist, { recursive: true });
await packageRuntime();

async function packageModel(id, pins, source) {
  const files = [];
  for (const [name, digest] of Object.entries(pins)) {
    const destination = join(dist, "models", id, name);
    await copy(join(source, name), destination);
    files.push({ path: name, url: `models/${id}/${name}`, bytes: (await stat(destination)).size, sha256: digest });
  }
  return files;
}
const megabytes = (files) => (files.reduce((n, f) => n + f.bytes, 0) / 2 ** 20).toFixed(1);

const whisper = join(cache, "whisper-base.en");
await acquire(WHISPER, whisper);
const whisperFiles = await packageModel("whisper", WHISPER.pins, whisper);
console.log(`Whisper: ${megabytes(whisperFiles)} MiB from ${whisper}`);

let gliner = await installedGliner();
if (!gliner) {
  gliner = join(cache, "gliner2.5-base-v1");
  await acquire(GLINER, gliner);
}
const files = await packageModel("gliner", GLINER.pins, gliner);
const manifestPath = join(dist, "models/gliner/model_manifest.json");
await writeFile(manifestPath, JSON.stringify({ type: "extractor", tasks: ["extract"], capabilities: ["extraction", "classification", "relations", "records"], inputs: ["text"], license: "Apache-2.0", source: { repository: GLINER.repository, revision: GLINER.revision } }, null, 2) + "\n");
files.push({ path: "model_manifest.json", url: "models/gliner/model_manifest.json", bytes: (await stat(manifestPath)).size, sha256: await hash(manifestPath) });
await writeFile(join(dist, "antfly-models.json"), JSON.stringify([
  { id: "whisper", label: "Whisper base.en · speech recognition (Antfly, WebGPU)", files: whisperFiles },
  { id: "gliner", label: "GLiNER 2.5 Base · names of people and companies (Antfly, WebGPU)", files },
], null, 2) + "\n");
console.log(`GLiNER: ${megabytes(files)} MiB from ${gliner}`);
