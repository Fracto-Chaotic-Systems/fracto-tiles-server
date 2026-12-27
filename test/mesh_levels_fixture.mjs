import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { serve_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { LevelPolicy } from "../terrain/LevelPolicy.js";
import { operatorPage } from "../terrain/OperatorLevels.js";
import { source_snapshot } from "@fracto/sdk/terrain/SourceSnapshot.js";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";

if (process.argv.includes("--serve-fixture")) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "mesh-enrollment-fixture-"),
  );
  const stores = new Map(),
    policies = new Map();
  const open = (epoch) => {
    const db = new DatabaseSync(path.join(root, epoch + ".sqlite"));
    // Match the production inventory journal, including durable FULL commits.
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    return db;
  };
  for (const epoch of ["A", "B", "C", "D", "E"]) {
    const db = open(epoch);
    db.exec(
      "CREATE TABLE inventory_values(collection TEXT,key TEXT,value TEXT,PRIMARY KEY(collection,key))",
    );
    stores.set(epoch, {
      inventory: { epoch },
      journal: { db, pending: new Map() },
    });
  }
  process.once("exit", () => {
    for (const store of stores.values()) {
      try {
        store.journal.db.close();
      } catch {}
    }
    if (
      path.dirname(root) === path.resolve(os.tmpdir()) &&
      path.basename(root).startsWith("mesh-enrollment-fixture-")
    )
      fs.rmSync(root, { recursive: true, force: true });
  });
  const policy = (id) => {
    if (!policies.has(id)) policies.set(id, new LevelPolicy(stores.get(id)));
    return policies.get(id);
  };
  await serve_fixture(express(), express, {
    claim({ id, level, owner }) {
      return policy(id).hasClaim(level, owner);
    },
    flight({ id, run, enabled }) {
      const store = stores.get(id);
      const db = store.journal.db;
      store.journal.meta = new SqliteCollection(db, "meta");
      Object.assign(store, {
        v3: true,
        operator: enabled,
        fresh: { run, last: 7, counts: { 3: 20, 4: 64, 5: 206, 6: 602, 7: 1913 } },
        flight: {
          getLevel: (n) => ({
            columns: [{ left: -2, tiles: [{ short_code: "0".repeat(n), bottom: 2 - 2 ** (2 - n) }] }],
          }),
        },
        window_index: source_snapshot("fixture", [["010", "a".repeat(64)]]),
        enqueue: (fn) => fn(),
        emit() {},
      });
      store.production = {
        store,
        db,
        ns: "fixture",
        leases: new Map(),
        busy: () => false,
        targets: {
          config: { paused: true, revision: 1 },
          state: new Map(),
          reset() {},
        },
        sync: {
          read_tile: () =>
            Array.from({ length: 256 }, () => Array(256).fill([0, 9])),
        },
      };
      return true;
    },
    storage({ id }) {
      const db = stores.get(id).journal.db;
      return {
        journal_mode: db.prepare("PRAGMA journal_mode").get().journal_mode,
        synchronous: db.prepare("PRAGMA synchronous").get().synchronous,
        busy_timeout: db.prepare("PRAGMA busy_timeout").get().timeout,
      };
    },
    seed({ id, division }) {
      stores
        .get(id)
        .journal.db.prepare(
          "INSERT INTO inventory_values VALUES('mesh-production-settings','division',?)",
        )
        .run(JSON.stringify(division));
      return true;
    },
    read({ id }) {
      return policy(id).status();
    },
    reopen({ id }) {
      policies.delete(id);
      stores.get(id).journal.db.close();
      stores.get(id).journal.db = open(id);
      const store = stores.get(id);
      if (store.production) {
        store.production.db = store.journal.db;
        store.journal.meta = new SqliteCollection(store.journal.db, "meta");
      }
      return policy(id).status();
    },
    epoch({ id }) {
      stores.get(id).inventory.epoch = "rebuilt";
      policies.delete(id);
      return policy(id).status();
    },
    expire({ id }) {
      const membership = policy(id).membership,
        invitation = membership.db.get("invitation");
      if (invitation) {
        invitation.expires_at = 0;
        membership.db.set("invitation", invitation);
      }
      return true;
    },
    apply({ id, body, busy }) {
      if (body.action === "operator-page") {
        const store = stores.get(id);
        store.levelPolicy = policy(id);
        return operatorPage(store.production, body);
      }
      return policy(id).apply(body, () => busy);
    },
  });
}
