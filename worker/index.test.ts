// End-to-end tests for the Worker's list route against a real SQLite database
// built from schema.sql, with a Map standing in for R2.
//
// The point of running the actual file rather than asserting on SQL strings is
// that moderation has to hold across both halves of GET /api/replays: the
// summaries query and the MVP-records query are separate statements joined in
// JS, and a hidden replay must disappear from the response entirely — a leaked
// record is a leaderboard row, since the response is what every browser gets.
//
// The hide and restore statements come from tools/hide-replay.mjs, the command
// an operator actually runs, so what is tested here is that command and not a
// paraphrase of it.

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";

// @ts-expect-error — plain .mjs operator script, no types to import.
import { hideSql, restoreSql } from "../tools/hide-replay.mjs";

import worker, { type Env } from "./index";

const SCHEMA = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");

/**
 * The slice of D1Database this Worker uses, backed by node:sqlite. `bind` has
 * to return a fresh handle rather than mutate, because handleUpload builds a
 * batch of bound statements and runs them afterwards.
 */
function d1(db: DatabaseSync) {
  const prepare = (sql: string, params: unknown[] = []) => ({
    bind: (...args: unknown[]) => prepare(sql, args),
    all: async () => ({ results: db.prepare(sql).all(...(params as never[])) }),
    first: async () => db.prepare(sql).get(...(params as never[])) ?? null,
    run: async () => db.prepare(sql).run(...(params as never[])),
  });
  return {
    prepare: (sql: string) => prepare(sql),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      for (const s of statements) await s.run();
      return [];
    },
  };
}

function r2() {
  const objects = new Map<string, Uint8Array>();
  return {
    put: async (key: string, body: ReadableStream) => {
      objects.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
    },
    get: async (key: string) => objects.get(key) ?? null,
    delete: async (key: string) => void objects.delete(key),
  };
}

let db: DatabaseSync;
let env: Env;

/** One replay plus one MVP record for it — the unit the leaderboard renders. */
function seed(id: string, playerName: string, highestHit: number) {
  db.prepare(
    `INSERT INTO replays (id, file_name, uploaded_at, recorded_at, player, map,
       duration_ms, total_damage, avg_dps, damage_events, kills, entities_seen,
       handled_packets, packet_count, byte_size)
     VALUES (?, ?, ?, NULL, ?, 'moc_fild01', 0, ?, 0, 0, 0, 0, 0, 0, 1024)`,
  ).run(id, `${id}.rrf`, Date.parse("2026-12-20T23:01:13Z"), playerName, highestHit);
  db.prepare(
    `INSERT INTO mvp_records (replay_id, view, name, player_aid, player_name, class,
       total_damage, highest_hit, combat_span_ms, dps)
     VALUES (?, 20994, 'Betelgeuse', 1900002, ?, 'Inquisidor', ?, ?, 0, 0)`,
  ).run(id, playerName, highestHit, highestHit);
}

async function list() {
  const res = await worker.fetch(new Request("https://recap.test/api/replays"), env);
  return (await res.json()) as {
    items: Array<{ id: string; mvpRecords: Array<{ playerName: string }> }>;
  };
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  env = { DB: d1(db), REPLAYS: r2() } as unknown as Env;
  seed("y3kurBWtme", "Cueca89", 2_000_000_000);
  seed("dmqf3FQ29s", "Kurohige Lee III", 1_569_995_251);
});

describe("GET /api/replays", () => {
  it("lists every replay while none is hidden", async () => {
    const { items } = await list();
    expect(items.map((i) => i.id).sort()).toEqual(["dmqf3FQ29s", "y3kurBWtme"]);
  });

  it("withholds a hidden replay and its MVP records", async () => {
    db.exec(hideSql("y3kurBWtme", { by: "adsonpleal", reason: "synthetic replay", at: Date.now() }));

    const { items } = await list();
    expect(items.map((i) => i.id)).toEqual(["dmqf3FQ29s"]);
    // Checked on the payload rather than on either query: a leaked record is a
    // leaderboard row whichever of the two statements let it through.
    const names = items.flatMap((i) => i.mvpRecords.map((r) => r.playerName));
    expect(names).not.toContain("Cueca89");
  });

  it("lists it again once the hide is lifted", async () => {
    db.exec(hideSql("y3kurBWtme", { by: "adsonpleal", reason: "synthetic replay", at: Date.now() }));
    db.exec(restoreSql("y3kurBWtme", { at: Date.now() }));

    const { items } = await list();
    expect(items.map((i) => i.id).sort()).toEqual(["dmqf3FQ29s", "y3kurBWtme"]);
  });

  it("keeps the record of a lifted hide, with who hid it and why", async () => {
    db.exec(hideSql("y3kurBWtme", { by: "adsonpleal", reason: "synthetic replay", at: 1_000 }));
    db.exec(restoreSql("y3kurBWtme", { at: 2_000 }));

    expect(db.prepare("SELECT * FROM hidden_replays").all()).toMatchObject([
      {
        replay_id: "y3kurBWtme",
        hidden_at: 1_000,
        hidden_by: "adsonpleal",
        reason: "synthetic replay",
        restored_at: 2_000,
      },
    ]);
  });

  it("hides again after a restore, with the new reason", async () => {
    db.exec(hideSql("y3kurBWtme", { by: "adsonpleal", reason: "first", at: 1_000 }));
    db.exec(restoreSql("y3kurBWtme", { at: 2_000 }));
    db.exec(hideSql("y3kurBWtme", { by: "adsonpleal", reason: "second", at: 3_000 }));

    const { items } = await list();
    expect(items.map((i) => i.id)).toEqual(["dmqf3FQ29s"]);
    expect(db.prepare("SELECT reason, restored_at FROM hidden_replays").get()).toMatchObject({
      reason: "second",
      restored_at: null,
    });
  });
});

describe("when hidden_replays has not been created yet", () => {
  // A deploy can land before `wrangler d1 execute --file=schema.sql` does. The
  // list must survive that: it renders both the homepage and the leaderboard.
  it("serves the list unfiltered instead of failing", async () => {
    db.exec("DROP TABLE hidden_replays");

    const res = await worker.fetch(new Request("https://recap.test/api/replays"), env);
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as { items: Array<{ id: string }> };
    expect(items.map((i) => i.id).sort()).toEqual(["dmqf3FQ29s", "y3kurBWtme"]);
  });

  it("still fails on any other database error", async () => {
    db.exec("DROP TABLE mvp_records");

    const res = await worker.fetch(new Request("https://recap.test/api/replays"), env);
    expect(res.status).toBe(500);
  });
});

describe("the hidden_replays row shape", () => {
  // A NULL replay_id would make `id NOT IN (SELECT replay_id …)` answer UNKNOWN
  // for every row, i.e. empty both public lists. SQLite permits NULL in a TEXT
  // primary key, so the NOT NULL in schema.sql is what rules it out.
  it("rejects a NULL replay id", () => {
    expect(() =>
      db.exec("INSERT INTO hidden_replays VALUES (NULL, 1, 'x', 'y', NULL)"),
    ).toThrow(/NOT NULL/i);
  });
});

describe("the hide is not reachable over HTTP", () => {
  it("has no route that writes hidden_replays", async () => {
    for (const [method, path] of [
      ["POST", "/api/hidden_replays"],
      ["DELETE", "/api/replays/y3kurBWtme"],
      ["POST", "/api/replays/y3kurBWtme"],
    ] as const) {
      const res = await worker.fetch(new Request(`https://recap.test${path}`, { method }), env);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    expect(db.prepare("SELECT count(*) AS n FROM hidden_replays").get()).toMatchObject({ n: 0 });
  });

  it("does not let an upload clear an existing hide", async () => {
    db.exec(hideSql("y3kurBWtme", { by: "adsonpleal", reason: "synthetic replay", at: 1_000 }));

    const form = new FormData();
    form.append("file", new Blob([new Uint8Array([1, 2, 3])]), "x.rrf");
    form.append("summary", JSON.stringify({ player: "Cueca89", mvpRecords: [] }));
    const res = await worker.fetch(
      new Request("https://recap.test/api/replays", { method: "POST", body: form }),
      env,
    );
    expect(res.status).toBe(200);

    expect(db.prepare("SELECT restored_at FROM hidden_replays").get()).toMatchObject({
      restored_at: null,
    });
    const { items } = await list();
    expect(items.map((i) => i.id)).not.toContain("y3kurBWtme");
  });
});
