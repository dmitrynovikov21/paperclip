import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPluginJobScheduler } from "../services/plugin-job-scheduler.js";

const roots: string[] = [];
const execFileAsync = promisify(execFile);
const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  vi.useRealTimers();
});

describe("hot plugin upgrade", () => {
  it("loads the new manifest after an installed package symlink changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-upgrade-"));
    roots.push(root);
    const alias = path.join(root, "installed");
    const manifest = {
      id: "paperclip.upgrade_fixture",
      apiVersion: 1,
      displayName: "Upgrade fixture",
      description: "Checks hot upgrades through a package symlink.",
      author: "Paperclip",
      categories: ["automation"],
      capabilities: ["companies.read"],
      entrypoints: { worker: "./dist/worker.js" },
    };

    for (const version of ["0.2.2", "0.2.3"]) {
      const build = path.join(root, version);
      await mkdir(path.join(build, "dist"), { recursive: true });
      await writeFile(path.join(build, "package.json"), JSON.stringify({
        name: "@paperclipai/upgrade-fixture",
        version,
        type: "module",
        paperclipPlugin: { manifest: "./dist/manifest.js" },
      }));
      await writeFile(path.join(build, "dist", "manifest.js"),
        `export default ${JSON.stringify({ ...manifest, version })};\n`);
    }

    await symlink(path.join(root, "0.2.2"), alias, "dir");
    // Vitest's importer resolves symlinks differently from the live Node ESM
    // loader. Exercise the actual loader in a fresh Node process instead.
    const program = `
      void (async () => {
        const { pluginLoader } = await import("./src/services/plugin-loader.ts");
        const { symlink, rename } = await import("node:fs/promises");
        const path = await import("node:path");
        const alias = process.argv[1];
        const root = path.dirname(alias);
        const loader = pluginLoader({}, { enableLocalFilesystem: false, enableNpmDiscovery: false });
        const versions = [];
        versions.push((await loader.loadManifest(alias))?.version);
        for (const version of ["0.2.3", "0.2.2"]) {
          await symlink(path.join(root, version), alias + ".next", "dir");
          await rename(alias + ".next", alias);
          versions.push((await loader.loadManifest(alias))?.version);
        }
        console.log(JSON.stringify(versions));
      })().catch((err) => { console.error(err); process.exitCode = 1; });
    `;
    const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", "-e", program, alias], {
      cwd: serverRoot,
      timeout: 30_000,
    });
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual(["0.2.2", "0.2.3", "0.2.2"]);
  });

  it("cancels an abandoned run older than the duration column can store", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T16:00:00Z"));
    const runs = [
      { id: "stale", status: "running", startedAt: new Date("2026-10-25T10:20:37Z") },
      { id: "recent", status: "running", startedAt: new Date("2026-11-30T15:59:00Z") },
    ];
    const completeRun = vi.fn(async (id: string, input: { status: string; durationMs: number | null }) => {
      // plugin_job_runs.duration_ms is a PostgreSQL 32-bit integer.
      if (input.durationMs !== null && input.durationMs > 2_147_483_647) {
        throw new RangeError("duration_ms out of range");
      }
      const run = runs.find((row) => row.id === id);
      if (run) run.status = input.status;
    });
    const db = {
      select: () => ({ from: () => ({ where: async () => runs.filter((run) => run.status === "running") }) }),
    };
    const scheduler = createPluginJobScheduler({
      db: db as never,
      jobStore: { completeRun, listJobs: async () => [] } as never,
      workerManager: {} as never,
    });

    await scheduler.unregisterPlugin("plugin-id");

    expect(runs.map((run) => run.status)).toEqual(["cancelled", "cancelled"]);
    expect(completeRun).toHaveBeenCalledWith("stale", {
      status: "cancelled",
      error: "Plugin unregistered",
      durationMs: null,
    });
    expect(completeRun).toHaveBeenCalledWith("recent", {
      status: "cancelled",
      error: "Plugin unregistered",
      durationMs: 60_000,
    });
  });
});
