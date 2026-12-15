import { Hono } from "hono";
import type { Env, AppVariables } from "./types/env";
const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
app.get("/health", (c) =>
  c.json({ status: "ok", oauth_configured: false, keep_configured: false }),
);
export { app };
export default { fetch: app.fetch };
