import express from "express";
import { MAX_MESH_BYTES } from "./Sync.js";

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

export function work_routes(production, allowed) {
  const router = express.Router();
  router.use((req, res, next) => {
    const id = res.locals.enabledUser?.id;
    if (id == null || !allowed.has(String(id))) return res.sendStatus(403);
    res.locals.meshPrincipal = "user:" + id;
    next();
  });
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
