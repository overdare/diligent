// @summary Keep tool-specific system instructions aligned with the available tool catalog
import type { SystemSection } from "@diligent/core/provider-contract";

export function withToolInstructions(sections: SystemSection[], tools: readonly { name: string }[]): SystemSection[] {
  const names = new Set(tools.map((tool) => tool.name));
  const result = sections.filter(
    (section) =>
      section.label !== "memory_instruction" &&
      (names.has("skill") || !["skills", "skill_usage_guardrail"].includes(section.label)),
  );
  const instructions: string[] = [];
  if (names.has("search_memory")) {
    instructions.push(
      "Use search_memory before assuming a topic is absent from a partial index. Find the current note and read it in full before revising. On request, review index issues and compare related notes for conflicting claims; report evidence before proposing repairs.",
    );
  }
  if (names.has("update_memory")) {
    instructions.push(
      "Use update_memory for durable preferences, corrections, undocumented decisions and brief handoffs per workstream. Revise the same ID for the same scope; a later explicit correction replaces an inference. Keep exceptions, skip unchanged notes and retire resolved handoffs.",
      "Respect requests to remember or forget. Never persist secrets, raw conversations, one-off instructions or transient plans. Link to existing sources instead of copying them.",
    );
  }
  if (instructions.length > 0) {
    result.push({ label: "memory_instruction", content: instructions.join("\n") });
  }
  return result;
}
