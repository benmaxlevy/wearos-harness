import type { GeminiFunctionDeclaration } from "../types/gemini";

const text = { type: "STRING" };
const tags = { type: "ARRAY", items: text };
export const MEMORY_TOOLS: GeminiFunctionDeclaration[] = [
  { name: "memory_add", description: "Save a persistent personal memory.", parameters: { type: "OBJECT", properties: { title: text, content: text, tags }, required: ["title", "content", "tags"] } },
  { name: "memory_search", description: "Search the user's persistent memories.", parameters: { type: "OBJECT", properties: { query: text, tags, from: text, to: text, limit: { type: "INTEGER" } }, required: ["query"] } },
  { name: "memory_edit", description: "Correct a memory identified by search, using its current version.", parameters: { type: "OBJECT", properties: { memory_id: text, version: { type: "INTEGER" }, title: text, content: text, tags }, required: ["memory_id", "version"] } },
  { name: "memory_delete", description: "Permanently delete an identified memory using its current version.", parameters: { type: "OBJECT", properties: { memory_id: text, version: { type: "INTEGER" } }, required: ["memory_id", "version"] } },
];
