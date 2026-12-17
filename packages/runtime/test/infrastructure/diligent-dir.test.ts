// @summary Tests for .diligent directory initialization and structure
import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LogRecord, resetDefaultLogSinkForTests, setDefaultLogSink } from "@diligent/logging";
import {
  DEFAULT_STORAGE_NAMESPACE,
  ensureDiligentDir,
  resolvePaths,
  resolveProjectDirName,
  resolveStorageNamespace,
} from "@diligent/runtime/infrastructure";
import { readMemory } from "@diligent/runtime/memory";

const TEST_ROOT = join(tmpdir(), `diligent-test-${Date.now()}`);

afterEach(async () => {
  try {
    await rm(TEST_ROOT, { recursive: true, force: true });
  } catch {}
});

describe("resolvePaths", () => {
  it("returns correct subdirectory paths", () => {
    const base = join("/project", ".diligent");
    const paths = resolvePaths("/project");
    expect(paths.root).toBe(base);
    expect(paths.sessions).toBe(join(base, "sessions"));
    expect(paths.memory).toBe(join(base, "memory"));
    expect(paths.skills).toBe(join(base, "skills"));
    expect(paths.images).toBe(join(base, "images"));
  });

  it("supports a branded namespace from env", () => {
    const env = { DILIGENT_STORAGE_NAMESPACE: "sample-host" } as NodeJS.ProcessEnv;
    const base = join("/project", ".sample-host");
    const paths = resolvePaths("/project", env);
    expect(resolveStorageNamespace(env)).toBe("sample-host");
    expect(resolveProjectDirName(env)).toBe(".sample-host");
    expect(paths.root).toBe(base);
  });

  it("preserves the generic runtime namespace compatibility contract without env", () => {
    expect(resolveStorageNamespace({} as NodeJS.ProcessEnv)).toBe(DEFAULT_STORAGE_NAMESPACE);
    expect(resolveProjectDirName({} as NodeJS.ProcessEnv)).toBe(".diligent");
  });
});

describe("ensureDiligentDir", () => {
  it("creates all subdirectories", async () => {
    const paths = await ensureDiligentDir(TEST_ROOT);

    expect(await Bun.file(join(paths.sessions, ".")).exists()).toBe(false); // dir exists check
    const sessionsGlob = new Bun.Glob("*");
    // Verify dirs exist by checking we can scan them
    const sessionEntries = [];
    for await (const f of sessionsGlob.scan(paths.sessions)) sessionEntries.push(f);
    expect(sessionEntries).toEqual([]); // empty dir, but scannable

    const memoryEntries = [];
    for await (const f of sessionsGlob.scan(paths.memory)) memoryEntries.push(f);
    expect(memoryEntries).toEqual([]);

    const imageEntries = [];
    for await (const f of sessionsGlob.scan(paths.images)) imageEntries.push(f);
    expect(imageEntries).toEqual([]);
  });

  it("creates .gitignore with correct content", async () => {
    const paths = await ensureDiligentDir(TEST_ROOT);

    const gitignorePath = join(paths.root, ".gitignore");
    const content = await Bun.file(gitignorePath).text();
    expect(content).toContain("sessions/");
    expect(content).toContain("memory/");
    expect(content).toContain("images/");
    expect(content).not.toContain("skills/");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps an unreadable .gitignore intact and migrates it once readable",
    async () => {
      const { root } = resolvePaths(TEST_ROOT);
      await mkdir(root, { recursive: true });
      const path = join(root, ".gitignore");
      await Bun.write(path, "custom/\nknowledge/\n");
      await chmod(path, 0o200);

      const paths = await ensureDiligentDir(TEST_ROOT);
      expect((await stat(paths.sessions)).isDirectory()).toBe(true);
      await chmod(path, 0o600);
      expect(await Bun.file(path).text()).toBe("custom/\nknowledge/\n");

      await ensureDiligentDir(TEST_ROOT);
      expect(await Bun.file(path).text()).toBe("custom/\nmemory/\n");
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "uses existing sessions when optional directories cannot be created",
    async () => {
      const paths = resolvePaths(TEST_ROOT);
      await mkdir(paths.sessions, { recursive: true });
      await Bun.write(join(paths.root, ".gitignore"), "sessions/\n");
      await chmod(paths.root, 0o555);
      try {
        const ready = await ensureDiligentDir(TEST_ROOT);
        await Bun.write(join(ready.sessions, "session.jsonl"), "session\n");
        expect(await Bun.file(join(paths.sessions, "session.jsonl")).text()).toBe("session\n");
      } finally {
        await chmod(paths.root, 0o755);
      }

      await ensureDiligentDir(TEST_ROOT);
      for (const dir of [paths.skills, paths.images, paths.memory]) expect((await stat(dir)).isDirectory()).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "warns once while access stays blocked and again after it recovers",
    async () => {
      const records: LogRecord[] = [];
      setDefaultLogSink((record) => {
        if (record.event === "gitignore_read_failed") records.push(record);
      });
      const ignore = join(resolvePaths(TEST_ROOT).root, ".gitignore");
      try {
        await ensureDiligentDir(TEST_ROOT);
        await chmod(ignore, 0o000);
        await ensureDiligentDir(TEST_ROOT);
        await ensureDiligentDir(TEST_ROOT);
        expect(records).toHaveLength(1);

        await chmod(ignore, 0o644);
        await ensureDiligentDir(TEST_ROOT);
        await chmod(ignore, 0o000);
        await ensureDiligentDir(TEST_ROOT);
        expect(records).toHaveLength(2);
      } finally {
        await chmod(ignore, 0o644);
        resetDefaultLogSinkForTests();
      }
    },
  );

  it("still rejects a file in place of required session storage", async () => {
    const { root, sessions } = resolvePaths(TEST_ROOT);
    await mkdir(root, { recursive: true });
    await Bun.write(sessions, "not a directory");
    await expect(ensureDiligentDir(TEST_ROOT)).rejects.toThrow("Expected directory");
  });

  it("creates branded namespace directories when env is set", async () => {
    const env = { DILIGENT_STORAGE_NAMESPACE: "sample-host" } as NodeJS.ProcessEnv;
    const paths = await ensureDiligentDir(TEST_ROOT, env);
    expect(paths.root).toBe(join(TEST_ROOT, ".sample-host"));
    expect(await Bun.file(join(paths.root, ".gitignore")).exists()).toBe(true);
  });

  it("is idempotent — second call does not overwrite .gitignore", async () => {
    await ensureDiligentDir(TEST_ROOT);

    // Modify .gitignore
    const paths = resolvePaths(TEST_ROOT);
    const gitignorePath = join(paths.root, ".gitignore");
    await Bun.write(gitignorePath, "custom content\n");

    await ensureDiligentDir(TEST_ROOT);

    const content = await Bun.file(gitignorePath).text();
    expect(content).toBe("custom content\n");
  });
});

describe("ensureDiligentDir legacy knowledge migration", () => {
  const legacyLines = [
    {
      id: "preference.language",
      timestamp: "2026-07-01T00:00:00.000Z",
      type: "preference",
      content: "Answer in Korean.",
      confidence: 0.8,
    },
    {
      id: "0b6f2f3e-8c1a-4f53-9d3e-2a7b9c4d5e6f",
      timestamp: "2026-07-02T00:00:00.000Z",
      type: "backlog",
      content: "Connect the HP bar to damage events.",
      confidence: 0.8,
      sessionId: "s1",
    },
    { id: "old-runtime", timestamp: "2026-07-03T00:00:00.000Z", type: "pattern", content: "Use npm.", confidence: 0.8 },
    {
      id: "new-runtime",
      timestamp: "2026-07-04T00:00:00.000Z",
      type: "correction",
      content: "Use Bun.",
      confidence: 0.9,
      supersedes: "old-runtime",
    },
  ];
  const legacyStore = `${legacyLines.map((line) => JSON.stringify(line)).join("\n")}\n{"id":"truncated\n`;

  it("converts the legacy knowledge store into memory files and keeps the original beside them", async () => {
    const { root } = resolvePaths(TEST_ROOT);
    await mkdir(join(root, "knowledge"), { recursive: true });
    await Bun.write(join(root, "knowledge", "knowledge.jsonl"), legacyStore);

    const paths = await ensureDiligentDir(TEST_ROOT);

    expect(
      (await readMemory(paths.memory)).map(({ id, type, content, sessionId }) => ({ id, type, content, sessionId })),
    ).toEqual([
      { id: "new-runtime", type: "feedback", content: "Use Bun.", sessionId: undefined },
      {
        id: "connect-the-hp-bar-to-damage-events",
        type: "project",
        content: "Connect the HP bar to damage events.",
        sessionId: "s1",
      },
      { id: "preference.language", type: "feedback", content: "Answer in Korean.", sessionId: undefined },
    ]);
    expect(await Bun.file(join(paths.memory, "MEMORY.md")).text()).toBe(
      [
        "# Memory Index",
        "",
        "- [preference.language](preference.language.md) — Answer in Korean.",
        "- [connect-the-hp-bar-to-damage-events](connect-the-hp-bar-to-damage-events.md) — Connect the HP bar to damage events.",
        "- [new-runtime](new-runtime.md) — Use Bun.",
        "",
      ].join("\n"),
    );
    expect(await Bun.file(join(paths.memory, ".memory.jsonl.migrated")).text()).toBe(legacyStore);
    expect(await stat(join(root, "knowledge")).catch(() => null)).toBeNull();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "preserves the legacy store while moving or reading it is denied",
    async () => {
      const { root, memory } = resolvePaths(TEST_ROOT);
      const dir = join(root, "knowledge");
      const source = join(dir, "knowledge.jsonl");
      await mkdir(dir, { recursive: true });
      await Bun.write(source, legacyStore);
      const ignore = join(root, ".gitignore");
      await Bun.write(ignore, "knowledge/\ncustom/\n");
      await chmod(dir, 0o555);
      try {
        await ensureDiligentDir(TEST_ROOT);
        expect(await Bun.file(source).text()).toBe(legacyStore);
        expect(await Bun.file(ignore).text()).toContain("knowledge/\n");
      } finally {
        await chmod(dir, 0o755);
      }

      await chmod(source, 0o200);
      await ensureDiligentDir(TEST_ROOT);
      expect(await Bun.file(join(memory, ".memory.jsonl.migrated")).exists()).toBe(false);
      await chmod(join(memory, "memory.jsonl"), 0o600);
      await ensureDiligentDir(TEST_ROOT);
      expect(await Bun.file(join(memory, ".memory.jsonl.migrated")).text()).toBe(legacyStore);
      expect(await Bun.file(join(memory, "MEMORY.md")).text()).toContain("(preference.language.md)");
      expect(await Bun.file(ignore).text()).toBe("memory/\ncustom/\n");
    },
  );

  it("defers conversion without writing entries until the existing index can be read", async () => {
    const { memory } = resolvePaths(TEST_ROOT);
    const index = join(memory, "MEMORY.md");
    const source = join(memory, "memory.jsonl");
    await mkdir(index, { recursive: true });
    await Bun.write(source, legacyStore);

    await ensureDiligentDir(TEST_ROOT);
    expect(await Bun.file(source).text()).toBe(legacyStore);
    expect(await Bun.file(join(memory, "preference.language.md")).exists()).toBe(false);

    await rm(index, { recursive: true });
    await Bun.write(index, "# Custom index\n");
    await ensureDiligentDir(TEST_ROOT);
    const converted = await Bun.file(index).text();
    expect(converted).toContain("# Custom index");
    expect(converted).toContain("(preference.language.md)");
  });

  it("undoes only new notes when the legacy archive cannot be installed", async () => {
    const { memory } = resolvePaths(TEST_ROOT);
    const archive = join(memory, ".memory.jsonl.migrated");
    const index = join(memory, "MEMORY.md");
    const source = join(memory, "memory.jsonl");
    await mkdir(archive, { recursive: true });
    await Bun.write(source, legacyStore);
    await Bun.write(index, "# Original\n");
    await Bun.write(join(memory, "preference.language.md"), "User content");

    await expect(ensureDiligentDir(TEST_ROOT)).rejects.toThrow();
    expect(await Bun.file(index).text()).toBe("# Original\n");
    expect(await Bun.file(source).text()).toBe(legacyStore);
    expect(await Bun.file(join(memory, "preference.language.md")).text()).toBe("User content");
    expect(await Bun.file(join(memory, "connect-the-hp-bar-to-damage-events.md")).exists()).toBe(false);

    await rm(archive, { recursive: true });
    await ensureDiligentDir(TEST_ROOT);
    expect(await Bun.file(archive).text()).toBe(legacyStore);
    expect(await Bun.file(index).text()).toContain("(connect-the-hp-bar-to-damage-events.md)");
  });

  it("repairs missing links after a conversion was interrupted before the index was saved", async () => {
    const { memory } = resolvePaths(TEST_ROOT);
    await mkdir(memory, { recursive: true });
    const source = join(memory, "memory.jsonl");
    await Bun.write(source, legacyStore);
    await ensureDiligentDir(TEST_ROOT);
    await Bun.write(source, legacyStore);
    await Bun.write(join(memory, "MEMORY.md"), "# Custom index\n");

    await ensureDiligentDir(TEST_ROOT);

    const index = await Bun.file(join(memory, "MEMORY.md")).text();
    expect(index).toContain("(preference.language.md)");
    expect(index).toContain("(connect-the-hp-bar-to-damage-events.md)");
    expect(index).toContain("(new-runtime.md)");
    expect((await readMemory(memory)).map((entry) => entry.id).sort()).toEqual([
      "connect-the-hp-bar-to-damage-events",
      "new-runtime",
      "preference.language",
    ]);
  });

  it("relinks undated notes from an interrupted conversion instead of duplicating them", async () => {
    const { memory } = resolvePaths(TEST_ROOT);
    await mkdir(memory, { recursive: true });
    const source = join(memory, "memory.jsonl");
    const undated = [
      { id: "undated-kept", type: "pattern", content: "Kept id note" },
      { id: "11111111-2222-3333-4444-555555555555", type: "pattern", content: "Generated id note" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    await Bun.write(source, undated);
    await ensureDiligentDir(TEST_ROOT);
    await Bun.sleep(5);
    await Bun.write(source, undated);
    await Bun.write(join(memory, "MEMORY.md"), "# Custom index\n");

    await ensureDiligentDir(TEST_ROOT);

    const index = await Bun.file(join(memory, "MEMORY.md")).text();
    expect(index).toContain("(undated-kept.md)");
    expect(index).toContain("(generated-id-note.md)");
    expect((await readMemory(memory)).map((entry) => entry.id).sort()).toEqual(["generated-id-note", "undated-kept"]);
  });

  it("converts a JSONL memory store written before the Markdown format", async () => {
    const { memory } = resolvePaths(TEST_ROOT);
    await mkdir(memory, { recursive: true });
    await Bun.write(join(memory, "memory.jsonl"), legacyStore);

    await ensureDiligentDir(TEST_ROOT);

    expect((await readMemory(memory)).map(({ id }) => id)).toEqual([
      "new-runtime",
      "connect-the-hp-bar-to-damage-events",
      "preference.language",
    ]);
    expect(await Bun.file(join(memory, ".memory.jsonl.migrated")).text()).toBe(legacyStore);
    expect(await Bun.file(join(memory, "memory.jsonl")).exists()).toBe(false);
  });

  it("keeps an earlier converted store and leaves a later knowledge store for the user", async () => {
    const { root, memory } = resolvePaths(TEST_ROOT);
    await mkdir(join(root, "knowledge"), { recursive: true });
    await mkdir(memory, { recursive: true });
    await Bun.write(join(root, "knowledge", "knowledge.jsonl"), legacyStore);
    await Bun.write(join(memory, ".memory.jsonl.migrated"), "earlier\n");

    await ensureDiligentDir(TEST_ROOT);

    expect(await Bun.file(join(memory, ".memory.jsonl.migrated")).text()).toBe("earlier\n");
    expect(await Bun.file(join(root, "knowledge", "knowledge.jsonl")).text()).toBe(legacyStore);
  });

  it("never overwrites memory that already exists", async () => {
    const { root, memory } = resolvePaths(TEST_ROOT);
    await mkdir(join(root, "knowledge"), { recursive: true });
    await mkdir(memory, { recursive: true });
    await Bun.write(join(root, "knowledge", "knowledge.jsonl"), legacyStore);
    const current = "---\nname: language\ndescription: current\nmetadata:\n  type: user\n---\n\nCurrent text.\n";
    await Bun.write(join(memory, "preference.language.md"), current);
    await Bun.write(join(memory, "MEMORY.md"), "# Memory Index\n\n- [language](preference.language.md) — current\n");

    await ensureDiligentDir(TEST_ROOT);

    expect(await Bun.file(join(memory, "preference.language.md")).text()).toBe(current);
    const index = await Bun.file(join(memory, "MEMORY.md")).text();
    expect(index).toContain("- [language](preference.language.md) — current\n");
    expect(index.match(/preference\.language\.md/g)).toHaveLength(1);
    expect(index).toContain("(new-runtime.md)");
  });

  it("rewrites the legacy knowledge ignore rule and preserves custom lines", async () => {
    const { root } = resolvePaths(TEST_ROOT);
    await mkdir(root, { recursive: true });
    await Bun.write(join(root, ".gitignore"), "sessions/\nknowledge/\ncustom/\n");

    await ensureDiligentDir(TEST_ROOT);

    expect(await Bun.file(join(root, ".gitignore")).text()).toBe("sessions/\nmemory/\ncustom/\n");
  });
});
