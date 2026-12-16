import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { serve_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { LevelPolicy } from "../terrain/LevelPolicy.js";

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
      return policy(id).apply(body, () => busy);
    },
  });
}
