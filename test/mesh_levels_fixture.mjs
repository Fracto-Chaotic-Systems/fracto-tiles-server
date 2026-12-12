import { DatabaseSync } from "node:sqlite";
import express from "express";
import { serve_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { LevelPolicy } from "../terrain/LevelPolicy.js";

if (process.argv.includes("--serve-fixture")) {
  const stores = new Map();
  for (const epoch of ["A", "B"]) {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE inventory_values(collection TEXT,key TEXT,value TEXT,PRIMARY KEY(collection,key))",
    );
    stores.set(epoch, {
      inventory: { epoch },
      journal: { db, pending: new Map() },
    });
  }
  // Reopen the policy on every request to verify persisted and pending grants.
  await serve_fixture(express(), express, {
    read({ id }) {
      const policy = new LevelPolicy(stores.get(id));
      return { revision: policy.state.revision, levels: policy.levels };
    },
    apply({ id, body, busy }) {
      return new LevelPolicy(stores.get(id)).apply(body, () => busy);
    },
  });
}
