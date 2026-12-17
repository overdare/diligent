// @summary Tests for injecting the MEMORY.md index within configured limits
import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LogRecord, resetDefaultLogSinkForTests, setDefaultLogSink } from "@diligent/logging";
import { buildMemorySection, loadMemorySection, readMemoryIndex } from "@diligent/runtime/memory";

const INDEX =
  "# Memory Index\n\n- [Combat](combat.md) — server-authoritative hitscan\n- [Publish](publish.md) — last publish state\n";

describe("memory injector", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("injects the memory directory and the index lines", () => {
    const section = buildMemorySection(INDEX, "/project/.diligent/memory");

    expect(section).toContain("Memory directory: /project/.diligent/memory");
    expect(section).toContain("- [Combat](combat.md) — server-authoritative hitscan\n- [Publish](publish.md)");
    expect(section).not.toContain("more lines are not shown");
  });

  it("returns no section for a missing or blank index", () => {
    expect(buildMemorySection("", "/m")).toBe("");
    expect(buildMemorySection("\n  \n", "/m")).toBe("");
    expect(buildMemorySection("# Memory Index\n\n", "/m")).toBe("");
    expect(buildMemorySection("# Memory Index\n\nKeep signed builds.", "/m")).toContain("Keep signed builds.");
  });

  it("stops at the line cap and says how much of the index is not shown", () => {
    const section = buildMemorySection(INDEX, "/m", 8192, 3);

    expect(section).toContain("- [Combat](combat.md)");
    expect(section).not.toContain("- [Publish](publish.md)");
    expect(section).toContain("1 more line is not shown");
  });

  it("keeps the section within the token budget", () => {
    const index = `# Memory Index\n\n${Array.from({ length: 100 }, (_, i) => `- [Item ${i}](item-${i}.md) — ${"x".repeat(60)}`).join("\n")}\n`;

    const section = buildMemorySection(index, "/m", 512);

    expect(section.length).toBeLessThanOrEqual(512 * 4);
    expect(section).toContain("more lines are not shown.)");
    expect(section).toContain("- [Item 0](item-0.md)");
    expect(section).not.toContain("- [Item 99](item-99.md)");
  });

  it("selects exact IDs, then prefix matches, then remaining lines in index order without repeating IDs", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-inject-"));
    const index = [
      "Keep signed builds.",
      "- [Ordinary](ordinary.md)",
      "- [Old](pref.old.md)",
      "- [Focus](focus.md)",
      "- [Latest](./pref.latest.md)",
      "- [Duplicate](pref.old.md)",
      "- [Other](other.md)",
    ].join("\n");
    await writeFile(join(tmpDir, "MEMORY.md"), index);
    const startup = { priorityIds: ["missing", "pref.latest", "focus"], priorityPrefixes: ["pref.", "pref.old"] };
    const section = await loadMemorySection(tmpDir, { startup, maxItems: 4 });
    expect(section).toContain(
      "- [Focus](focus.md)\n- [Latest](./pref.latest.md)\n- [Old](pref.old.md)\nKeep signed builds.",
    );
    expect(section).not.toContain("Ordinary");
    expect(section).toContain("2 more lines");
    const all = await loadMemorySection(tmpDir, { startup });
    expect(all).not.toContain("Duplicate");
    expect(all).toContain("- [Ordinary](ordinary.md)\n- [Other](other.md)");
    expect(await Bun.file(join(tmpDir, "MEMORY.md")).text()).toBe(index);
    expect(await loadMemorySection(tmpDir, { startup: { priorityIds: [], priorityPrefixes: [] } })).toContain(index);
  });

  it("does not let an oversized priority line hide smaller entries or exceed the budget", () => {
    const index = `- [Large](large.md) — ${"x".repeat(900)}\n- [Small](small.md) — relevant`;
    const section = buildMemorySection(index, "/m", 128, 2, { priorityIds: ["large"] });
    expect(section.length).toBeLessThanOrEqual(128 * 4);
    expect(section).toContain("- [Small](small.md) — relevant");
    expect(section).not.toContain("Large");
    expect(section).toContain("1 more line is not shown");
    expect(buildMemorySection(index, "/m", 1, 1, { priorityIds: ["small"] })).toBe("");
  });

  it("warns and skips a non-file index without treating missing or disabled memory as an error", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-inject-"));
    const logs: LogRecord[] = [];
    setDefaultLogSink((record) => logs.push(record));
    try {
      expect(await loadMemorySection(tmpDir, undefined)).toBe("");
      await mkdir(join(tmpDir, "MEMORY.md"));
      expect(await loadMemorySection(tmpDir, { enabled: false })).toBe("");
      expect(logs).toHaveLength(0);
      expect(await loadMemorySection(tmpDir, undefined)).toBe("");
      expect(await loadMemorySection(tmpDir, undefined)).toBe("");
      expect(logs.filter((log) => log.level === "warn" && log.event === "memory_index_read_failed")).toHaveLength(1);
    } finally {
      resetDefaultLogSinkForTests();
    }
  });

  it.skipIf(process.platform === "win32")("does not inject a symlink target into the prompt", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-inject-"));
    await writeFile(join(tmpDir, "private.txt"), "Private text");
    await symlink("private.txt", join(tmpDir, "MEMORY.md"));
    expect(await loadMemorySection(tmpDir, undefined)).toBe("");
  });

  it("skips an unreadable index only for injection and reloads it after recovery", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-inject-"));
    const path = join(tmpDir, "MEMORY.md");
    await mkdir(path);

    await expect(readMemoryIndex(tmpDir)).rejects.toThrow();
    expect(await loadMemorySection(tmpDir, undefined)).toBe("");

    await rm(path, { recursive: true });
    await writeFile(path, INDEX);
    expect(await loadMemorySection(tmpDir, undefined)).toContain("[Combat](combat.md)");
  });

  it("loads MEMORY.md from the memory directory unless memory is disabled", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-inject-"));
    await writeFile(join(tmpDir, "MEMORY.md"), INDEX);

    expect(await loadMemorySection(tmpDir, undefined)).toContain("- [Publish](publish.md) — last publish state");
    expect(await loadMemorySection(tmpDir, { enabled: false })).toBe("");
  });
});
