import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadAffinityConfig } from "../src/config.ts";

test("trusted project config overrides selected global defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "affinity-config-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const projectConfigDir = join(cwd, ".pi");

  try {
    await mkdir(agentDir, { recursive: true });
    await mkdir(projectConfigDir, { recursive: true });
    await writeFile(
      join(agentDir, "affinity-rotator.json"),
      JSON.stringify({
        auto: true,
        threshold: 4,
        errorStatuses: [418, "520-529"],
      }),
    );
    await writeFile(
      join(projectConfigDir, "affinity-rotator.json"),
      JSON.stringify({ auto: false, threshold: 2 }),
    );

    const result = loadAffinityConfig({
      agentDir,
      cwd,
      configDirName: ".pi",
      projectTrusted: true,
    });

    assert.deepEqual(result, {
      config: {
        auto: false,
        threshold: 2,
        errorStatuses: [418, "520-529"],
      },
      warnings: [],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("untrusted project config is ignored", async () => {
  const root = await mkdtemp(join(tmpdir(), "affinity-config-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const projectConfigDir = join(cwd, ".pi");

  try {
    await mkdir(agentDir, { recursive: true });
    await mkdir(projectConfigDir, { recursive: true });
    await writeFile(
      join(agentDir, "affinity-rotator.json"),
      JSON.stringify({ threshold: 4 }),
    );
    await writeFile(
      join(projectConfigDir, "affinity-rotator.json"),
      JSON.stringify({ auto: true, threshold: 1 }),
    );

    const result = loadAffinityConfig({
      agentDir,
      cwd,
      configDirName: ".pi",
      projectTrusted: false,
    });

    assert.equal(result.config.auto, false);
    assert.equal(result.config.threshold, 4);
    assert.deepEqual(result.warnings, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid values warn and keep safe defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "affinity-config-"));
  const agentDir = join(root, "agent");

  try {
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "affinity-rotator.json"),
      JSON.stringify({
        auto: "yes",
        threshold: 0,
        errorStatuses: [99, "invalid"],
      }),
    );

    const result = loadAffinityConfig({
      agentDir,
      cwd: join(root, "project"),
      configDirName: ".pi",
      projectTrusted: false,
    });

    assert.deepEqual(result.config, {
      auto: false,
      threshold: 3,
      errorStatuses: [401, 403, 408, 425, 429, "500-599"],
    });
    assert.equal(result.warnings.length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
