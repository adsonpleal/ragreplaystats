-- D1 schema for the replay metadata that used to live in Firestore.
--
-- Apply:  wrangler d1 execute ragnarecap --remote --file=schema.sql
--   (drop --remote to seed the local dev database)
--
-- SHAPE CHANGE FROM FIRESTORE. The old model was one document per replay with the
-- summary fields plus an `mvpRecords` array denormalized inside it. Here
-- mvp_records is a real table.
--
-- AGGREGATION IS STILL CLIENT-SIDE, deliberately, and this comment previously
-- claimed otherwise. GET /api/replays returns the whole collection and
-- src/features/leaderboard/leaderboardData.ts does the filtering and top-N in
-- the browser, exactly as it did on Firestore. That is not just laziness:
-- collectMvpOptions and anyClasslessRecord genuinely need the full record set,
-- so a GROUP BY is not a straight swap for what the leaderboard renders.
--
-- The cost is real and worth knowing before this grows: one cache miss reads
-- every row of both tables (~6,375 at 991 replays). The Worker leans on a long
-- edge TTL to keep that off D1's free row-read budget. If the collection keeps
-- growing, the fix is a paginated list plus a dedicated /api/leaderboard doing
-- the GROUP BY server-side — at which point the indexes for it can be added
-- alongside the query that needs them, rather than ahead of it.
--
-- The replay bytes are NOT here. They live in R2 under the object key `<id>.rrf`,
-- which is what lifted the 1 MB ceiling — that limit was Firestore's hard
-- per-document size cap, never a policy we chose.

CREATE TABLE IF NOT EXISTS replays (
  id               TEXT PRIMARY KEY,
  file_name        TEXT NOT NULL,
  -- epoch millis (UTC). SQLite has no date type; millis keep the client's
  -- existing Date handling and sort correctly as integers.
  uploaded_at      INTEGER NOT NULL,
  recorded_at      INTEGER,
  player           TEXT,
  map              TEXT,
  duration_ms      INTEGER,
  total_damage     INTEGER,
  avg_dps          INTEGER,
  damage_events    INTEGER,
  kills            INTEGER,
  entities_seen    INTEGER,
  handled_packets  INTEGER,
  packet_count     INTEGER,
  -- Size of the R2 object, so the list can show it without a HEAD to R2.
  byte_size        INTEGER NOT NULL
);

-- The recent list is uploaded_at DESC; the id tiebreaker keeps paging stable
-- across rows sharing a millisecond, same reason the Firestore query carried a
-- __name__ tiebreaker.
CREATE INDEX IF NOT EXISTS idx_replays_uploaded_at
  ON replays (uploaded_at DESC, id DESC);

-- One row per (replay, player, MVP species). Was the `mvpRecords` array.
CREATE TABLE IF NOT EXISTS mvp_records (
  replay_id       TEXT NOT NULL REFERENCES replays(id) ON DELETE CASCADE,
  view            INTEGER NOT NULL,
  name            TEXT NOT NULL,
  player_aid      INTEGER NOT NULL,
  player_name     TEXT NOT NULL,
  class           TEXT NOT NULL DEFAULT '',
  total_damage    INTEGER NOT NULL,
  highest_hit     INTEGER NOT NULL,
  combat_span_ms  INTEGER NOT NULL,
  dps             INTEGER NOT NULL,
  PRIMARY KEY (replay_id, player_aid, view)
);

-- Leaderboard moderation. A replay named here with no `restored_at` is withheld
-- from GET /api/replays — the single query behind both the recent-replays list
-- and the MVP leaderboard — so one row takes an upload off every public surface
-- that enumerates replays. Nothing is deleted: the .rrf stays in R2 and a share
-- link to it keeps working, because hiding a bogus entry and taking a file down
-- are different decisions and only the first one is automatable.
--
-- WHY A TABLE AND NOT A `hidden` COLUMN. The hide has to say who did it and
-- why, and undoing it must not erase that it happened. A flag on `replays` gets
-- cleared on restore and leaves nothing behind; here the row survives the
-- reversal and `restored_at` dates it. It keeps the CURRENT cycle, not a
-- history: hiding a replay that was restored overwrites the earlier reason, and
-- deleting the replay row takes this one with it (see the cascade below). Both
-- are fine for what this is — the record that survives is the one covering the
-- state the leaderboard is in.
--
-- WHY NO HTTP ROUTE. The Worker never writes this table: it has no route that
-- does, and handleUpload only inserts into `replays` / `mvp_records`. Getting a
-- row in here takes a D1 write, which takes Cloudflare account credentials for
-- the `ragnarecap` database — the same key that can deploy the site. A public
-- endpoint that removes leaderboard rows would be a worse bug than the one this
-- exists to fix.
--
-- APPLY THIS FILE BEFORE DEPLOYING THE WORKER THAT READS IT. handleList falls
-- back to an unfiltered list when the table is absent rather than 500ing the
-- homepage, but until the table exists nothing can be hidden.
--
-- Write it with tools/hide-replay.mjs rather than by hand — it shape-checks the
-- id, refuses an empty reason and escapes the quotes in one somebody typed:
--   node tools/hide-replay.mjs <id> --reason "<why>" --by <who>
--   node tools/hide-replay.mjs <id> --restore
-- Add --dry-run to either to print the exact statement without running it; that
-- is also the honest copy of the SQL, which is why none is transcribed here.
CREATE TABLE IF NOT EXISTS hidden_replays (
  -- NOT NULL matters more than it looks: SQLite allows NULL in a TEXT primary
  -- key, and one NULL here makes the Worker's `id NOT IN (SELECT replay_id …)`
  -- answer UNKNOWN for every row — i.e. an empty site. The foreign key is the
  -- other half of that guard: it refuses a replay id that doesn't exist, so a
  -- typo fails loudly instead of hiding nothing.
  replay_id    TEXT PRIMARY KEY NOT NULL REFERENCES replays(id) ON DELETE CASCADE,
  -- epoch millis (UTC), like every other timestamp in this file.
  hidden_at    INTEGER NOT NULL,
  -- Who asked for it. Free text rather than a user id: there are no accounts
  -- here, so the honest trace is a name typed by whoever ran the command.
  hidden_by    TEXT NOT NULL,
  -- Required, and the command refuses an empty one: a hide nobody can explain
  -- later is a hide nobody can confidently undo.
  reason       TEXT NOT NULL,
  -- Set to lift the hide while keeping the record that it happened. NULL means
  -- the replay is hidden right now.
  restored_at  INTEGER
);
