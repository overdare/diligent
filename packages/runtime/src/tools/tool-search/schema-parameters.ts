import type { ObjectJsonSchema } from "@diligent/core/tool-contract";

function isSchema(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveLocalReference(schema: ObjectJsonSchema, reference: unknown): unknown {
  if (typeof reference !== "string" || !reference.startsWith("#")) return;
  let pointer: string;
  try {
    pointer = decodeURIComponent(reference.slice(1));
  } catch {
    return;
  }
  if (!pointer) return schema;
  if (!pointer.startsWith("/")) return;

  let target: unknown = schema;
  for (const segment of pointer.slice(1).split("/")) {
    if ((!isSchema(target) && !Array.isArray(target)) || /~(?:[^01]|$)/.test(segment)) return;
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!Object.hasOwn(target, key)) return;
    target = Reflect.get(target, key);
  }
  return target;
}

export function extractSearchableSchemaText(schema: ObjectJsonSchema) {
  const names = new Set<string>();
  const descriptions: string[] = [];
  const visited = new Set<object>();
  const pending: unknown[] = [schema];

  while (pending.length) {
    const node = pending.pop();
    if (!isSchema(node) || visited.has(node)) continue;
    visited.add(node);
    if (typeof node.description === "string") descriptions.push(node.description);
    pending.push(resolveLocalReference(schema, node.$ref));

    for (const key of ["allOf", "anyOf", "oneOf"]) {
      if (Array.isArray(node[key])) {
        for (const child of node[key]) pending.push(child);
      }
    }
    pending.push(node.if, node.then, node.else);

    const types = node.type;
    if (types === undefined || types === "object" || (Array.isArray(types) && types.includes("object"))) {
      if (isSchema(node.properties)) {
        for (const [name, child] of Object.entries(node.properties)) {
          names.add(name);
          pending.push(child);
        }
      }
      for (const key of ["patternProperties", "dependentSchemas", "dependencies"]) {
        if (isSchema(node[key])) {
          for (const child of Object.values(node[key])) pending.push(child);
        }
      }
      pending.push(node.additionalProperties, node.unevaluatedProperties);
    }
    if (types === undefined || types === "array" || (Array.isArray(types) && types.includes("array"))) {
      if (Array.isArray(node.items)) {
        for (const child of node.items) pending.push(child);
      } else pending.push(node.items);
      if (Array.isArray(node.prefixItems)) {
        for (const child of node.prefixItems) pending.push(child);
      }
      pending.push(node.additionalItems, node.contains, node.unevaluatedItems);
    }
  }
  return { names: [...names], descriptions };
}
