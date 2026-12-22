// Tests for the statements tools/hide-replay.mjs sends to D1.
//
// `wrangler d1 execute` takes a whole command rather than bound parameters, so
// this script builds SQL by string. These tests are the floor under that: the
// only two values that reach the statement are a replay id (shape-checked) and a
// reason typed by a person (quote-escaped), and a hide must stay reversible
// without erasing the record that it happened.

import { describe, expect, it } from "vitest";

import { hideSql, parseArgs, quote, restoreSql, wranglerArgs } from "./hide-replay.mjs";

const AT = 1_766_271_673_617;

describe("hideSql", () => {
  it("upserts the hide with its author and reason", () => {
    const sql = hideSql("y3kurBWtme", { by: "adsonpleal", reason: "replay sintético", at: AT });
    expect(sql).toBe(
      "INSERT INTO hidden_replays (replay_id, hidden_at, hidden_by, reason) " +
        `VALUES ('y3kurBWtme', ${AT}, 'adsonpleal', 'replay sintético') ` +
        "ON CONFLICT(replay_id) DO UPDATE SET hidden_at = excluded.hidden_at, " +
        "hidden_by = excluded.hidden_by, reason = excluded.reason, restored_at = NULL;",
    );
  });

  it("escapes an apostrophe in the reason instead of ending the literal", () => {
    const sql = hideSql("y3kurBWtme", { by: "adsonpleal", reason: "Cueca89's test upload", at: AT });
    expect(sql).toContain("'Cueca89''s test upload'");
  });

  it("refuses an id that is not a replay id", () => {
    for (const bad of ["", "' OR 1=1 --", "y3kur-BWtme", "a".repeat(33)]) {
      expect(() => hideSql(bad, { by: "a", reason: "r", at: AT })).toThrow(/Invalid replay id/);
    }
  });

  it("refuses a blank reason", () => {
    expect(() => hideSql("y3kurBWtme", { by: "a", reason: "   ", at: AT })).toThrow(/reason/);
    expect(() => hideSql("y3kurBWtme", { by: "a", at: AT })).toThrow(/reason/);
  });

  it("refuses a blank author", () => {
    expect(() => hideSql("y3kurBWtme", { by: "", reason: "r", at: AT })).toThrow(/--by/);
  });
});

describe("restoreSql", () => {
  it("dates the reversal without removing the row", () => {
    expect(restoreSql("y3kurBWtme", { at: AT })).toBe(
      `UPDATE hidden_replays SET restored_at = ${AT} ` +
        "WHERE replay_id = 'y3kurBWtme' AND restored_at IS NULL;",
    );
  });

  it("refuses an id that is not a replay id", () => {
    expect(() => restoreSql("'; DROP TABLE replays; --", { at: AT })).toThrow(/Invalid replay id/);
  });
});

describe("quote", () => {
  it("doubles every quote, not just the first", () => {
    expect(quote("a'b'c")).toBe("'a''b''c'");
  });
});

describe("wranglerArgs", () => {
  it("targets the remote ragnarecap database by default", () => {
    expect(wranglerArgs("SELECT 1;")).toEqual([
      "d1",
      "execute",
      "ragnarecap",
      "--remote",
      "--command",
      "SELECT 1;",
    ]);
  });

  it("targets the local database with --local", () => {
    expect(wranglerArgs("SELECT 1;", { local: true })).toContain("--local");
  });
});

describe("parseArgs", () => {
  it("reads the id, reason and author", () => {
    const opts = parseArgs(["y3kurBWtme", "--reason", "replay sintético", "--by", "adsonpleal"]);
    expect(opts).toMatchObject({
      id: "y3kurBWtme",
      reason: "replay sintético",
      by: "adsonpleal",
      restore: false,
      local: false,
      dryRun: false,
    });
  });

  it("does not mistake a flag's value for the replay id", () => {
    expect(parseArgs(["--reason", "spam", "y3kurBWtme"]).id).toBe("y3kurBWtme");
  });

  it("reads --restore and --dry-run", () => {
    const opts = parseArgs(["y3kurBWtme", "--restore", "--dry-run"]);
    expect(opts.restore).toBe(true);
    expect(opts.dryRun).toBe(true);
  });

  it("refuses a mistyped flag instead of running against the remote database", () => {
    // `--dryrun` read as "no flag at all" would send the statement to production.
    expect(() => parseArgs(["y3kurBWtme", "--reason", "r", "--dryrun"])).toThrow();
    expect(() => parseArgs(["y3kurBWtme", "--reason", "r", "--locl"])).toThrow();
  });
});
