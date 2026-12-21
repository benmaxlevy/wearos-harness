import { Hono, type Context } from "hono";
import { sha256Hex, timingSafeEqual } from "../auth";
import { primaryD1 } from "../db";
import { applySecurityHeaders, buildSessionNav, clearCookie, readCsrfToken, readFormFields, renderErrorHtml, resolveSession, SESSION_COOKIE } from "../setup";
import type { AppVariables, Env } from "../types/env";
import type { Memory } from "../types/memories";
import { renderMemoriesList, renderMemoryDelete, renderMemoryForm } from "../ui/memoriesView";
import { createMemory, deleteMemory, getMemory, listMemories, listMemoryTags, updateMemory } from "./repository";
import { searchMemories } from "./search";
import { publishOutbox } from "../outbox";

type App = { Bindings: Env; Variables: AppVariables };
const PAGE_SIZE = 20;
const base = "/setup/notes";
export const memoryRoutes = new Hono<App>();
memoryRoutes.use("*", async (c, next) => {
  await next();
  if (c.req.method === "POST" && c.res.status === 303) {
    // A scheduled retry remains available when no execution context exists.
    try { c.executionCtx.waitUntil(publishOutbox(c.env, { userId: c.get("userId"), jobTypes: ["notes.index"], limit: 4 }).catch(() => 0)); } catch { /* local app.request */ }
  }
});
const notices: Record<string, string> = {
  saved: "Note saved.",
  updated: "Note updated.",
  deleted: "Note permanently deleted.",
};

async function authenticate(c: Context<App>) {
  applySecurityHeaders(c);
  if (!c.env.DB) return { response: renderErrorHtml(c, 503, "Notes are unavailable.") } as const;
  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return { response: c.req.method === "GET" ? c.redirect("/setup", 302) : renderErrorHtml(c, 401, "Sign in to manage notes.") } as const;
  }
  c.set("userId", session.user_id);
  const nav = buildSessionNav(session, "memories");
  if (!nav.signedIn) throw new Error("Missing signed-in navigation");
  return { session, nav, db: c.env.DB } as const;
}

async function sourceUrl(db: D1Database, userId: string, memory: Memory): Promise<string | null> {
  if (!memory.sourceCaptureId) return null;
  const row = await primaryD1(db).prepare(
    "SELECT c.conversation_id FROM conversation_turns t JOIN conversations c ON c.user_id=t.user_id AND c.conversation_id=t.conversation_id WHERE t.user_id=? AND t.client_capture_id=? AND c.deleted_at IS NULL"
  ).bind(userId, memory.sourceCaptureId).first<{ conversation_id: string }>();
  return row ? `/setup/history/${encodeURIComponent(row.conversation_id)}#capture-${encodeURIComponent(memory.sourceCaptureId)}` : null;
}

function parseDraft(fields: Record<string, string>) {
  return { title: fields.title ?? "", content: fields.content ?? "", tags: fields.tags ?? "", version: fields.version, requestId: fields.request_id };
}

function parseInput(draft: ReturnType<typeof parseDraft>) {
  return { title: draft.title, content: draft.content, tags: draft.tags.split(",").map(tag => tag.trim()).filter(Boolean) };
}

async function identity(fields: Record<string, string>) {
  const request = fields.request_id;
  const id = request && /^[a-f0-9-]{36}$/i.test(request) ? request : crypto.randomUUID();
  return { clientCaptureId: id, stepKey: "dashboard", fingerprint: await sha256Hex(JSON.stringify(fields)) };
}

async function csrfOk(c: Context<App>, fields: Record<string, string>, expected: string) {
  const submitted = await readCsrfToken(c, fields);
  return Boolean(submitted && timingSafeEqual(submitted, expected));
}

memoryRoutes.get("/", async c => {
  const auth = await authenticate(c);
  if ("response" in auth) return auth.response;
  const query = (c.req.query("q") ?? "").trim();
  const tag = (c.req.query("tag") ?? "").trim();
  const page = Number(c.req.query("page") ?? "1");
  if (query.length > 500 || tag.length > 80 || !Number.isSafeInteger(page) || page < 1 || page > 5000) {
    return renderErrorHtml(c, 400, "Invalid search or page.", auth.nav);
  }
  try {
    const offset = (page - 1) * PAGE_SIZE;
    const userId = auth.session.user_id;
    const tags = (await listMemoryTags(auth.db, userId)).map(t => t.label);
    let rows: Memory[];
    let degraded = false;
    if (query) {
      const results = await searchMemories(c.env, userId, query, { tags: tag ? [tag] : undefined, limit: Math.min(100, offset + PAGE_SIZE + 1) });
      rows = results.memories.slice(offset);
      degraded = results.degraded;
    } else {
      rows = await listMemories(auth.db, userId, PAGE_SIZE + 1, undefined, { tag: tag || undefined, offset });
    }
    return c.html(renderMemoriesList({
      nav: auth.nav, memories: rows.slice(0, PAGE_SIZE), tags,
      query, tag, page, hasNext: rows.length > PAGE_SIZE,
      degraded, notice: Object.hasOwn(notices, c.req.query("status") ?? "") ? notices[c.req.query("status")!] : undefined,
    }));
  } catch {
    return renderErrorHtml(c, 503, "Notes are unavailable. Please try again.", auth.nav);
  }
});

memoryRoutes.get("/new", async c => {
  const auth = await authenticate(c);
  if ("response" in auth) return auth.response;
  return c.html(renderMemoryForm({ nav: auth.nav }));
});

memoryRoutes.post("/new", async c => {
  const auth = await authenticate(c);
  if ("response" in auth) return auth.response;
  const fields = await readFormFields(c);
  if (!await csrfOk(c, fields, auth.session.csrf_token)) return renderErrorHtml(c, 403, "Invalid CSRF token.", auth.nav);
  const draft = parseDraft(fields);
  try {
    const mutation = await identity(fields);
    await createMemory(auth.db, auth.session.user_id, mutation.clientCaptureId, { ...parseInput(draft), recordedAt: new Date().toISOString() }, mutation);
    return c.redirect(`${base}?status=saved`, 303);
  } catch {
    return c.html(renderMemoryForm({ nav: auth.nav, draft, error: "Could not save note. Check the title, content and tags and try again." }), 400);
  }
});

memoryRoutes.get("/:memory_id", async c => {
  const auth = await authenticate(c);
  if ("response" in auth) return auth.response;
  const memory = await getMemory(auth.db, auth.session.user_id, c.req.param("memory_id"));
  if (!memory) return renderErrorHtml(c, 404, "Note not found.", auth.nav);
  return c.html(renderMemoryForm({ nav: auth.nav, memory, sourceUrl: await sourceUrl(auth.db, auth.session.user_id, memory) }));
});

memoryRoutes.post("/:memory_id", async c => {
  const auth = await authenticate(c);
  if ("response" in auth) return auth.response;
  const fields = await readFormFields(c);
  if (!await csrfOk(c, fields, auth.session.csrf_token)) return renderErrorHtml(c, 403, "Invalid CSRF token.", auth.nav);
  const id = c.req.param("memory_id");
  const userId = auth.session.user_id;
  const draft = parseDraft(fields);
  const version = Number(draft.version);
  const memory = await getMemory(auth.db, userId, id);
  if (!memory) return renderErrorHtml(c, 404, "Note not found.", auth.nav);
  try {
    await updateMemory(auth.db, userId, id, version, parseInput(draft), await identity(fields));
    return c.redirect(`${base}?status=updated`, 303);
  } catch {
    const latest = await getMemory(auth.db, userId, id);
    if (!latest) return renderErrorHtml(c, 404, "Note not found.", auth.nav);
    const conflict = latest.version !== version;
    return c.html(renderMemoryForm({
      nav: auth.nav, memory: latest, draft, conflict, sourceUrl: await sourceUrl(auth.db, userId, latest),
      error: conflict ? "This note has changed since you opened it." : "Could not save note. Check your changes and try again.",
    }), conflict ? 409 : 400);
  }
});

memoryRoutes.get("/:memory_id/delete", async c => {
  const auth = await authenticate(c);
  if ("response" in auth) return auth.response;
  const memory = await getMemory(auth.db, auth.session.user_id, c.req.param("memory_id"));
  if (!memory) return renderErrorHtml(c, 404, "Note not found.", auth.nav);
  return c.html(renderMemoryDelete({ nav: auth.nav, memory }));
});

memoryRoutes.post("/:memory_id/delete", async c => {
  const auth = await authenticate(c);
  if ("response" in auth) return auth.response;
  const fields = await readFormFields(c);
  if (!await csrfOk(c, fields, auth.session.csrf_token)) return renderErrorHtml(c, 403, "Invalid CSRF token.", auth.nav);
  const id = c.req.param("memory_id");
  const userId = auth.session.user_id;
  const memory = await getMemory(auth.db, userId, id);
  if (!memory) return renderErrorHtml(c, 404, "Note not found.", auth.nav);
  try {
    await deleteMemory(auth.db, userId, id, Number(fields.version), await identity(fields));
    return c.redirect(`${base}?status=deleted`, 303);
  } catch {
    const latest = await getMemory(auth.db, userId, id);
    if (!latest) return renderErrorHtml(c, 404, "Note not found.", auth.nav);
    return c.html(renderMemoryDelete({ nav: auth.nav, memory: latest, error: "This note may have changed. Review the latest version before deleting." }), 409);
  }
});
