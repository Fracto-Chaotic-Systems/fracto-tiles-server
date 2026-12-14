import { DatabaseSync } from "node:sqlite";
import express from "express";
import { serve_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { LevelPolicy } from "../terrain/LevelPolicy.js";

if (process.argv.includes("--serve-fixture")) {
  const stores = new Map(),
    policies = new Map();
  for (const epoch of ["A", "B", "C"]) {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE inventory_values(collection TEXT,key TEXT,value TEXT,PRIMARY KEY(collection,key))",
    );
    stores.set(epoch, {
      inventory: { epoch },
      journal: { db, pending: new Map() },
    });
  }
  const policy = (id) => {
    if (!policies.has(id)) policies.set(id, new LevelPolicy(stores.get(id)));
    return policies.get(id);
  };
  await serve_fixture(express(), express, {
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
      return policy(id).status();
    },
    epoch({ id }) {
      stores.get(id).inventory.epoch = "rebuilt";
      policies.delete(id);
      return policy(id).status();
    },
    apply({ id, body, busy }) {
      return policy(id).apply(body, () => busy);
    },
  });
}
