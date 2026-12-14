import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { SqliteCollection } from "@fracto/sdk/terrain/SqliteCollections.js";
import {
  policy_error as fail,
  policy_id,
} from "@fracto/sdk/terrain/LevelAssignment.js";
import {
  MEMBERSHIP_PROTOCOL,
  mesh_address,
  member_descriptor,
  membership_proposal,
} from "@fracto/sdk/terrain/Membership.js";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("hex");
const matches = (a, b) =>
  timingSafeEqual(Buffer.from(hash(String(a))), Buffer.from(hash(String(b))));

/** Durable enrollment, membership barriers and mesh-only connection secrets. */
export class MeshMembership {
  constructor(policy, { now = Date.now } = {}) {
    this.p = policy;
    this.now = now;
    this.db = new SqliteCollection(policy.sql, "mesh-membership");
    this.requests = new SqliteCollection(
      policy.sql,
      "mesh-membership-requests",
    );
    this.records = new SqliteCollection(policy.sql, "mesh-membership-records");
  }
  get config() {
    return this.db.get("configuration");
  }
  get join() {
    return this.db.get("join");
  }
  get stage() {
    return this.db.get("stage");
  }
  get blocked() {
    return !!(
      this.stage ||
      this.p.sql
        .prepare(
          "SELECT 1 FROM inventory_values WHERE collection='mesh-membership-records' AND json_extract(value,'$.delivered')=0 LIMIT 1",
        )
        .get() ||
      (this.join &&
        ["requesting", "accepted", "prepared"].includes(this.join.phase))
    );
  }
  summary() {
    const invitation = this.db.get("invitation"),
      join = this.join,
      stage = this.stage;
    return {
      protocol: MEMBERSHIP_PROTOCOL,
      managed: !!this.config,
      address: this.config?.members.find((member) => member.id === this.p.id)
        ?.url,
      invitation: invitation && {
        expires_at: invitation.expires_at,
        url: invitation.url,
        used: !!invitation.used,
      },
      join: join && {
        id: join.id,
        group_url: join.group_url,
        url: join.candidate.url,
        phase: join.phase,
        error: join.error,
      },
      transaction: stage && {
        id: stage.proposal.id,
        phase: stage.phase,
        coordinator: stage.proposal.coordinator,
      },
      requests: [...this.requests]
        .filter(([, r]) => ["requested", "preparing"].includes(r.phase))
        .slice(0, 16)
        .map(([, r]) => ({ id: r.id, candidate: r.candidate, phase: r.phase })),
    };
  }
  privateConfig() {
    return {
      current: this.config || null,
      staged: this.stage?.connections || null,
    };
  }
  idle(busy) {
    if (
      this.p.busy(busy) ||
      this.p.state.operation_id ||
      this.stage ||
      this.p.sql
        .prepare(
          "SELECT 1 FROM inventory_values WHERE collection='mesh-level-operations' AND json_extract(value,'$.delivered')=0 LIMIT 1",
        )
        .get() ||
      this.p.sql
        .prepare(
          "SELECT 1 FROM inventory_values WHERE collection='mesh-level-participants' AND json_extract(value,'$.phase')='reserved' LIMIT 1",
        )
        .get()
    )
      throw fail("mesh_membership_busy", 409);
  }
  token(body) {
    const join =
      this.join?.id === body.id ? this.join : this.db.get("join:" + body.id);
    if (!join || body.id !== join.id || !matches(body.token, join.token))
      throw fail("mesh_invitation_invalid", 403);
    return join;
  }
  apply(action, body, busy) {
    const p = this.p,
      state = p.state;
    switch (action) {
      case "membership-config":
        return this.privateConfig();
      case "membership-status":
        return this.summary();
      case "membership-invite": {
        if (this.blocked || !state.members || p.hold || state.operation_id)
          throw fail("mesh_membership_busy");
        const code = secret(),
          url = mesh_address(body.url);
        this.db.set("invitation", {
          code_hash: hash(code),
          expires_at: this.now() + 10 * 60 * 1000,
          url,
          used: null,
        });
        return { code, url, expires_at: this.now() + 10 * 60 * 1000 };
      }
      case "membership-join": {
        const id = policy_id(body.id),
          candidate = member_descriptor({ id: p.id, url: body.url });
        const group_url = mesh_address(body.group_url);
        if (this.join && this.join.id === id) return { id };
        if (
          this.blocked ||
          state.levels.length ||
          (state.members && state.members.length > 1)
        )
          throw fail("mesh_join_requires_pause");
        this.idle(busy);
        if (typeof body.code !== "string" || !/^[a-f0-9]{64}$/.test(body.code))
          throw fail("mesh_invitation_invalid", 400);
        if (this.join) this.db.set("join:" + this.join.id, this.join);
        this.db.set("join", {
          id,
          candidate,
          group_url,
          code: body.code,
          token: secret(),
          phase: "requesting",
        });
        p.ready = false;
        p.hold = "mesh_membership_pending";
        return { id };
      }
      case "membership-join-private":
        return {
          join:
            body.id && this.join?.id !== body.id
              ? this.db.get("join:" + body.id)
              : this.join,
        };
      case "membership-join-accepted": {
        const join = this.join;
        if (!join || join.id !== body.id) throw fail("mesh_membership_changed");
        if (join.phase === "requesting") {
          join.phase = "accepted";
          join.coordinator_id = policy_id(body.coordinator);
          delete join.code;
          this.db.set("join", join);
        }
        return { accepted: true };
      }
      case "membership-verify": {
        const join = this.token(body);
        return {
          candidate: join.candidate,
          join_id: join.id,
          phase: join.phase,
          snapshot:
            this.join?.id === join.id &&
            ["requesting", "accepted", "prepared", "joined"].includes(
              join.phase,
            )
              ? {
                  id: p.id,
                  revision: state.revision,
                  membership_revision: state.membership_revision,
                  levels: state.levels,
                }
              : {
                  id: p.id,
                  revision: "cancelled",
                  membership_revision: null,
                  levels: [],
                },
          membership_protocol: MEMBERSHIP_PROTOCOL,
        };
      }
      case "membership-check-invite": {
        const invitation = this.db.get("invitation");
        if (
          !invitation ||
          !matches(hash(String(body.code)), invitation.code_hash) ||
          (invitation.used && invitation.used !== body.id) ||
          (!invitation.used && invitation.expires_at <= this.now())
        )
          throw fail("mesh_invitation_invalid", 403);
        return { coordinator: p.id, url: invitation.url };
      }
      case "membership-join-error": {
        const join = this.join;
        if (join && join.id === body.id) {
          join.error = String(body.error).slice(0, 80);
          this.db.set("join", join);
        }
        return { recorded: true };
      }
      case "membership-cancel": {
        const join = this.join;
        if (
          !join ||
          this.stage ||
          !["requesting", "accepted"].includes(join.phase)
        )
          throw fail("mesh_membership_busy");
        join.phase = "cancelled";
        delete join.code;
        this.db.set("join", join);
        p.ready = false;
        p.hold = "mesh_policy_starting";
        return { cancelled: true };
      }
      case "membership-request-token": {
        const request = this.requests.get(policy_id(body.id));
        if (!request || !matches(request.token, body.token))
          throw fail("mesh_invitation_invalid", 403);
        return { accepted: true };
      }
      case "membership-request": {
        const id = policy_id(body.id),
          invitation = this.db.get("invitation"),
          candidate = member_descriptor(body.candidate);
        if (
          !invitation ||
          !matches(hash(String(body.code)), invitation.code_hash) ||
          (invitation.used && invitation.used !== id) ||
          (!invitation.used && invitation.expires_at <= this.now())
        )
          throw fail("mesh_invitation_invalid", 403);
        if (candidate.id === p.id || state.members?.includes(candidate.id))
          throw fail("mesh_duplicate_server_id");
        const prior = this.requests.get(id);
        if (prior) {
          if (
            !same(prior.candidate, candidate) ||
            !matches(prior.token, body.token)
          )
            throw fail("mesh_membership_changed");
          return { id, coordinator: p.id, url: invitation.url };
        }
        if (
          [...this.requests].filter(([, r]) => r.phase === "requested")
            .length >= 16 ||
          typeof body.token !== "string" ||
          !/^[a-f0-9]{64}$/.test(body.token)
        )
          throw fail("mesh_membership_busy");
        this.requests.set(id, {
          id,
          candidate,
          token: body.token,
          phase: "requested",
          url: invitation.url,
        });
        invitation.used = id;
        this.db.set("invitation", invitation);
        return { id, coordinator: p.id, url: invitation.url };
      }
      case "membership-request-private":
        return { request: this.requests.get(policy_id(body.id)) || null };
      case "membership-create": {
        const proposal = membership_proposal(body.proposal),
          request = this.requests.get(proposal.id);
        const prior = this.records.get(proposal.id);
        if (prior) {
          if (!same(prior.proposal, proposal))
            throw fail("mesh_membership_changed");
          return { record: prior };
        }
        if (
          !request ||
          request.phase !== "requested" ||
          request.candidate.id !== proposal.candidate ||
          proposal.coordinator !== p.id
        )
          throw fail("mesh_membership_changed");
        if ([...this.records].some(([, r]) => !r.delivered))
          throw fail("mesh_membership_busy");
        this.idle(busy);
        const mine = proposal.snapshots.find((v) => v.id === p.id);
        if (
          !mine ||
          mine.revision !== state.revision ||
          mine.membership_revision !== state.membership_revision ||
          !same(mine.levels, state.levels)
        )
          throw fail("mesh_membership_changed");
        const record = {
          proposal,
          credentials: body.credentials,
          token: request.token,
          phase: "preparing",
          grants: [],
          acks: [],
          finished: [],
          delivered: false,
        };
        this.records.set(proposal.id, record);
        p.ready = false;
        p.hold = "mesh_membership_pending";
        request.phase = "preparing";
        this.requests.set(request.id, request);
        return { record };
      }
      case "membership-record": {
        const record = this.records.get(policy_id(body.id));
        if (!record) return { record: null };
        if (body.private) return { record };
        return {
          record: {
            proposal: record.proposal,
            phase: record.phase,
            grants: record.grants,
            acks: record.acks,
          },
        };
      }
      case "membership-outstanding":
        return {
          records: [...this.records]
            .map(([, r]) => r)
            .filter((r) => !r.delivered)
            .slice(0, 4),
        };
      case "membership-receipt": {
        const record = this.records.get(policy_id(body.id)),
          member = policy_id(body.member);
        if (
          !record ||
          !record.proposal.members.some((v) => v.id === member) ||
          !["grants", "acks", "finished"].includes(body.kind)
        )
          throw fail("mesh_membership_changed");
        if (!record[body.kind].includes(member)) record[body.kind].push(member);
        this.records.set(body.id, record);
        return { recorded: true };
      }
      case "membership-decide": {
        const record = this.records.get(policy_id(body.id));
        if (!record || !["committed", "aborted"].includes(body.phase))
          throw fail("mesh_membership_changed");
        if (record.phase !== "preparing" && record.phase !== body.phase)
          throw fail("mesh_membership_changed");
        if (
          body.phase === "committed" &&
          record.proposal.members.some((v) => !record.grants.includes(v.id))
        )
          throw fail("mesh_membership_changed");
        record.phase = body.phase;
        this.records.set(body.id, record);
        return { record };
      }
      case "membership-delivered": {
        const record = this.records.get(policy_id(body.id));
        if (
          !record ||
          record.phase === "preparing" ||
          record.proposal.members.some((v) => !record.finished.includes(v.id))
        )
          throw fail("mesh_membership_changed");
        record.delivered = true;
        this.records.set(body.id, record);
        const request = this.requests.get(body.id);
        request.phase = record.phase;
        this.requests.set(body.id, request);
        return { delivered: true };
      }
      case "membership-prepare":
        return this.prepare(body, busy);
      case "membership-apply":
        return this.decide(body);
      case "membership-finish":
        return this.finish(body);
      case "membership-reject": {
        const request = this.requests.get(policy_id(body.id));
        if (!request || !["requested", "rejected"].includes(request.phase))
          throw fail("mesh_membership_changed");
        request.phase = "rejected";
        this.requests.set(body.id, request);
        return { rejected: true };
      }
      case "membership-decline": {
        const join = this.token(body);
        if (["rejected", "cancelled"].includes(join.phase))
          return { rejected: true };
        if (this.stage || !["requesting", "accepted"].includes(join.phase))
          throw fail("mesh_membership_changed");
        join.phase = "rejected";
        this.db.set("join", join);
        p.hold = "mesh_policy_starting";
        return { rejected: true };
      }
      default:
        throw fail("invalid_mesh_request", 400);
    }
  }
  prepare(body, busy) {
    const p = this.p,
      state = p.state,
      proposal = membership_proposal(body.proposal);
    const prior = this.db.get("participant:" + proposal.id);
    if (prior) {
      if (!same(prior.proposal, proposal) || prior.phase !== "prepared")
        throw fail("mesh_membership_changed");
      return { prepared: true, member: p.id };
    }
    const mine = proposal.snapshots.find((v) => v.id === p.id),
      me = proposal.members.find((v) => v.id === p.id);
    if (
      !mine ||
      !me ||
      mine.revision !== state.revision ||
      mine.membership_revision !== state.membership_revision ||
      !same(mine.levels, state.levels)
    )
      throw fail("mesh_membership_changed");
    if (p.id === proposal.candidate) {
      const join = this.token({ id: proposal.id, token: body.token });
      if (
        !["requesting", "accepted"].includes(join.phase) ||
        proposal.members.find((v) => v.id === proposal.coordinator).url !==
          join.group_url ||
        (join.coordinator_id && join.coordinator_id !== proposal.coordinator) ||
        !same(join.candidate, me) ||
        state.levels.length ||
        (state.members && state.members.length > 1)
      )
        throw fail("mesh_join_requires_pause");
    } else if (
      state.group_id !== proposal.group_id ||
      !same(state.members, proposal.old_members) ||
      state.membership_revision !== proposal.old_revision
    )
      throw fail("mesh_membership_changed");
    this.idle(busy);
    const connections = body.connections;
    if (
      !Array.isArray(connections) ||
      connections.length !== proposal.members.length - 1
    )
      throw fail("invalid_mesh_request", 400);
    const keys = new Set();
    for (const connection of connections) {
      const member = proposal.members.find((v) => v.id === connection.id);
      if (
        !member ||
        member.id === p.id ||
        keys.has(member.id) ||
        connection.url !== member.url ||
        connection.endpoint !== member.endpoint ||
        typeof connection.token !== "string" ||
        connection.token.length < 32
      )
        throw fail("invalid_mesh_request", 400);
      keys.add(member.id);
    }
    const expected = hash(
      JSON.stringify([
        proposal.group_id,
        proposal.members.map((v) => v.id).sort(),
      ]),
    );
    if (expected !== proposal.revision) throw fail("mesh_membership_changed");
    const stage = { proposal, connections, phase: "prepared" };
    this.db.set("participant:" + proposal.id, stage);
    this.db.set("stage", stage);
    p.ready = false;
    p.hold = "mesh_membership_pending";
    const join = this.join;
    if (p.id === proposal.candidate) {
      join.phase = "prepared";
      delete join.code;
      this.db.set("join", join);
    }
    return { prepared: true, member: p.id };
  }
  decide(body) {
    const proposal = membership_proposal(body.proposal),
      prior = this.db.get("participant:" + proposal.id);
    if (prior && !same(prior.proposal, proposal))
      throw fail("mesh_membership_changed");
    if (!prior) {
      if (body.phase === "aborted") {
        this.db.set("participant:" + proposal.id, {
          proposal,
          phase: "aborted",
        });
        return { acknowledged: true };
      }
      throw fail("mesh_membership_changed");
    }
    if (!["committed", "aborted"].includes(body.phase))
      throw fail("invalid_mesh_request", 400);
    if (
      prior.phase === body.phase ||
      (prior.phase === "finished" && body.phase === "committed") ||
      (prior.phase === "aborted-finished" && body.phase === "aborted")
    )
      return { acknowledged: true };
    if (prior.phase !== "prepared") throw fail("mesh_membership_changed");
    if (body.phase === "committed") {
      if (proposal.members.some((v) => !body.grants?.includes(v.id)))
        throw fail("mesh_membership_changed");
      Object.assign(this.p.state, {
        group_id: proposal.group_id,
        members: proposal.members.map((v) => v.id),
        membership_revision: proposal.revision,
        peer_revision: hash(
          JSON.stringify(
            prior.connections.map((v) => [v.url, v.endpoint]).sort(),
          ),
        ),
        managed_membership: true,
        revision: secret(),
      });
      this.db.set("configuration", {
        members: proposal.members,
        connections: prior.connections,
        revision: proposal.revision,
      });
    }
    prior.phase = body.phase;
    this.db.set("participant:" + proposal.id, prior);
    this.db.set("stage", prior);
    this.p.ready = false;
    this.p.hold = "mesh_membership_pending";
    return { acknowledged: true };
  }
  finish(body) {
    const proposal = membership_proposal(body.proposal),
      prior = this.db.get("participant:" + proposal.id);
    if (!prior || !same(prior.proposal, proposal))
      throw fail("mesh_membership_changed");
    if (prior.phase === "finished" || prior.phase === "aborted-finished")
      return { finished: true };
    if (!["committed", "aborted"].includes(prior.phase))
      throw fail("mesh_membership_changed");
    if (
      prior.phase === "committed" &&
      proposal.members.some((v) => !body.acks?.includes(v.id))
    )
      throw fail("mesh_membership_changed");
    prior.phase = prior.phase === "committed" ? "finished" : "aborted-finished";
    this.db.set("participant:" + proposal.id, prior);
    const held =
      this.stage?.proposal.id === proposal.id || this.join?.id === proposal.id;
    if (this.stage?.proposal.id === proposal.id) this.db.delete("stage");
    const join = this.join;
    if (join?.id === proposal.id) {
      join.phase = prior.phase === "finished" ? "joined" : "rejected";
      this.db.set("join", join);
    }
    if (held) {
      this.p.ready = false;
      this.p.hold = "mesh_policy_starting";
    }
    return { finished: true };
  }
}
