/**
 * Postgres Database Layer
 *
 * Stores conversations with their messages as JSONB.
 * Claude Code manages actual session state — we just store the session_id
 * for resumption and a copy of messages for UI display.
 */

import pg from "pg";
import { v4 as uuid } from "uuid";
import type { ThreadContext } from "./thread-context";

const { Pool } = pg;

export interface Message {
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  /**
   * Verified sender of this message at the time of receipt. Set on `user`
   * rows by the messaging layer from the channel's identity resolver. The
   * userId is a team-roster id; history keeps whatever id was current when the
   * row was written, so a later rename renders as the raw id rather than
   * rewriting the past.
   * Omitted on `assistant` rows and on user rows persisted before the
   * identity layer existed (rendered as `[User]` in history).
   */
  sender?:
    | {
        kind: "authenticated";
        userId: string;
        /**
         * The orchestrator agent wrote this on the member's behalf
         * (`message_session`), so history says so rather than putting the
         * words in the member's mouth. See ResolvedIdentity in ./identity.
         */
        via?: "orchestrator";
      }
    | { kind: "guest" };
  /**
   * Set when the message was purged as suspected phishing or prompt injection.
   * `content` is then empty — the original text is kept nowhere — and the
   * message keeps its place in the array so every later message's position
   * (and so its mirror file, `<seq>.md`) stays put. See lib/purge.ts.
   */
  purged?: MessagePurge;
  /**
   * Set on an `assistant` row the session posted *during* a turn with
   * `post_update` — something unexpected, a decision, a PR opened, a blocker —
   * rather than the turn's answer, which is its own row after it. Kept so
   * later turns and the portal see what the channel saw, and labelled as an
   * update so neither mistakes it for an answer. See lib/session-updates.ts.
   */
  update?: true;
}

export type PurgeReason = "phishing" | "prompt-injection" | "other";

export interface MessagePurge {
  at: string;
  reason: PurgeReason;
  /** `agent` when the agent purged it through `purge_content`. */
  by: string;
}

export interface Conversation {
  id: string;
  profile: string | null;
  session_id: string | null;
  /**
   * The trust tier, profile, delivery mode and executor `session_id` ran
   * under, as the `sessionKeyOf` string (lib/live-sessions.ts). Written with
   * the session id and never apart from it.
   *
   * Resuming a session requires this to equal the key of the message asking
   * to: a session a team member started must not be continued for a guest,
   * whose turn would then run with the team's capabilities, secrets and
   * directory. That is the same boundary `SessionKey` draws for injecting into
   * a live session, and it is a security boundary rather than an optimization.
   *
   * Null for a conversation whose last run predates this column, which is
   * refused like a mismatch — an unprovable key proves nothing. See
   * lib/session-resume.ts.
   */
  session_key: string | null;
  /**
   * The executor class this conversation's runs are placed on ("persistent" |
   * "ephemeral"), recorded on the first run. Later turns are pinned to it: the
   * session transcript `--resume` needs lives wherever the first turn ran, so a
   * profile that changes executor must not strand a live conversation. Null for
   * conversations that predate the split.
   */
  executor: string | null;
  /**
   * The git branch a coding session's work lives on, as reported by the run
   * that last touched it.
   *
   * A cloud coding turn runs in a container whose disk does not survive a
   * sleep, while its transcript does — so a resumed turn has an agent that
   * remembers a working tree that is gone, and the recovery is to re-clone and
   * check this branch out. The transcript already "holds" the name in the sense
   * that it was typed there once; this column is the record that doesn't depend
   * on the agent reading its own history correctly. Written from the run result
   * (observed from the work tree, not from what the agent said), and handed
   * back to every later turn. See MAT-164 and
   * `harness/src/executor/worktree.ts`.
   *
   * Null for conversations that aren't coding sessions, and for a session whose
   * first turn hasn't landed yet.
   */
  branch: string | null;
  /**
   * The `owner/name` of the repo a coding session's work is on, recorded when
   * the session is opened.
   *
   * The branch alone is not enough to find a session. Branch names collide
   * across repos — `main`, `fix-the-poller` and anything named after a ticket
   * all do — so a GitHub webhook matching on branch could wake the wrong
   * session, and the code-channel sweep had to brute-force a list of candidate
   * repos to find a branch's PR. `(repo, branch)` is the pair that identifies
   * the work. Matched case-insensitively: GitHub treats an owner and a repo
   * name that way, and the column keeps the case the caller gave so the portal
   * and `list_sessions` show `MatildaAI/matilda` rather than a flattened copy.
   *
   * Null for conversations that aren't coding sessions, and for sessions opened
   * before this was recorded or without naming a repo.
   */
  repo: string | null;
  title: string | null;
  external_id: string | null;
  messages: Message[];
  /**
   * Facts about the task run that created this thread (set on outbound-initiated
   * threads). Replayed to the agent when a reply is handled. Null for
   * inbound-initiated or ad-hoc threads.
   */
  thread_context: ThreadContext | null;
  /**
   * RFC 5322 `Message-ID`s (normalized, bracket-stripped) the agent has seen or
   * sent in this thread. Used by the email channel to tell a direct reply apart
   * from a reply whose parent arrived off our inbox (a side conversation), so
   * quoted history is surfaced only when it carries something new. Empty for
   * non-email threads and for threads predating this tracking.
   */
  seen_channel_ids: string[];
  /**
   * A standing coding session that never auto-closes: a merged pull request
   * doesn't end it and `close_session` refuses it without `force`. Set when the
   * session is registered. See `isPersistentSession` in lib/session-entry.ts.
   */
  persistent: boolean;
  created_at: string;
  updated_at: string;
}

// --- Pool ---

let pool: pg.Pool | null = null;

/**
 * The shared Postgres pool. Exported so sibling modules (e.g. the job-run
 * ledger) run against the same connection pool and the same ensured schema
 * rather than opening their own.
 */
export function getPool(): pg.Pool {
  if (!pool) {
    const connectionString = process.env.POSTGRES_URL;
    if (!connectionString) {
      throw new Error("POSTGRES_URL environment variable is not set");
    }
    pool = new Pool({ connectionString });
  }
  return pool;
}

// --- Schema ---

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id TEXT,
  title TEXT,
  external_id TEXT,
  messages JSONB DEFAULT '[]'::jsonb,
  thread_context JSONB,
  seen_channel_ids TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'external_id'
  ) THEN
    ALTER TABLE conversations ADD COLUMN external_id TEXT;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'profile'
  ) THEN
    ALTER TABLE conversations ADD COLUMN profile TEXT;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'thread_context'
  ) THEN
    ALTER TABLE conversations ADD COLUMN thread_context JSONB;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'seen_channel_ids'
  ) THEN
    ALTER TABLE conversations ADD COLUMN seen_channel_ids TEXT[] NOT NULL DEFAULT '{}';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'executor'
  ) THEN
    ALTER TABLE conversations ADD COLUMN executor TEXT;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'branch'
  ) THEN
    ALTER TABLE conversations ADD COLUMN branch TEXT;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'repo'
  ) THEN
    ALTER TABLE conversations ADD COLUMN repo TEXT;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'session_key'
  ) THEN
    ALTER TABLE conversations ADD COLUMN session_key TEXT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_conversations_updated
  ON conversations(updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_external
  ON conversations(external_id) WHERE external_id IS NOT NULL;
-- Routing moved to session_refs (below); the pair on the row is no longer a key.
DROP INDEX IF EXISTS idx_conversations_repo_branch;

-- A self-closed session's archive, waiting for the closing turn's answer to be
-- delivered into its channel ({ summaryTs?, at }). See lib/session-close.ts.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'pending_archive'
  ) THEN
    ALTER TABLE conversations ADD COLUMN pending_archive JSONB;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_conversations_pending_archive
  ON conversations(external_id) WHERE pending_archive IS NOT NULL;

-- A standing coding session that never auto-closes (lib/session-entry.ts
-- \`isPersistentSession\`): set at registration from open_session's \`persistent\`
-- or a "[DO NOT CLOSE]" title. The UPDATE is the one-time backfill for sessions
-- opened with the marker before this column existed; it runs only in the
-- migration that adds the column. Its pattern mirrors DO_NOT_CLOSE_RE there.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'conversations' AND column_name = 'persistent'
  ) THEN
    ALTER TABLE conversations ADD COLUMN persistent BOOLEAN NOT NULL DEFAULT false;
    UPDATE conversations SET persistent = true
     WHERE title ~* '^([a-z]{2,10}-[0-9]{1,6}( [(]part [0-9]+[)])?: )?[[]do not close[]]';
  END IF;
END $$;

-- Every (repo, branch) a coding session's work is on — the GitHub webhook's
-- routing key. A session may hold several (a follow-up PR in another repo);
-- a pair belongs to at most one session, so a branch is never shared between
-- two candidates. Both sides lowercased, as GitHub compares them. 'source' says
-- how the pair was learned: 'run' (a finished turn's work tree), 'marker' (a
-- pull request carrying the session's marker) or 'backfill'.
CREATE TABLE IF NOT EXISTS session_refs (
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  repo TEXT NOT NULL,
  branch TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_refs_pair
  ON session_refs(lower(repo), lower(branch));
CREATE INDEX IF NOT EXISTS idx_session_refs_conversation
  ON session_refs(conversation_id);
-- One-time cutover from the single (repo, branch) on the row; a no-op once done.
INSERT INTO session_refs (conversation_id, repo, branch, source)
  SELECT id, repo, branch, 'backfill' FROM (
    SELECT DISTINCT ON (lower(repo), lower(branch)) id, repo, branch
      FROM conversations
     WHERE repo IS NOT NULL AND branch IS NOT NULL
       AND external_id ~ '^slack:[^:]+$'
     ORDER BY lower(repo), lower(branch), updated_at DESC
  ) latest
  ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS app_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key VARCHAR(255) NOT NULL UNIQUE,
  value JSONB,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS telegram_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT,
  tg_message_id TEXT NOT NULL,
  content TEXT NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (chat_id, tg_message_id)
);

CREATE INDEX IF NOT EXISTS idx_telegram_messages_chat
  ON telegram_messages(chat_id, timestamp DESC);

-- Durable per-execution ledger for every agent job (inbound message, scheduled,
-- triggered, or portal run). A row is written BEFORE the run launches, carrying
-- the full replay envelope, so a job can be re-run from the portal even if the
-- process that started it dies mid-run. See lib/job-ledger.ts.
CREATE TABLE IF NOT EXISTS job_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- If this run is a replay of an earlier one, the id of that run. SET NULL on
  -- delete so eviction of the original doesn't cascade away the replay history.
  replay_of UUID REFERENCES job_runs(id) ON DELETE SET NULL,
  -- 'inbound' | 'scheduler' | 'trigger' | 'portal'
  source TEXT NOT NULL,
  profile TEXT,
  -- Human-readable one-liner for the Runs list (job description, message preview).
  label TEXT,
  -- 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped'
  status TEXT NOT NULL DEFAULT 'pending',
  -- Only set when status='failed': 'api' | 'agent' | 'orchestration' | 'orphaned' | 'dropped' | 'interrupted'
  failure_class TEXT,
  error TEXT,
  -- Everything needed to re-run this exact job (shape depends on source).
  envelope JSONB NOT NULL,
  -- Orchestrator trace id, so the /api/traces hook stream can renew the lease.
  trace_id TEXT,
  session_id TEXT,
  -- Total tokens (input + output + cache) for the run, from the agent result
  -- usage. Null for runs with no usage (e.g. notify jobs) or that predate this.
  tokens BIGINT,
  -- A run past this instant with a non-terminal status is treated as orphaned
  -- (crashed/hung) and reaped to failed. Renewed by hook activity.
  lease_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'job_runs' AND column_name = 'tokens'
  ) THEN
    ALTER TABLE job_runs ADD COLUMN tokens BIGINT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_job_runs_status ON job_runs(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_runs_trace ON job_runs(trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_job_runs_created ON job_runs(created_at DESC);

-- Audit trail for purge_content. Deliberately never holds the purged text —
-- only where it was, why, and a hash to recognize it by. See lib/purge.ts.
CREATE TABLE IF NOT EXISTS purges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 'message' | 'file'
  kind TEXT NOT NULL,
  conversation_id UUID,
  seq INTEGER,
  -- Workspace-relative path: the mirror file for a message, the file itself otherwise.
  path TEXT NOT NULL,
  reason TEXT NOT NULL,
  note TEXT,
  content_sha256 TEXT,
  trust_tier TEXT NOT NULL,
  trace_id TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_purges_created ON purges(created_at DESC);

-- The team roster: who this install serves. Being on it is what grants the
-- team trust tier. See lib/team.ts, the only writer.
CREATE TABLE IF NOT EXISTS team_members (
  -- Stable id, referenced by conversation history, the portal cookie and the
  -- agent's config/team/<id>.md. Never changes after the row is created.
  id TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  -- Lowercased; the first is the primary. Unique across members, enforced in
  -- lib/team.ts since an index can't reach inside an array.
  emails TEXT[] NOT NULL DEFAULT '{}',
  slack_id TEXT UNIQUE,
  telegram_id TEXT UNIQUE,
  -- Their GitHub login, without the at-sign. What a pull-request review comment
  -- is resolved against; everyone else reviewing is a guest. See
  -- lib/github-handler.ts.
  github_login TEXT UNIQUE,
  is_owner BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_team_members_owner ON team_members(is_owner) WHERE is_owner;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'team_members' AND column_name = 'github_login'
  ) THEN
    ALTER TABLE team_members ADD COLUMN github_login TEXT UNIQUE;
  END IF;
END $$;

-- A check a cloud coding session asked the orchestrator to run for it
-- (request_orchestrator_check). Durable because the request outlives the turn
-- that made it, the container that made it, and possibly this process: its
-- result has to reach the session whatever happens in between. status is
-- 'awaiting_approval' | 'running' | 'finished'; a finished row with no
-- delivered_at is a result still owed to the session. See
-- lib/orchestrator-checks.ts.
CREATE TABLE IF NOT EXISTS orchestrator_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_channel TEXT NOT NULL,
  kind TEXT NOT NULL,
  request JSONB NOT NULL,
  status TEXT NOT NULL,
  approval_channel TEXT,
  approval_ts TEXT,
  decided_by TEXT,
  result TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_orchestrator_checks_owed
  ON orchestrator_checks(created_at) WHERE delivered_at IS NULL;
`;

let schemaEnsured = false;

export async function ensureSchema(): Promise<void> {
  if (schemaEnsured) return;
  await getPool().query(SCHEMA_SQL);
  schemaEnsured = true;
}

// --- Queries ---

export async function createConversation(
  title: string,
  externalId?: string,
  profile?: string,
  threadContext?: ThreadContext
): Promise<Conversation> {
  await ensureSchema();
  const id = uuid();

  // If external_id collides (race between concurrent inbound messages on the
  // same thread), return the existing row instead of throwing.
  const result = await getPool().query(
    `INSERT INTO conversations (id, profile, title, external_id, messages, thread_context)
     VALUES ($1, $2, $3, $4, '[]'::jsonb, $5)
     ON CONFLICT (external_id) WHERE external_id IS NOT NULL DO UPDATE
       SET updated_at = conversations.updated_at
     RETURNING *`,
    [id, profile ?? null, title, externalId ?? null, threadContext ? JSON.stringify(threadContext) : null]
  );
  return rowToConversation(result.rows[0]);
}

/**
 * Register the conversation for a session the harness is opening, as the
 * authority on what it is.
 *
 * `createConversation`'s `ON CONFLICT … DO UPDATE SET updated_at` keeps whatever
 * row is already there, which is right for a thread two inbound messages race
 * on — both are the same conversation and either description of it will do. It
 * is wrong for a session, and that difference cost a session its entire run on
 * 2026-12-08: Slack's origin context block reached the inbound path first, so
 * the row for the new code channel was created from *that message* — titled
 * after the context block, on no profile — and `open_session` adopted it. A
 * conversation with no profile gets no executor, so the session never ran, and
 * nothing said so.
 *
 * `open_session` created the channel moments earlier, so no legitimate earlier
 * conversation for it can exist and there is nothing to preserve: the session's
 * own title and profile are written whether the row is new or not. The guard in
 * ./self-posts is what stops the racing message existing at all; this is what
 * makes the session correct even if one ever does again.
 *
 * Only for a channel the harness just created. An inbound message still uses
 * `createConversation`, where keeping the existing row is the right rule.
 *
 * **Never over a registered session.** "Created moments earlier" stopped being
 * true for a ticket's channel, which Slack's idempotency key hands back while
 * it is still open — and on 2026-12-10 this upsert rewrote a live session's
 * title and repo mid-run. `open_session` now refuses that case before it gets
 * here (`decideExistingCodeChannel` in ./session-entry); the `WHERE` below is
 * the backstop. It lets the update through only over a row whose first
 * message isn't the assistant's seed post (`isRegisteredSession`), i.e. a race
 * artifact, and otherwise writes nothing and throws.
 */
export async function registerSessionConversation(input: {
  externalId: string;
  title: string;
  profile: string;
  /** The `owner/name` the session's work is on, when the brief named one. */
  repo?: string;
  /** A standing session that never auto-closes. See `isPersistentSession`. */
  persistent?: boolean;
}): Promise<Conversation> {
  await ensureSchema();
  const result = await getPool().query(
    `INSERT INTO conversations (id, profile, title, external_id, repo, persistent, messages)
     VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb)
     ON CONFLICT (external_id) WHERE external_id IS NOT NULL DO UPDATE
       SET profile = EXCLUDED.profile,
           title = EXCLUDED.title,
           repo = COALESCE(EXCLUDED.repo, conversations.repo),
           persistent = EXCLUDED.persistent,
           updated_at = now()
       WHERE (conversations.messages -> 0 ->> 'role') IS DISTINCT FROM 'assistant'
     RETURNING *`,
    [uuid(), input.profile, input.title, input.externalId, input.repo ?? null, input.persistent === true]
  );
  if (result.rows.length === 0) {
    throw new Error(
      `${input.externalId} already has a registered session; refusing to overwrite its profile, title or repo`
    );
  }
  return rowToConversation(result.rows[0]);
}

/** A session as routing sees it: the conversation and the repo a pair names. */
export interface SessionRefRow {
  id: string;
  external_id: string | null;
  repo: string;
  /** Whether the session is a standing one (`conversations.persistent`). */
  persistent: boolean;
}

/**
 * Record that a coding session's work is on `(repo, branch)`.
 *
 * The routing key for every GitHub event (./github-handler). A session may hold
 * any number of pairs — the follow-up pull request in a second repo is the
 * reason this is a table and not two columns — but a pair belongs to one
 * session: recording it again moves it, latest writer wins. That is the same
 * rule the single column had (the most recently touched session won), made
 * explicit, and it keeps the lookup from ever having two candidates to guess
 * between.
 *
 * Callers record only what they can attribute: the branch a turn's own work
 * tree ended on, or a pull request carrying the session's own marker.
 */
export async function recordSessionRef(
  conversationId: string,
  repo: string,
  branch: string,
  source: "run" | "marker"
): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `INSERT INTO session_refs (conversation_id, repo, branch, source)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT ((lower(repo)), (lower(branch))) DO UPDATE
       SET conversation_id = EXCLUDED.conversation_id,
           repo = EXCLUDED.repo,
           branch = EXCLUDED.branch,
           source = EXCLUDED.source,
           updated_at = now()`,
    [conversationId, repo, branch, source]
  );
}

/**
 * The repo a code-channel session was opened on (`conversations.repo`), or
 * null when the channel is not a recorded session or its brief named none.
 *
 * Deliberately not its `session_refs`: a `marker` ref is learned from any
 * roster-authored PR carrying the session's marker, and the session opens PRs
 * with the install's own token, so a container could add a repo to that list
 * by opening one. The repo it was opened on is set by the orchestrator when it
 * opens the session, and nothing in the container can change it. See
 * ./orchestrator-checks, which refuses an ops-task for any other repo.
 */
export async function getSessionOpenedRepo(externalId: string): Promise<string | null> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT repo FROM conversations WHERE external_id = $1`,
    [externalId]
  );
  const repo = result.rows[0]?.repo;
  return typeof repo === "string" && repo ? repo : null;
}

/**
 * The code-channel session that owns `(repo, branch)`, or null.
 *
 * Restricted to **code-channel** conversations (the two-segment `slack:C123`
 * shape; see ./session-sweep) because those are the sessions: waking a thread
 * conversation would put review feedback in somebody's DM.
 */
export async function getSessionByRef(
  repo: string,
  branch: string
): Promise<SessionRefRow | null> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT c.id, c.external_id, r.repo, c.persistent
       FROM session_refs r JOIN conversations c ON c.id = r.conversation_id
      WHERE lower(r.repo) = lower($1)
        AND lower(r.branch) = lower($2)
        AND c.external_id ~ '^slack:[^:]+$'
      LIMIT 1`,
    [repo, branch]
  );
  return result.rows[0] ? (result.rows[0] as SessionRefRow) : null;
}

/**
 * Every code-channel session holding `branch` in any repo, newest first: the
 * candidates `findSessionAcrossRenames` asks GitHub about when a repo was
 * renamed after the pair was recorded.
 */
export async function getSessionRefsByBranch(branch: string): Promise<SessionRefRow[]> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT c.id, c.external_id, r.repo, c.persistent
       FROM session_refs r JOIN conversations c ON c.id = r.conversation_id
      WHERE lower(r.branch) = lower($1)
        AND c.external_id ~ '^slack:[^:]+$'
      ORDER BY r.updated_at DESC
      LIMIT 20`,
    [branch]
  );
  return result.rows as SessionRefRow[];
}

/**
 * Re-point a session's pairs from a repo's old name to its current one, once a
 * rename has been seen. Hard cutover: the old name is not kept anywhere.
 */
export async function renameSessionRefRepo(
  conversationId: string,
  oldRepo: string,
  newRepo: string
): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `UPDATE session_refs SET repo = $3, updated_at = now()
      WHERE conversation_id = $1 AND lower(repo) = lower($2)`,
    [conversationId, oldRepo, newRepo]
  );
  await getPool().query(
    `UPDATE conversations SET repo = $3 WHERE id = $1 AND lower(repo) = lower($2)`,
    [conversationId, oldRepo, newRepo]
  );
}

/** A self-closed session's archive, as stored on its conversation. */
export interface PendingArchive {
  summaryTs?: string;
  /** When the session closed itself (ISO). */
  at: string;
}

/**
 * Register a pending archive on the conversation keyed `externalId`. Returns
 * false when there is no such conversation — the caller then has nothing
 * durable to wait on.
 */
export async function setPendingArchive(
  externalId: string,
  entry: PendingArchive
): Promise<boolean> {
  await ensureSchema();
  const result = await getPool().query(
    `UPDATE conversations SET pending_archive = $2::jsonb WHERE external_id = $1`,
    [externalId, JSON.stringify(entry)]
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Take the pending archive off a conversation, atomically: exactly one caller
 * gets it, however many deliveries race to flush the same channel.
 */
export async function takePendingArchive(externalId: string): Promise<PendingArchive | null> {
  await ensureSchema();
  const result = await getPool().query(
    `UPDATE conversations c SET pending_archive = NULL
       FROM (SELECT id, pending_archive FROM conversations
              WHERE external_id = $1 AND pending_archive IS NOT NULL
              FOR UPDATE) old
      WHERE c.id = old.id
      RETURNING old.pending_archive AS entry`,
    [externalId]
  );
  const entry = result.rows[0]?.entry;
  if (!entry) return null;
  return (typeof entry === "string" ? JSON.parse(entry) : entry) as PendingArchive;
}

/** Whether a conversation has an archive waiting. */
export async function hasPendingArchive(externalId: string): Promise<boolean> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT 1 FROM conversations WHERE external_id = $1 AND pending_archive IS NOT NULL`,
    [externalId]
  );
  return result.rows.length > 0;
}

/** Every conversation with an archive waiting, oldest first. */
export async function listPendingArchives(): Promise<
  { externalId: string; entry: PendingArchive }[]
> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT external_id, pending_archive FROM conversations
      WHERE pending_archive IS NOT NULL AND external_id IS NOT NULL
      ORDER BY pending_archive->>'at' ASC`
  );
  return result.rows.map((row) => ({
    externalId: row.external_id as string,
    entry: (typeof row.pending_archive === "string"
      ? JSON.parse(row.pending_archive)
      : row.pending_archive) as PendingArchive,
  }));
}

export async function getConversation(id: string): Promise<Conversation | null> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT * FROM conversations WHERE id = $1`,
    [id]
  );
  if (result.rows.length === 0) return null;
  return rowToConversation(result.rows[0]);
}

export async function getConversationByExternalId(
  externalId: string
): Promise<Conversation | null> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT * FROM conversations WHERE external_id = $1`,
    [externalId]
  );
  if (result.rows.length === 0) return null;
  return rowToConversation(result.rows[0]);
}

export async function listConversations(limit = 20): Promise<Conversation[]> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT * FROM conversations ORDER BY updated_at DESC LIMIT $1`,
    [limit]
  );
  return result.rows.map(rowToConversation);
}

/**
 * Append messages to a conversation. Returns the array position (`seq`) of the
 * first appended message, or null if the conversation doesn't exist.
 *
 * Each appended message is then mirrored to its own file in the agent's
 * workspace for search (lib/conversation-mirror.ts). That happens after the
 * write commits and never fails or delays the caller.
 */
export async function appendMessages(
  conversationId: string,
  newMessages: Message[]
): Promise<number | null> {
  await ensureSchema();
  // Append to the JSONB array and update timestamp
  const result = await getPool().query(
    `UPDATE conversations
     SET messages = messages || $1::jsonb,
         updated_at = now()
     WHERE id = $2
     RETURNING jsonb_array_length(messages) AS len`,
    [JSON.stringify(newMessages), conversationId]
  );
  if (result.rows.length === 0) return null;
  const startSeq = Number(result.rows[0].len) - newMessages.length;

  // Imported lazily: the mirror reads conversations back through this module.
  import("./conversation-mirror")
    .then((m) => m.mirrorAppended(conversationId, startSeq, newMessages.length))
    .catch((err) => console.error(`[DB] Conversation mirror failed for ${conversationId}:`, err));

  return startSeq;
}

/** Every conversation, oldest first (mirror backfill). */
export async function listAllConversations(): Promise<Conversation[]> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT * FROM conversations ORDER BY created_at ASC`
  );
  return result.rows.map(rowToConversation);
}

/**
 * Every code-channel conversation, least recently touched first.
 *
 * A code channel *is* its conversation, keyed on the channel alone
 * (`slack:C123`), while every other Slack conversation is a thread and carries a
 * third segment. That shape is the filter, so the sweep never pages the whole
 * table to throw most of it away. The same test lives in ./session-sweep
 * (`codeChannelFromExternalId`), which is where it is documented and tested;
 * this regex is the SQL that avoids the scan, and the caller applies the real
 * rule to what comes back.
 *
 * Oldest-touched first because the sweep's interest runs that way round: the
 * channel nothing has said anything in for a month is the one that needs
 * closing.
 */
export async function listCodeChannelConversations(): Promise<Conversation[]> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT * FROM conversations
      WHERE external_id ~ '^slack:[^:]+$'
      ORDER BY updated_at ASC`
  );
  return result.rows.map(rowToConversation);
}

export type TombstoneResult =
  | { status: "purged"; original: Message; conversation: Conversation }
  | { status: "already-purged"; conversation: Conversation }
  | { status: "not-found" };

/**
 * Replace one message's content with a tombstone, in place. The original text
 * is returned to the caller (for hashing) and exists nowhere afterwards.
 * Row-locked, so a concurrent append can't shift the position underneath it.
 */
export async function tombstoneMessage(
  conversationId: string,
  seq: number,
  purge: MessagePurge
): Promise<TombstoneResult> {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(`SELECT * FROM conversations WHERE id = $1 FOR UPDATE`, [
      conversationId,
    ]);
    if (found.rows.length === 0) {
      await client.query("ROLLBACK");
      return { status: "not-found" };
    }
    const conversation = rowToConversation(found.rows[0]);
    const original = conversation.messages[seq];
    if (!original) {
      await client.query("ROLLBACK");
      return { status: "not-found" };
    }
    if (original.purged) {
      await client.query("ROLLBACK");
      return { status: "already-purged", conversation };
    }
    const tombstone: Message = { ...original, content: "", purged: purge };
    await client.query(
      `UPDATE conversations SET messages = jsonb_set(messages, $1::text[], $2::jsonb) WHERE id = $3`,
      [[String(seq)], JSON.stringify(tombstone), conversationId]
    );
    await client.query("COMMIT");
    conversation.messages[seq] = tombstone;
    return { status: "purged", original, conversation };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface PurgeRecord {
  kind: "message" | "file";
  conversationId?: string;
  seq?: number;
  path: string;
  reason: PurgeReason;
  note?: string;
  contentSha256?: string;
  trustTier: string;
  traceId?: string;
}

export async function recordPurge(r: PurgeRecord): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `INSERT INTO purges (kind, conversation_id, seq, path, reason, note, content_sha256, trust_tier, trace_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      r.kind,
      r.conversationId ?? null,
      r.seq ?? null,
      r.path,
      r.reason,
      r.note ?? null,
      r.contentSha256 ?? null,
      r.trustTier,
      r.traceId ?? null,
    ]
  );
}

/**
 * Union `ids` into a conversation's `seen_channel_ids` (deduplicated). Blank ids
 * are dropped and a no-op call short-circuits. Idempotent: re-adding a known id
 * changes nothing. Used by the email channel to record the RFC `Message-ID`s of
 * inbound messages and the agent's own replies.
 */
export async function addSeenChannelIds(
  conversationId: string,
  ids: string[]
): Promise<void> {
  const clean = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (clean.length === 0) return;
  await ensureSchema();
  await getPool().query(
    `UPDATE conversations
     SET seen_channel_ids = ARRAY(
           SELECT DISTINCT unnest(COALESCE(seen_channel_ids, '{}') || $1::text[])
         ),
         updated_at = now()
     WHERE id = $2`,
    [clean, conversationId]
  );
}

/**
 * Append an assistant turn to the conversation identified by `externalId`, at
 * the moment a reply is actually delivered. Returns the conversation id (so
 * callers can do channel-specific follow-up like recording seen message-ids), or
 * null if no conversation exists for that key. This is the "history-from-sends"
 * write path shared by every external channel: replayed history stays a faithful
 * copy of what was really sent into the thread.
 */
export async function appendAssistantReply(
  externalId: string,
  content: string
): Promise<string | null> {
  const conversation = await getConversationByExternalId(externalId);
  if (!conversation) return null;
  await appendMessages(conversation.id, [
    { role: "assistant", content, timestamp: new Date().toISOString() },
  ]);
  return conversation.id;
}

/**
 * Pin a conversation to the executor its first run was placed on. Called with
 * the executor the run actually used, so the pin records fact rather than
 * intent.
 */
export async function updateConversationExecutor(
  conversationId: string,
  executor: string
): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `UPDATE conversations SET executor = $1, updated_at = now()
     WHERE id = $2 AND executor IS NULL`,
    [executor, conversationId]
  );
}

/**
 * Record the branch a coding session's work is on.
 *
 * Deliberately **not** write-once, which is where this differs from the
 * executor pin above. The pin is a placement decision that must never move,
 * because a conversation whose transcript is on one machine cannot be served
 * from another. A branch is the opposite: it is a fact about a disk that the
 * next turn is free to change — a session that starts on `main`, names its
 * branch on turn one, and later works on a follow-up branch should leave the
 * record pointing at where the code actually is. So the last run wins.
 *
 * Called with what the run observed in its work tree, so this stores fact
 * rather than intent. See `AgentResult.branch`.
 */
export async function updateConversationBranch(
  conversationId: string,
  branch: string
): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `UPDATE conversations SET branch = $1, updated_at = now() WHERE id = $2`,
    [branch, conversationId]
  );
}

/**
 * Record the session a run left behind, with the key it ran under.
 *
 * One statement, both columns, because a session id whose key is stale or
 * missing is worse than no session id at all: the key is the only thing
 * standing between the next message and a conversation that was never its own.
 * `lib/session-resume.ts` decides what the key is; this refuses to store one
 * without the other.
 */
export async function updateSessionId(
  conversationId: string,
  sessionId: string,
  sessionKey: string
): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `UPDATE conversations
        SET session_id = $1, session_key = $2, updated_at = now()
      WHERE id = $3`,
    [sessionId, sessionKey, conversationId]
  );
}

// --- Settings ---

export async function getSetting<T = unknown>(key: string): Promise<T | null> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT value FROM app_settings WHERE key = $1`,
    [key]
  );
  if (result.rows.length === 0) return null;
  return result.rows[0].value as T;
}

export async function setSetting<T = unknown>(key: string, value: T): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `INSERT INTO app_settings (id, key, value)
     VALUES (gen_random_uuid(), $1, $2)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`,
    [key, JSON.stringify(value)]
  );
}

export async function deleteSetting(key: string): Promise<boolean> {
  await ensureSchema();
  const result = await getPool().query(
    `DELETE FROM app_settings WHERE key = $1`,
    [key]
  );
  return (result.rowCount ?? 0) > 0;
}

// --- Telegram Messages ---

export interface TelegramMessageRecord {
  id: string;
  chat_id: string;
  sender_id: string;
  sender_name: string | null;
  tg_message_id: string;
  content: string;
  timestamp: string;
}

export async function storeTelegramMessage(
  chatId: string,
  senderId: string,
  senderName: string | null,
  tgMessageId: string,
  content: string,
  timestamp: Date
): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `INSERT INTO telegram_messages (chat_id, sender_id, sender_name, tg_message_id, content, timestamp)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (chat_id, tg_message_id) DO NOTHING`,
    [chatId, senderId, senderName, tgMessageId, content, timestamp]
  );
}

export async function getRecentTelegramMessages(
  chatId: string,
  limit = 20
): Promise<TelegramMessageRecord[]> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT * FROM telegram_messages
     WHERE chat_id = $1
     ORDER BY timestamp DESC
     LIMIT $2`,
    [chatId, limit]
  );
  // Reverse so oldest is first (chronological order)
  return result.rows.map(rowToTelegramMessage).reverse();
}

// --- Helpers ---

function rowToTelegramMessage(row: Record<string, unknown>): TelegramMessageRecord {
  return {
    id: row.id as string,
    chat_id: row.chat_id as string,
    sender_id: row.sender_id as string,
    sender_name: (row.sender_name as string | null) ?? null,
    tg_message_id: row.tg_message_id as string,
    content: row.content as string,
    timestamp: (row.timestamp as Date).toISOString(),
  };
}

function rowToConversation(row: Record<string, unknown>): Conversation {
  return {
    id: row.id as string,
    profile: (row.profile as string | null) ?? null,
    session_id: row.session_id as string | null,
    session_key: (row.session_key as string | null) ?? null,
    executor: (row.executor as string | null) ?? null,
    branch: (row.branch as string | null) ?? null,
    repo: (row.repo as string | null) ?? null,
    title: row.title as string | null,
    external_id: (row.external_id as string | null) ?? null,
    messages: (typeof row.messages === "string"
      ? JSON.parse(row.messages)
      : row.messages) as Message[],
    thread_context: (row.thread_context == null
      ? null
      : typeof row.thread_context === "string"
        ? JSON.parse(row.thread_context)
        : row.thread_context) as ThreadContext | null,
    seen_channel_ids: (row.seen_channel_ids as string[] | null) ?? [],
    persistent: row.persistent === true,
    created_at: (row.created_at as Date).toISOString(),
    updated_at: (row.updated_at as Date).toISOString(),
  };
}

// --- Orchestrator checks (see lib/orchestrator-checks.ts) ---

export interface OrchestratorCheckRow {
  id: string;
  session_channel: string;
  kind: string;
  request: Record<string, unknown>;
  status: "awaiting_approval" | "running" | "finished";
  approval_channel: string | null;
  approval_ts: string | null;
  decided_by: string | null;
  result: string | null;
  delivered_at: string | null;
  created_at: string;
}

function checkRow(row: Record<string, unknown> | undefined): OrchestratorCheckRow | null {
  if (!row) return null;
  return {
    ...(row as unknown as OrchestratorCheckRow),
    request: (typeof row.request === "string" ? JSON.parse(row.request) : row.request) as Record<
      string,
      unknown
    >,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    delivered_at:
      row.delivered_at instanceof Date ? row.delivered_at.toISOString() : (row.delivered_at as string | null),
  };
}

export async function insertOrchestratorCheck(input: {
  sessionChannel: string;
  kind: string;
  request: Record<string, unknown>;
  status: OrchestratorCheckRow["status"];
}): Promise<OrchestratorCheckRow> {
  await ensureSchema();
  const result = await getPool().query(
    `INSERT INTO orchestrator_checks (session_channel, kind, request, status)
     VALUES ($1, $2, $3::jsonb, $4) RETURNING *`,
    [input.sessionChannel, input.kind, JSON.stringify(input.request), input.status]
  );
  return checkRow(result.rows[0]) as OrchestratorCheckRow;
}

export async function getOrchestratorCheck(id: string): Promise<OrchestratorCheckRow | null> {
  await ensureSchema();
  const result = await getPool().query(`SELECT * FROM orchestrator_checks WHERE id::text = $1`, [id]);
  return checkRow(result.rows[0]);
}

export async function setOrchestratorCheckApproval(
  id: string,
  channel: string,
  ts: string
): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `UPDATE orchestrator_checks SET approval_channel = $2, approval_ts = $3, updated_at = now()
      WHERE id::text = $1`,
    [id, channel, ts]
  );
}

/**
 * Settle an approval, atomically: exactly one decision wins however many
 * clicks race. Returns null when the check was not awaiting one.
 */
export async function decideOrchestratorCheck(
  id: string,
  decision: { status: "running" | "finished"; decidedBy: string; result?: string }
): Promise<OrchestratorCheckRow | null> {
  await ensureSchema();
  const result = await getPool().query(
    `UPDATE orchestrator_checks
        SET status = $2, decided_by = $3, result = COALESCE($4, result), updated_at = now()
      WHERE id::text = $1 AND status = 'awaiting_approval'
      RETURNING *`,
    [id, decision.status, decision.decidedBy, decision.result ?? null]
  );
  return checkRow(result.rows[0]);
}

export async function finishOrchestratorCheck(id: string, resultText: string): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `UPDATE orchestrator_checks SET status = 'finished', result = $2, updated_at = now()
      WHERE id::text = $1`,
    [id, resultText]
  );
}

export async function markOrchestratorCheckDelivered(id: string): Promise<void> {
  await ensureSchema();
  await getPool().query(
    `UPDATE orchestrator_checks SET delivered_at = now(), updated_at = now() WHERE id::text = $1`,
    [id]
  );
}

/** Every check whose result is still owed to its session, oldest first. */
export async function listOwedOrchestratorChecks(): Promise<OrchestratorCheckRow[]> {
  await ensureSchema();
  const result = await getPool().query(
    `SELECT * FROM orchestrator_checks
      WHERE delivered_at IS NULL AND status IN ('running', 'finished')
      ORDER BY created_at ASC`
  );
  return result.rows.map((r) => checkRow(r) as OrchestratorCheckRow);
}
