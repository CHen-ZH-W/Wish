import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { zipSync } from "fflate";

export const MAX_UPLOAD = 256 * 1024 * 1024;
export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export async function cacheSnapshot(dataDirectory: string) {
  const cache = join(dataDirectory, "evaluation", "snapshots");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(cache, ".capture-"));
  try {
    const file = await packSnapshot(join(temporary, "source.zip"));
    try { await link(file.path, join(cache, file.snapshot_id + ".zip")); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    return file.snapshot_id;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

const buildInputs = [
  "LICENSE", "wish-eval.json", "package.json", "package-lock.json", "tsconfig.json", "config/cordis.yml",
  "native/wish-linux-sandbox.c", "scripts/apply-cordis-hmr-patch.mjs",
  "scripts/patches/cordis-hmr-1.0.17.json", "scripts/patches/cordis-hmr-1.0.17.patch",
  "scripts/build-linux-sandbox.mjs", "scripts/copy-webui-assets.mjs", "scripts/build-webui-client.mjs",
  "scripts/run-webui.mjs", "src/memory/curation/CODEX-LICENSE", "src/evaluation/README.md",
];

// Keep shared Markdown readers and the Memory read prompt. The trial never
// builds the writer, evidence collectors, scheduler, or generation workers.
const hostMemoryOnly = new Set([
  "providers/curation", "consumers/curation-trigger", "consumers/runtime-evidence", "consumers/workflow-evidence",
  "consumers/memory-write-tool-entry", "adapters/session-evidence", "adapters/workflow-evidence",
  "curation/agent", "curation/background", "curation/consolidator", "curation/extractor", "curation/scheduler",
  "curation/service", "curation/store", "curation/workspace-consolidator", "curation/validation", "curation/types",
].map(path => "src/memory/" + path + ".ts"));

/** Package build inputs from the current checkout, never host state or installed dependencies. */
export async function packSnapshot(output: string, root = resolve(import.meta.dirname, "../..")) {
  const paths = [...buildInputs];
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const name = directory + "/" + entry.name;
      if (hostMemoryOnly.has(name)) continue;
      if (entry.isDirectory()) await visit(name);
      else if (/\.(?:ts|tsx|css|html|svg)$/u.test(name)) paths.push(name);
    }
  }
  await visit("src");
  if (paths.length > 30_000) throw new Error("Snapshot exceeds file count limit");
  const files: Record<string, Uint8Array> = Object.create(null);
  let expanded = 0;
  for (const path of paths.sort()) {
    const filename = join(root, path);
    const info = await lstat(filename);
    if (!info.isFile()) throw new Error(`Expected a regular build input: ${path}`);
    expanded += info.size;
    if (expanded > 768 * 1024 * 1024) throw new Error("Snapshot exceeds expanded size limit");
    files[path] = await readFile(filename);
  }
  const archive = zipSync(files, { mtime: new Date(2000, 0, 1), level: 6 });
  if (archive.length > MAX_UPLOAD) throw new Error("Snapshot exceeds upload limit");
  const snapshot_id = sha256(archive);
  const target = resolve(output);
  const temporary = join(dirname(target), `.wish-snapshot-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, archive, { mode: 0o600, flag: "wx" });
    try { await link(temporary, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await lstat(target);
      if (!existing.isFile() || existing.size !== archive.length || sha256(await readFile(target)) !== snapshot_id) {
        throw new Error("Snapshot output already exists with different content; choose a new ZIP filename");
      }
    }
  } finally { await rm(temporary, { force: true }); }
  return { path: target, snapshot_id, size_bytes: archive.length };
}
