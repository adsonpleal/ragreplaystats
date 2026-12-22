#!/usr/bin/env node
// Take a replay off the public lists, or put it back.
//
// A replay named in the `hidden_replays` table (see schema.sql) is withheld from
// GET /api/replays, which is the only query behind both "Replays recentes" and
// the MVP leaderboard — so hiding one row removes every leaderboard entry that
// upload produced. Nothing is deleted: the .rrf stays in R2, a share link to it
// keeps working, and `--restore` puts the replay back without losing the record
// that it was hidden.
//
// There is no HTTP route for this and there should not be one. The only way to
// write the table is a D1 write, which means Cloudflare credentials for the
// `ragnarecap` database — the same key that deploys the site.
//
// Usage:
//   node tools/hide-replay.mjs <replayId> --reason "<why>" [--by <who>]
//   node tools/hide-replay.mjs <replayId> --restore
//
//   --by <who>    name recorded as the author of the hide (default "operator")
//   --local       run against the local dev database instead of --remote
//   --dry-run     print the SQL and exit without touching any database

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";

/** Same shape the Worker's /api/replays/:id route accepts. */
const REPLAY_ID_RE = /^[A-Za-z0-9]{1,32}$/;

const DATABASE = "ragnarecap";

/**
 * The only value in either statement that is not quoted as a literal, so it is
 * the only one that could reshape the SQL. Checked in both builders rather than
 * once at the call site: they are exported and the tests call them directly.
 */
function assertReplayId(id) {
  if (!REPLAY_ID_RE.test(String(id ?? ""))) throw new Error(`Invalid replay id: ${id}`);
}

/**
 * Quote a value as a SQLite string literal.
 *
 * The reason is free text typed by a person and lands in a statement we build
 * by hand — `wrangler d1 execute` takes a whole command, not bound parameters —
 * so doubling the quotes is what keeps an apostrophe in "réplica do Cueca89's
 * teste" from ending the literal. Nothing else in the statement comes from
 * input: the id is matched against REPLAY_ID_RE first.
 */
export function quote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Statement that hides `id`, or refreshes an existing hide.
 *
 * Upsert rather than a plain insert so re-hiding a replay that was restored
 * earlier works and overwrites the stale reason, instead of failing on the
 * primary key and leaving the old row — which still says `restored_at`, i.e.
 * visible.
 */
export function hideSql(id, { by, reason, at }) {
  assertReplayId(id);
  if (!reason || !String(reason).trim()) throw new Error("A reason is required.");
  if (!by || !String(by).trim()) throw new Error("A --by name is required.");
  return (
    `INSERT INTO hidden_replays (replay_id, hidden_at, hidden_by, reason) ` +
    `VALUES (${quote(id)}, ${Number(at)}, ${quote(by)}, ${quote(reason)}) ` +
    `ON CONFLICT(replay_id) DO UPDATE SET hidden_at = excluded.hidden_at, ` +
    `hidden_by = excluded.hidden_by, reason = excluded.reason, restored_at = NULL;`
  );
}

/**
 * Statement that lifts the hide on `id`, keeping the row as the record of it.
 *
 * Scoped to rows that are currently hidden so running it twice doesn't rewrite
 * the date of a reversal that already happened.
 */
export function restoreSql(id, { at }) {
  assertReplayId(id);
  return (
    `UPDATE hidden_replays SET restored_at = ${Number(at)} ` +
    `WHERE replay_id = ${quote(id)} AND restored_at IS NULL;`
  );
}

/** The wrangler argv for a statement. */
export function wranglerArgs(sql, { local = false } = {}) {
  return ["d1", "execute", DATABASE, local ? "--local" : "--remote", "--command", sql];
}

/**
 * Path to wrangler's own entry script.
 *
 * We spawn `node <that>` instead of `npx wrangler`, with no shell, so the SQL
 * reaches the process as one argv element. `npx` on Windows is a `.cmd`, which
 * Node refuses to spawn without `shell: true` — and a shell is exactly what
 * would reinterpret the quotes and `&` in a reason somebody typed. The package
 * only exports its package.json, so resolve that and step across to bin/.
 */
function wranglerBin() {
  const pkg = createRequire(import.meta.url).resolve("wrangler/package.json");
  return join(dirname(pkg), "bin", "wrangler.js");
}

/**
 * Command line -> options.
 *
 * node:util's parser rather than a hand-rolled one, mainly for `strict`: it
 * throws on a flag this script doesn't define, so a mistyped `--dryrun` or
 * `--locl` is refused instead of silently reading as "no flag at all" — which
 * would send the statement straight to the remote database.
 */
export function parseArgs(argv) {
  const { values, positionals } = parseNodeArgs({
    args: argv,
    allowPositionals: true,
    options: {
      reason: { type: "string" },
      by: { type: "string", default: "operator" },
      restore: { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });
  return {
    id: positionals[0],
    reason: values.reason,
    by: values.by,
    restore: values.restore,
    local: values.local,
    dryRun: values["dry-run"],
  };
}

const USAGE = `Usage:
  node tools/hide-replay.mjs <replayId> --reason "<why>" [--by <who>] [--local] [--dry-run]
  node tools/hide-replay.mjs <replayId> --restore [--local] [--dry-run]`;

/** Exits 2 with the usage text on anything the caller typed wrong. */
function refuse(message) {
  console.error(message ? `${message}\n\n${USAGE}` : USAGE);
  process.exit(2);
}

async function main(argv) {
  const at = Date.now();
  let opts;
  let sql;
  try {
    opts = parseArgs(argv);
    if (!opts.id) refuse();
    sql = opts.restore ? restoreSql(opts.id, { at }) : hideSql(opts.id, { ...opts, at });
  } catch (err) {
    refuse(err.message);
  }

  console.log(sql);
  if (opts.dryRun) return;

  const run = spawnSync(process.execPath, [wranglerBin(), ...wranglerArgs(sql, opts)], {
    stdio: "inherit",
  });
  if (run.status !== 0) process.exit(run.status ?? 1);

  // The list response carries s-maxage=300 (see handleList), so an edge PoP can
  // keep serving the old set for up to five minutes. Nothing to purge — just
  // don't read a stale leaderboard as a failed hide.
  console.log(
    `\n${opts.restore ? "Restored" : "Hid"} ${opts.id}. ` +
      "Public lists catch up within ~5 minutes (edge cache).",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
