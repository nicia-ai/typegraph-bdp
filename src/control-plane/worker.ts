import { z } from "zod";

import { bearerTokenSchema } from "../http/bearer.ts";
import { scopeUrlSchema } from "../http/discovery.ts";
import { parseSettings } from "../parsing.ts";
import { serveWorker } from "../worker-shell.ts";
import {
  type ControlPlaneApp,
  type ControlPlaneSettings,
  createControlPlane,
} from "./app.ts";

export { BdpStoreObject } from "./store.ts";

const controlPlaneSettingsSchema = z
  .object({ BDP_SERVICE_URL: scopeUrlSchema, BDP_TOKEN: bearerTokenSchema })
  .transform((settings): ControlPlaneSettings => ({
    serviceUrl: settings.BDP_SERVICE_URL,
    token: settings.BDP_TOKEN,
  }));

// Settings are fixed per deployment, so the app is built once per environment.
const apps = new WeakMap<Env, ControlPlaneApp>();

function controlPlaneFor(env: Env): ControlPlaneApp {
  const built = apps.get(env);
  if (built !== undefined) return built;
  const app = createControlPlane(
    parseSettings(controlPlaneSettingsSchema, env),
  );
  apps.set(env, app);
  return app;
}

export default {
  fetch: (request, env, ctx) =>
    serveWorker(request, async (served) =>
      controlPlaneFor(env).fetch(served, env, ctx),
    ),
} satisfies ExportedHandler<Env>;
