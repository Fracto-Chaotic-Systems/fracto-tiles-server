import {
  ownerCoverage,
  admittedCoverage,
  nextIndex,
  probeLevel,
  admitLevel,
  verifyWindows,
  flightBatch,
} from "./FreshLevels.js";
import {
  window_source_json,
  WINDOW_WORK_VERSION,
  WINDOW_WORK_VERSION_V3,
} from "@fracto/sdk/terrain/WindowWork.js";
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
    const result = await fn(req, res.locals.meshPrincipal, res);
    if (res.destroyed) return;
    res.set("Cache-Control", "no-store");
    if (result == null) res.sendStatus(204);
    else if (result instanceof Uint8Array)
      res
        .type("application/octet-stream")
        .send(Buffer.from(result.buffer, result.byteOffset, result.byteLength));
    else res.json(result);
  } catch (e) {
    if (res.destroyed) return;
    if (e.status === 429) res.set("Retry-After", "1");
    res
      .status(e.status || 503)
      .json({ error: e.status ? e.message : "Mesh operation failed" });
  }
};

export function recovery_routes(production) {
  const router = express.Router();
  if (!production.recovery) return router;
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

function claim_route(production, automate, allowed, env) {
  return safe(async (req, user, res) => {
    if (
      (production.store?.v3 && !production.store.operator) ||
      (production.store?.inventory?.windowed &&
        req.query.work_version !==
          String(
            production.store.v3 ? WINDOW_WORK_VERSION_V3 : WINDOW_WORK_VERSION,
          ))
    )
      throw Object.assign(Error("incompatible_mesh_worker"), { status: 409 });
    if (req.query.wait_ms === undefined)
      return production.claim(
        user,
        automate,
        false,
        req.query.pipeline === "1",
      );
    const wait = req.query.wait_ms;
    if (
      typeof wait !== "string" ||
      !/^[1-9][0-9]{0,4}$/.test(wait) ||
      Number(wait) > 20000
    )
      throw Object.assign(Error("invalid_mesh_request"), { status: 400 });
    const abort = new AbortController();
    const close = () => abort.abort();
    res.once("close", close);
    if (res.destroyed) close();
    try {
      return await production.waitForClaim(user, automate, {
        signal: abort.signal,
        waitMs: Number(wait),
        pipeline: req.query.pipeline === "1",
        // Re-evaluate live lab policy before assigning a waiting request.
        allowed: () =>
          mesh_principal(req, res.locals.enabledUser, allowed, env) === user,
      });
    } finally {
      res.off("close", close);
    }
  });
}

export function work_routes(production, allowed, env = process.env) {
  const router = express.Router();
  router.use((req, res, next) => {
    const principal = mesh_principal(req, res.locals.enabledUser, allowed, env);
    if (!principal) return res.sendStatus(403);
    res.locals.meshPrincipal = principal;
    next();
  });
  if (production.store?.flight && production.migration) {
    router.use((req, res, next) =>
      production.store.operator &&
      ["/probe", "/admit", "/flight-batch"].includes(req.path)
        ? res.status(409).json({ error: "operator_controlled" })
        : next(),
    );
    if (production.store.v3) {
      router.get(
        "/next-coverage",
        safe(() => ownerCoverage(production)),
      );
      router.get(
        "/admitted-coverage",
        safe((req) => admittedCoverage(production, Number(req.query.level))),
      );
    }
    router.get(
      "/next-index",
      safe(() => nextIndex(production)),
    );
    for (const [route, run] of [
      ...(production.store.v3
        ? [["flight-check", (p, level) => p.migration.flightCheck(level)]]
        : []),
      ["probe", probeLevel],
      ["admit", admitLevel],
      ["verify-windows", verifyWindows],
      ["flight-batch", flightBatch],
      [
        "audit",
        (p, level) => {
          if (level !== p.store.fresh.last)
            throw Object.assign(Error("Expected current level"), {
              status: 400,
            });
          p.store.levelPolicy.require(level);
          return p.migration.freshAcceptance(level);
        },
      ],
    ])
      router.post(
        "/" + route,
        express.json({ limit: "1kb" }),
        safe((req) => {
          const { level, ...extra } = req.body ?? {};
          if (!Number.isInteger(level) || Object.keys(extra).length)
            throw Object.assign(Error("Invalid level request"), {
              status: 400,
            });
          return run(production, level);
        }),
      );
  }
  // The lab operator may verify the bounded flight roots through the same
  // authenticated channel as queue controls. No arbitrary level or retirement.
  if (production.store?.fresh?.counts[3] && production.migration)
    router.post(
      "/audit-level-3",
      express.json({ limit: "1kb" }),
      safe((req) => {
        if (Object.keys(req.body ?? {}).length)
          throw Object.assign(Error("Unexpected audit parameters"), {
            status: 400,
          });
        production.store.levelPolicy.require(3);
        return production.migration.freshAcceptance(3);
      }),
    );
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
  if (production.blocks) {
    const root = "/blocks/v1/";
    for (const action of ["claim", "sources", "progress"]) {
      router.post(
        root + action,
        express.json({ limit: "64kb" }),
        safe(async (req, user, res) => {
          if (!req.body || Array.isArray(req.body))
            throw Object.assign(Error("block request required"), {
              status: 400,
            });
          const result = await production.blocks[action](user, req.body);
          if (result === null) res.set("Retry-After", "1");
          return result;
        }),
      );
    }
    router.put(
      root + "results",
      (req, res, next) => {
        req.meshStarted = performance.now();
        next();
      },
      express.raw({
        type: "application/octet-stream",
        inflate: false,
        limit: MAX_MESH_BYTES + 256 * 1024 + 4,
      }),
      safe((req, user, res) => {
        const receipt = production.blocks.results(
          user,
          req.body,
          performance.now() - req.meshStarted,
        );
        res.status(202);
        return receipt;
      }),
    );
  }
  router.post("/automate", claim_route(production, true, allowed, env));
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
  router.post("/claim", claim_route(production, false, allowed, env));
  router.get("/:token/source", (req, res) => {
    try {
      const lease = production.check(
        req.params.token,
        res.locals.meshPrincipal,
      );
      let json = lease.json;
      if (lease.pipeline) {
        const omit = req.query.omit ?? "";
        if (typeof omit !== "string" || omit.length > 875)
          return res.sendStatus(400);
        const codes = omit ? omit.split(",") : [];
        if (
          codes.length > 25 ||
          codes.some((code) => !lease.window.tiles.has(code))
        )
          return res.sendStatus(400);
        json = window_source_json(lease.window, new Set(codes));
      }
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
    safe((req, user) =>
      production.submit(req.params.token, user, req.body, req.query.timings),
    ),
  );
  return router;
}
