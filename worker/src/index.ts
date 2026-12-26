import { memoryNotificationRoutes } from './push/routes';
import { pushDeviceRoutes } from "./push/devices";
import { assistantMemoryRoutes } from "./assistant-memory/routes";
import { memoryRoutes } from "./memories/routes";
import { historyRoutes } from "./history-routes";
import { Hono } from "hono";
import type { Env, AppVariables } from "./types/env";
import { getHealthStatus, requireWatchAuth } from "./auth";
import { handlePairingPoll, handlePairingStart } from "./pairing";
import {
  handleHistoryList,
  handleHistoryDetail,
  handleHistoryDeleteConfirm,
  handleHistoryDelete,
  handleUsagePage,
  handleNotFound,
  handleSetupLinkDevice,
  handleSetupLogout,
  handleSetupPage,
  handleSetupRemoveDevice,
  handleSetupSignIn,
  handleSetupSignInCallback,
} from "./setup";
import {
  handleClientMetadataDocument,
  handleIntegrationAuthStep,
  handleIntegrationConnectNone,
  handleIntegrationDeleteConfirm,
  handleIntegrationDeleteSubmit,
  handleIntegrationDetail,
  handleIntegrationDisableConfirm,
  handleIntegrationDisableSubmit,
  handleIntegrationEditForm,
  handleIntegrationEditSubmit,
  handleIntegrationEnableSubmit,
  handleIntegrationNewForm,
  handleIntegrationNewSubmit,
  handleIntegrationOAuthCallback,
  handleIntegrationOAuthForm,
  handleIntegrationOAuthSubmit,
  handleIntegrationReconnectConfirm,
  handleIntegrationReconnectSubmit,
  handleIntegrationRefresh,
  handleIntegrationsList,
  handleIntegrationTokenForm,
  handleIntegrationTokenSubmit,
  handleIntegrationToolPermission,
  handleIntegrationTools,
  handleOAuthProfileDelete,
  handleOAuthProfileEditForm,
  handleOAuthProfileEditSubmit,
  handleOAuthProfileNewForm,
  handleOAuthProfileNewSubmit,
  handleOAuthProfilesList,
} from "./integrations/routes";
import { McpExecutionError } from "./integrations/dispatcher";
import { UpstreamError } from "./utils/http";
import { errorResponse, failureStatus } from "./capture-errors";
import { captureRoutes } from "./capture-routes";
import { scheduled, queue } from "./lifecycle";

type App = { Bindings: Env; Variables: AppVariables };
const app = new Hono<App>();
app.onError((error, c) => {
  const response = errorResponse(error);
  const status = failureStatus(response.error);
  console.error("[worker] Unhandled request error", {
    method: c.req.method,
    path: c.req.path,
    status,
    errorCode: response.error,
    errorName: error instanceof Error ? error.name : typeof error,
    upstreamStatus: error instanceof UpstreamError ? error.status : undefined,
    upstreamService: error instanceof UpstreamError ? error.service : undefined,
    upstreamReason: error instanceof UpstreamError ? error.reason : undefined,
    message: error instanceof Error ? error.message : String(error),
    connectionId: error instanceof McpExecutionError ? error.connectionId : undefined,
    toolName: error instanceof McpExecutionError ? error.toolName : undefined,
  });
  return c.json(response, status);
});
app.notFound(handleNotFound);
app.get("/", (c) => c.redirect("/setup", 302));
app.get("/health", async (c) => c.json(await getHealthStatus(c.env)));
app.post("/pairing/start", handlePairingStart);
app.post("/pairing/poll", handlePairingPoll);
app.get("/setup", handleSetupPage);
app.route("/setup/memory", assistantMemoryRoutes);
app.route("/setup/notes", memoryRoutes);
app.get("/setup/history", handleHistoryList);
app.get("/setup/history/:conversation_id", handleHistoryDetail);
app.get("/setup/history/:conversation_id/delete", handleHistoryDeleteConfirm);
app.post("/setup/history/:conversation_id/delete", handleHistoryDelete);
app.get("/setup/usage", handleUsagePage);
app.get("/setup/signin", handleSetupSignIn);
app.get("/setup/callback", handleSetupSignInCallback);
app.get("/oauth/client-metadata.json", handleClientMetadataDocument);
app.get("/setup/integrations/oauth/callback", handleIntegrationOAuthCallback);
app.get("/setup/integrations", handleIntegrationsList);
app.get("/setup/integrations/new", handleIntegrationNewForm);
app.post("/setup/integrations/new", handleIntegrationNewSubmit);
app.get("/setup/integrations/profiles", handleOAuthProfilesList);
app.get("/setup/integrations/profiles/new", handleOAuthProfileNewForm);
app.post("/setup/integrations/profiles/new", handleOAuthProfileNewSubmit);
app.get("/setup/integrations/profiles/:profileId", handleOAuthProfileEditForm);
app.post("/setup/integrations/profiles/:profileId", handleOAuthProfileEditSubmit);
app.post("/setup/integrations/profiles/:profileId/delete", handleOAuthProfileDelete);
app.get("/setup/integrations/:id", handleIntegrationDetail);
app.get("/setup/integrations/:id/auth", handleIntegrationAuthStep);
app.post("/setup/integrations/:id/connect-none", handleIntegrationConnectNone);
app.get("/setup/integrations/:id/edit", handleIntegrationEditForm);
app.post("/setup/integrations/:id/edit", handleIntegrationEditSubmit);
app.get("/setup/integrations/:id/token", handleIntegrationTokenForm);
app.post("/setup/integrations/:id/token", handleIntegrationTokenSubmit);
app.get("/setup/integrations/:id/oauth", handleIntegrationOAuthForm);
app.post("/setup/integrations/:id/oauth", handleIntegrationOAuthSubmit);
app.get("/setup/integrations/:id/tools", handleIntegrationTools);
app.post("/setup/integrations/:id/tools/permission", handleIntegrationToolPermission);
app.post("/setup/integrations/:id/refresh", handleIntegrationRefresh);
app.get("/setup/integrations/:id/reconnect", handleIntegrationReconnectConfirm);
app.post("/setup/integrations/:id/reconnect", handleIntegrationReconnectSubmit);
app.get("/setup/integrations/:id/disable", handleIntegrationDisableConfirm);
app.post("/setup/integrations/:id/disable", handleIntegrationDisableSubmit);
app.post("/setup/integrations/:id/enable", handleIntegrationEnableSubmit);
app.get("/setup/integrations/:id/delete", handleIntegrationDeleteConfirm);
app.post("/setup/integrations/:id/delete", handleIntegrationDeleteSubmit);
app.post("/setup/devices/link", handleSetupLinkDevice);
app.post("/setup/devices/:deviceId/remove", handleSetupRemoveDevice);
app.post("/setup/logout", handleSetupLogout);
app.use("/v1/*", requireWatchAuth);
app.route("/v1", pushDeviceRoutes);
app.route("/v1", memoryNotificationRoutes);
app.route("/v1", historyRoutes);
app.route("/v1", captureRoutes);
export { app };
export { CaptureCoordinator } from "./capture-coordinator";
export default { fetch: app.fetch, scheduled, queue };
