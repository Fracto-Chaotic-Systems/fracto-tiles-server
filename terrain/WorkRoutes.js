import express from "express";
import { MAX_MESH_BYTES } from "./Sync.js";
import { cors_origin } from "@fracto/sdk/utils/Cors.js";

/** Only explicit anonymous worker mode trusts the configured lab UI alias. */
export function mesh_lab_origins(env = process.env) {
  if (
    env.FRACTO_MESH_LAB_BYPASS !== "true" ||
    env.FRACTO_ADMIN_SYNC_LAB_BYPASS !== "true" ||
    env.FRACTO_AUTH_MODE !== "none" ||
    env.FRACTO_AUTH_REQUIRED !== "false"
  )
    return [];
  return [env.FRACTO_UI_ORIGIN, env.FRACTO_LAB_SYNC_ORIGIN]
    .map((value) => cors_origin(value))
    .filter(Boolean);
}

// Lab IDs distinguish concurrent leases. They are not login credentials.
export function mesh_principal(req, user, allowed, env = process.env) {
  if (user?.id != null)
    return allowed.has(String(user.id)) ? "user:" + user.id : null;
  let origin = req.headers.origin;
  if (!origin && req.method === "GET" && req.headers.referer) {
    try {
      origin = new URL(req.headers.referer).origin;
    } catch {
      return null;
    }
  }
  if (
    !mesh_lab_origins(env).includes(cors_origin(origin, { serialized: true }))
  )
    return null;
  const client = req.get("X-Fracto-Mesh-Client");
  return /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    client,
  )
    ? "lab:" + client
    : null;
}

const safe = (fn) => async (req, res) => {
  try {
    const result = await fn(req, res.locals.meshPrincipal);
    res.set("Cache-Control", "no-store");
    if (result == null) res.sendStatus(204);
    else res.json(result);
  } catch (e) {
    res
      .status(e.status || 503)
      .json({ error: e.status ? e.message : "Mesh operation failed" });
  }
};

export function recovery_routes(production) {
  const router = express.Router();
  router.post(
    "/",
    express.json({ limit: "8kb" }),
    safe((req) => production.recovery.batch(req.body)),
  );
  router.get(
    "/:code",
    safe((req) => production.recovery.records.get(req.params.code)),
  );
  return router;
}

export function work_routes(production, allowed, env = process.env) {
  const router = express.Router();
  router.use((req, res, next) => {
    const principal = mesh_principal(req, res.locals.enabledUser, allowed, env);
    if (!principal) return res.sendStatus(403);
    res.locals.meshPrincipal = principal;
    next();
  });
  router.post(
    "/failures",
    express.json({ limit: "2kb" }),
    safe((req) => production.failures.change(req.body)),
  );
  router.get(
    "/failures",
    safe((req) => production.failures.list(req.query)),
  );
  router.post(
    "/targets",
    express.json({ limit: "4kb" }),
    safe((req) => production.targets.change(req.body)),
  );
  router.post(
    "/automate",
    safe((req, user) => production.claim(user, true)),
  );
  for (const action of ["pause", "resume", "cancel"]) {
    router.post(
      "/jobs/:id/" + action,
      safe((req) =>
        action === "cancel"
          ? production.cancel(req.params.id)
          : production.pause(req.params.id, action === "pause"),
      ),
    );
  }
  router.post(
    "/claim",
    safe((req, user) => production.claim(user)),
  );
  router.get("/:token/source", (req, res) => {
    try {
      const { json } = production.check(
        req.params.token,
        res.locals.meshPrincipal,
      );
      res.set("Cache-Control", "no-store").type("json").send(json);
    } catch (error) {
      res.status(error.status || 503).json({ error: "Source unavailable" });
    }
  });
  router.post(
    "/:token/renew",
    safe((req, user) => {
      const l = production.check(req.params.token, user);
      l.until = Math.min(l.deadline, production.now() + production.leaseMs);
      return { expires: l.until };
    }),
  );
  router.post(
    "/:token/release",
    safe((req, user) => production.release(req.params.token, user)),
  );
  router.put(
    "/:token/result",
    express.raw({
      type: "application/octet-stream",
      limit: MAX_MESH_BYTES,
      inflate: false,
    }),
    safe((req, user) => production.submit(req.params.token, user, req.body)),
  );
  return router;
}
