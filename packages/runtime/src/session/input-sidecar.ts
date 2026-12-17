// @summary Content-addressed full text and per-session preview decisions for stable provider replay.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { InputPreview, InputPreviewStore } from "@diligent/core/agent";
import type { Message } from "@diligent/core/message-contract";
import { z } from "zod";
import type { SessionStateStore } from "./state-store";
import { isSafeSessionId } from "./types";

// Store decisions, not replacement prompt text or paths. Replay derives both from the original entry.
const Manifest = z.object({
  version: z.literal(1),
  parts: z.array(
    z.object({ entryId: z.string(), blockIndex: z.number().int().min(-1), chars: z.number().int().nonnegative() }),
  ),
});

export function previewManifestPath(sessionsDir: string, sessionId: string): string {
  if (!isSafeSessionId(sessionId)) throw new Error("Invalid session ID for input previews");
  return join(sessionsDir, "blobs", `${sessionId}.previews.json`);
}

async function writeAtomic(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export class SessionInputStore implements InputPreviewStore {
  private readonly path: string;
  private readonly manifest: z.infer<typeof Manifest> = { version: 1, parts: [] };

  constructor(
    sessionsDir: string,
    sessionId: string,
    private readonly state: SessionStateStore,
  ) {
    this.path = previewManifestPath(sessionsDir, sessionId);
  }

  async save(text: string): Promise<string> {
    const hash = createHash("sha256").update(text).digest("hex");
    const path = join(dirname(this.path), `${hash}.txt`);
    if (!(await Bun.file(path).exists())) await writeAtomic(path, text);
    return path;
  }

  async record(decisions: InputPreview[]): Promise<void> {
    // The initial user entry can already be flushed, while steering and hooks can still be pending.
    const { entries } = this.state.getVisibleState();
    for (const { message, blockIndex, chars } of decisions) {
      const entry = entries.findLast((item) => item.type === "message" && item.message === message);
      if (entry) this.manifest.parts.push({ entryId: entry.id, blockIndex, chars });
    }
    await writeAtomic(this.path, JSON.stringify(this.manifest));
  }

  async load(active: Message[]): Promise<InputPreview[]> {
    const file = Bun.file(this.path);
    if (!this.state.getCommittedEntries().length || !(await file.exists())) return [];
    const { parts } = Manifest.parse(await file.json());
    this.manifest.parts = parts;
    const activeMessages = new Set(active);
    const byId = new Map<string, Message>();
    for (const entry of this.state.getCommittedEntries()) {
      if (entry.type === "message" && activeMessages.has(entry.message)) byId.set(entry.id, entry.message);
    }
    const decisions: InputPreview[] = [];
    for (const { entryId, blockIndex, chars } of parts) {
      const message = byId.get(entryId);
      if (message?.role === "user") decisions.push({ message, blockIndex, chars });
    }
    return decisions;
  }
}
