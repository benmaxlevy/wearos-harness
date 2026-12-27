import type { GeminiParametersFunctionDeclaration } from "../types/gemini";

const text = { type: "STRING" };
const tags = { type: "ARRAY", items: text };
export const MEMORY_TOOLS: GeminiParametersFunctionDeclaration[] = [
  { name: "note_add", description: "Save a persistent personal note.", parameters: { type: "OBJECT", properties: { title: text, content: text, tags }, required: ["title", "content", "tags"] } },
  { name: "note_search", description: "Search the user's persistent notes.", parameters: { type: "OBJECT", properties: { query: text, tags, from: text, to: text, limit: { type: "INTEGER" } }, required: ["query"] } },
  { name: "note_edit", description: "Correct a note identified by search, using its current version.", parameters: { type: "OBJECT", properties: { memory_id: text, version: { type: "INTEGER" }, title: text, content: text, tags }, required: ["memory_id", "version"] } },
  { name: "note_delete", description: "Permanently delete an identified note using its current version.", parameters: { type: "OBJECT", properties: { memory_id: text, version: { type: "INTEGER" } }, required: ["memory_id", "version"] } },
];

export function isNoteTool(name: string): boolean {
  return /^(?:note|memory)_(?:add|search|edit|delete)$/.test(name);
}
