import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HUMAN_ATTENTION } from "bb-initiative-rollup/index.ts";
import { deliverAnswer, deliveryView, dropPending, PENDING_MAX_AGE_MS, readDelivery, readPending, saveDelivery, savePending, type DeliveryContext, type PendingAnswer } from "./delivery.ts";
import { DEFAULT_FILTERS, detailTag, rpcContract, tags, type CloseKind, type Coordinator, type Tab, type TaskDetail, type TaskFilters, type TaskView, type ThreadInitiative, type ThreadNames, type UnavailablePart, type WriteResult } from "./contract.ts";
import { inheritedKataEnv, WriteScopes } from "./scope.ts";
import { ACTOR_MISMATCH, certainlyNotWritten, isIdempotencyMismatch, KataClient, KataConnections, KataError, MAX_BODY, type KataCloseRow, type KataDigest, type KataIssue, type KataProject, type KataShow } from "./kata.ts";
import { allTasks, answerIdOf, buildInitiatives, classifyThread, decisionGroups, detailLinks, detailThreadIds, initiativesByThread, initiativeThreads, isDecision, issueActivity, ItemBuilder, namesOf, parseDecision, showIssue, tabCounts, tabItems, THREAD_ID, threadIdsIn, threadRows, viewThreadIds, type ThreadRow, type ViewData } from "./model.ts";
import { missingDecisionSettings, missingInitiativeSettings, missingSettings, parseConfig, settingsDescriptors, writesEnabled, type Config } from "./settings.ts";

export { timing } from "./delivery.ts";

/** The least time one view read may take; three kata timeouts when that is longer. */
const RUN_DEADLINE_MS = 30_000;
const DETAIL_LIMIT = 50;
/**
 * Closed items read per project for Recent. Kata cannot filter or sort by close time, so Recent
 * reads every closed item and dates each by its close; past this cap the list counts as cut off.
 */
const RECENT_ROWS = 2000;
/** Decision cards read (open and closed); past this the list counts as cut off. */
const DECISION_ROWS = 2000;
/** Issues read per project for By initiative and All tasks (open and closed); past this the project counts as cut off. */
const WORK_ROWS = 2000;
/**
 * The shape of the stored last good copies. Bump it whenever a dataset's value changes shape:
 * copies stored under another version are never read, so an outage cannot surface an old shape.
 */
const SNAPSHOT_VERSION = 5;

type Failure = { kind: KataError["kind"]; message: string };
/** A dataset as a view sees it: the value, or the last good one marked stale, or only the error. */
type Loaded<T> = { value: T | null; fetchedAt: number | null; state: "ok" | "stale" | "error"; error: Failure | null; partial: boolean };
type Stored<T> = { scope: string; value: T; fetchedAt: number };

type Open = { issues: KataIssue[]; truncated: boolean };
type Ready = { issues: KataIssue[]; truncated: boolean };
/** Decision cards: every open one, and the ones closed in the recent window. */
type Decisions = { issues: KataIssue[]; truncated: boolean };
/**
 * Every issue in every project, open and closed, for By initiative: initiatives, their work and
 * its links can sit in any project. `failed` and `cut` name the projects read in part or not at all.
 */
type Work = {
  issues: KataIssue[]; failed: string[]; cut: string[]; truncated: boolean;
  /** The project list Work read from: when it was read, and the error when it was a stale copy. */
  projects: { fetchedAt: number | null; error: Failure | null };
};
type Recent = {
  issues: KataIssue[]; closes: [string, KataCloseRow][]; truncated: boolean; auditFailed: string[];
  /** Closed items with no usable close time in Kata or its audit, possibly in the window; left out. */
  undated: number;
  /** Items with a close event in the window that the closed list missed and that could not be read. */
  unread: string[];
  /** The project list Recent read from: when it was read, and the error when it was a stale copy. */
  projects: { fetchedAt: number | null; error: Failure | null };
};

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
/** Everything that changes what Kata returns or how it is filtered; keys the caches. Hashed, as it includes the token; never leaves the server. */
const kataScope = (config: Config) => hash({ ...config, kata: { ...config.kata, timeoutMs: 0 }, cacheMs: 0, writeActor: "" });
/**
 * The settings that decide where, as whom and on what a write lands, with the KATA_* environment
 * kata inherits (an in-process token change issues a new scope too). Compared in memory only.
 */
const writeSettings = (config: Config) => JSON.stringify([config.kata.server, config.kata.authToken, config.kata.env, config.kata.executable,
  config.writeActor, writesEnabled(config), config.attentionKey, config.attentionValues, config.attentionMessageKey, inheritedKataEnv()]);

/**
 * One read: the settings and the generation they were read in, captured together, a signal that
 * aborts when the settings change or the plugin unloads, and one kata client, so a Kata that is
 * down is waited for once per read.
 */
type Run = { config: Config; generation: number; signal: AbortSignal; kata: KataClient; parts?: number };

/** A run whose settings changed before it finished; its caller reads again. */
class Superseded extends Error {
  constructor() {
    super("The settings kept changing while reading; try again.");
    this.name = "Superseded";
  }
}

const failureOf = (error: unknown): Failure => error instanceof KataError ? { kind: error.kind, message: error.message }
  : { kind: "failed", message: error instanceof Error ? error.message : String(error) };
/** Strip issue bodies from list rows; lists never show them and they would bloat the stored copies. */
const lean = (issues: KataIssue[]) => issues.map(issue => ({ ...issue, body: null }));

/**
 * Share one in-flight load between concurrent callers and keep its result for `ttl` ms. Values
 * are kept with the scope of the settings they were read with, and a different scope is a miss.
 * A forced read never joins a non-forced load: it waits for it and starts its own. Only a run
 * that is still current fills the cache, and never over what a load started after it cached, or
 * once `clear` ran after it started. `onExpire` runs when a cached value's time is up, so an open
 * page reads it again. (Copied from mission-control@c265041.)
 */
function cachedLoader<T>(options: {
  load: (force: boolean, run: Run) => Promise<T>;
  scopeOf: (config: Config) => string;
  isCurrent: (run: Run) => boolean;
  onExpire?: () => void;
}) {
  let cached: { value: T; at: number; scope: string } | null = null;
  let inflight: { promise: Promise<T>; forced: boolean; scope: string } | null = null;
  let expiry: NodeJS.Timeout | undefined;
  /** Loads started so far, and the start number of the newest load the cache may hold or held. */
  let started = 0, written = 0;
  const start = (force: boolean, run: Run, ttl: number, after?: Promise<unknown>) => {
    const scope = options.scopeOf(run.config);
    const order = ++started;
    const promise: Promise<T> = (after ? after.catch(() => {}).then(() => options.load(force, run)) : options.load(force, run))
      .then(value => {
        if (options.isCurrent(run) && order > written) {
          written = order;
          cached = { value, at: Date.now(), scope };
          clearTimeout(expiry);
          if (options.onExpire) (expiry = setTimeout(options.onExpire, ttl)).unref?.();
        }
        return value;
      })
      .finally(() => { if (inflight?.promise === promise) inflight = null; });
    inflight = { promise, forced: force, scope };
    return promise;
  };
  return {
    currentFor(config: Config) { return cached?.scope === options.scopeOf(config) ? cached.value : null; },
    clear() { cached = null; inflight = null; written = started; clearTimeout(expiry); },
    dispose() { clearTimeout(expiry); },
    get(run: Run, ttl: number, force: boolean): Promise<T> {
      const scope = options.scopeOf(run.config);
      if (!force && cached?.scope === scope && Date.now() - cached.at < ttl) return Promise.resolve(cached.value);
      const joinable = inflight?.scope === scope ? inflight : null;
      if (joinable && (joinable.forced || !force)) return joinable.promise;
      return start(force, run, ttl, joinable?.promise);
    },
  };
}

/**
 * Whether KATA_AUTHOR is already set where the plugin can see it: BB's global and project environment
 * variables (names only), and the server's own environment, which speaks only for the primary host. A
 * thread id there leaked from the agent session that started BB, so it is not a choice to keep.
 */
async function hasExplicitKataAuthor(bb: BbPluginApi, projectId: string | null, hostId: string): Promise<boolean> {
  const inherited = process.env.KATA_AUTHOR;
  if (inherited && !THREAD_ID.test(inherited) && (await bb.sdk.system.config()).primaryHostId === hostId) return true;
  const { variables, inheritedVariables } = projectId
    ? await bb.sdk.projects.machineEnvironment({ projectId })
    : { ...await bb.sdk.system.machineEnvironment(), inheritedVariables: [] };
  return [...variables, ...inheritedVariables].some(({ name }) => name === "KATA_AUTHOR");
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define(settingsDescriptors);
  const lifetime = new AbortController();
  const readConfig = async () => parseConfig(await settings.get());
  const kataConnections = new KataConnections();
  const invalidate = (list: string[]) => { if (!lifetime.signal.aborted) bb.rpc.experimental_invalidate(list); };
  /** The write scope (see scope.ts) and what a write under it does: the actor and the attention keys. */
  const scopes = new WriteScopes();
  const scopeFor = (config: Config) => writesEnabled(config) ? scopes.scopeFor(writeSettings(config)).nonce : null;
  /**
   * The token's identity as Kata last reported it, for display (null: the token has none, so Kata
   * records `--as`). Kept for one cache period under one scope, asked again on a refresh, and
   * forgotten when a write is recorded as someone else. Each write launch checks it again itself.
   * Status reads run in parallel, so a read never replaces what a read started after it kept, nor
   * keeps anything once it was forgotten after the read started.
   */
  let identity: { scope: string; tokenActor: string | null; at: number } | null = null;
  /** Status reads started so far, and the start number of the newest one `identity` may hold or held. */
  let identityStarted = 0, identityWritten = 0;
  const forgetIdentity = () => { identity = null; identityWritten = identityStarted; };
  type WriterState = Pick<TaskDetail, "writer" | "writesOff">;
  /**
   * Who a write would be recorded as, and on what. Writes post as `writeActor`. When the Kata
   * token carries an identity, Kata records writes as that actor whatever `--as` says, so writes
   * are on only when it is `writeActor`; otherwise they are off, naming both. When Kata cannot
   * tell, writes are off too: the page never claims an actor Kata may not use.
   */
  async function writerState(config: Config, kata: KataClient, ref: string, refresh = false, signal?: AbortSignal): Promise<WriterState> {
    if (!writesEnabled(config)) return { writer: null, writesOff: null };
    const { nonce, issue } = scopes.scopeFor(writeSettings(config));
    let tokenActor: string | null;
    if (!refresh && identity?.scope === nonce && Date.now() - identity.at < config.cacheMs) tokenActor = identity.tokenActor;
    else {
      const order = ++identityStarted;
      try { tokenActor = await kata.tokenActor(ref, signal); } catch (error) {
        return { writer: null, writesOff: `Writes are off: Kata did not say which actor they would be recorded as (${failureOf(error).message}).` };
      }
      if (order > identityWritten) {
        identityWritten = order;
        identity = { scope: nonce, tokenActor, at: Date.now() };
      }
    }
    if (tokenActor !== null && tokenActor !== config.writeActor) {
      return { writer: null, writesOff: `Writes are off: writeActor is ${config.writeActor}, but Kata records writes with this token as ${tokenActor}. Set writeActor to ${tokenActor}, or use a token for ${config.writeActor}.` };
    }
    return {
      writer: { scope: nonce, actor: config.writeActor, actorFrom: tokenActor ? "token" : "setting", attentionKey: config.attentionKey, attentionMessageKey: config.attentionMessageKey || null, issue },
      writesOff: null,
    };
  }
  /** Derive the initial key. A verified unanswered decision retry reuses its original key. */
  const idempotencyKey = (nonce: string, requestId: string) => createHash("sha256").update(`${nonce}:${requestId}`).digest("hex").slice(0, 40);

  /** Bumped on every settings change; a run from an older generation never stores or changes shared state. */
  let settingsGeneration = 0;
  /** Aborted on every settings change, so the old settings' queued and running Kata reads stop. */
  let generationAbort = new AbortController();
  const startRun = async (): Promise<Run> => {
    const generation = settingsGeneration;
    const signal = AbortSignal.any([lifetime.signal, generationAbort.signal]);
    const config = await readConfig();
    return { config, generation, signal, kata: new KataClient(config, kataConnections) };
  };
  const isCurrent = (run: Run) => run.generation === settingsGeneration && !lifetime.signal.aborted;
  /** Call after every await before starting work or changing shared state. */
  const ensureCurrent = (run: Run) => { if (!isCurrent(run)) throw new Superseded(); };
  /** Run `read` with fresh settings until no settings change lands while it runs. */
  async function withRun<T>(read: (run: Run) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await read(await startRun());
      } catch (error) {
        if (!(error instanceof Superseded) || attempt >= 3 || lifetime.signal.aborted) throw error;
      }
    }
  }
  /**
   * The read's deadline, so a slow Kata cannot hold a view for minutes. A view's parts load
   * together and share Kata's queue, so each gets the time of them all, as when they loaded in turn.
   */
  const deadline = (run: Run) => AbortSignal.any([run.signal, AbortSignal.timeout(Math.max(RUN_DEADLINE_MS, run.config.kata.timeoutMs * 3) * (run.parts ?? 1))]);

  /**
   * Storage writes run one at a time, and each decides when it starts whether it still applies
   * (`value` returns undefined when not), so an older write never lands after a newer one.
   */
  let writes: Promise<void> = Promise.resolve();
  const persist = (key: string, value: () => unknown) => (writes = writes.then(async () => {
    const current = value();
    if (current !== undefined) await bb.storage.kv.set(key, current).catch(() => {});
  }));

  /**
   * A dataset: one Kata read, cached for the TTL under the settings scope, with its last
   * complete copy kept in storage. A failed read returns that copy marked stale, never nothing.
   */
  function dataset<T>(name: string, read: (run: Run, signal: AbortSignal, force: boolean) => Promise<{ value: T; complete: boolean }>) {
    const key = `last:${name}:v${SNAPSHOT_VERSION}`;
    let lastGood: Stored<T> | null | undefined;
    /** Loads begun so far, and the one whose complete copy `lastGood` holds: an older one never replaces it. */
    let begun = 0, saved = 0;
    async function readLastGood(scope: string): Promise<Stored<T> | null> {
      if (lastGood === undefined) {
        const stored = await bb.storage.kv.get<Stored<T>>(key).catch(() => null) ?? null;
        lastGood ??= stored;
      }
      return lastGood?.scope === scope ? lastGood : null;
    }
    const loader = cachedLoader<Loaded<T>>({
      load: async (force, run) => {
        const scope = kataScope(run.config);
        const order = ++begun;
        try {
          const { value, complete } = await read(run, deadline(run), force);
          ensureCurrent(run);
          const fetchedAt = Date.now();
          if (complete && order > saved) {
            const record = { scope, value, fetchedAt };
            saved = order;
            lastGood = record;
            await persist(key, () => isCurrent(run) && saved === order ? record : undefined);
          }
          return { value, fetchedAt, state: "ok", error: null, partial: !complete };
        } catch (error) {
          if (error instanceof Superseded) throw error;
          if (!isCurrent(run)) throw new Superseded();
          const failure = failureOf(error);
          bb.log.warn(`Kata ${name} read failed: ${failure.message}`);
          const last = await readLastGood(scope);
          ensureCurrent(run);
          return last ? { value: last.value, fetchedAt: last.fetchedAt, state: "stale", error: failure, partial: false }
            : { value: null, fetchedAt: null, state: "error", error: failure, partial: false };
        }
      },
      scopeOf: kataScope, isCurrent,
      onExpire: () => invalidate([tags.view]),
    });
    return {
      get: (run: Run, force: boolean, ttl = run.config.cacheMs) => loader.get(run, ttl, force),
      cached: (config: Config) => loader.currentFor(config),
      clear: () => loader.clear(),
      dispose: () => loader.dispose(),
    };
  }

  const projects = dataset<KataProject[]>("projects", async (run, signal) => ({ value: await run.kata.projects(signal), complete: true }));
  const open = dataset<Open>("open", async (run, signal) => {
    const list = await run.kata.list({ all: true, status: "open" }, signal);
    return { value: { issues: lean(list.issues), truncated: list.truncated }, complete: !list.truncated };
  });
  const ready = dataset<Ready>("ready", async (run, signal) => {
    const list = await run.kata.ready(signal);
    return { value: { issues: lean(list.issues), truncated: list.truncated }, complete: !list.truncated };
  });
  const work = dataset<Work>("initiatives", async (run, signal, force) => {
    const known = await projects.get(run, force);
    ensureCurrent(run);
    if (!known.value) throw new KataError(known.error?.kind ?? "failed", known.error?.message ?? "Kata projects could not be read");
    const out: Work = { issues: [], failed: [], cut: [], truncated: false, projects: { fetchedAt: known.fetchedAt, error: known.state === "stale" ? known.error : null } };
    // The projects are read together, as far as Kata's queue lets, and kept in their order.
    const lists = await Promise.all(known.value.map(async project => {
      try {
        return await run.kata.list({ project: project.name, status: "all", maxRows: WORK_ROWS }, signal);
      } catch (error) {
        // One project that cannot be read leaves the rest; Kata being down fails the whole read.
        if (error instanceof KataError && error.kind !== "daemon_unavailable") return null;
        throw error;
      }
    }));
    known.value.forEach((project, index) => {
      const list = lists[index];
      if (!list) return void out.failed.push(project.name);
      out.issues.push(...lean(list.issues));
      if (list.truncated) out.cut.push(project.name);
    });
    out.truncated = out.cut.length > 0;
    return { value: out, complete: out.failed.length === 0 && !out.truncated && out.projects.error === null };
  });
  const recent = dataset<Recent>("recent", async (run, signal, force) => {
    const { config } = run;
    // The project list is read again with Recent, once it is a cache period old or on a forced
    // refresh, so a new project's closes show up.
    const known = await projects.get(run, force);
    ensureCurrent(run);
    if (!known.value) throw new KataError(known.error?.kind ?? "failed", known.error?.message ?? "Kata projects could not be read");
    const since = Date.now() - config.recentDays * 86_400_000;
    /** A time in ms, or null when missing or unparseable: such a time proves nothing. */
    const timeOf = (at: string | null | undefined) => { const ms = typeof at === "string" ? Date.parse(at) : NaN; return Number.isFinite(ms) ? ms : null; };
    const out: Recent = {
      issues: [], closes: [], truncated: false, auditFailed: [], undated: 0, unread: [],
      projects: { fetchedAt: known.fetchedAt, error: known.state === "stale" ? known.error : null },
    };
    /** One project's closed items and close events; the projects are read together and merged in order. */
    const readProject = async (project: KataProject) => {
      const list = await run.kata.list({ project: project.name, status: "closed", maxRows: RECENT_ROWS }, signal);
      // The close events are read after the list, so an item that closed behind its cursor has one.
      const closes = await run.kata.closes(project.name, new Date(since).toISOString(), signal).then(rows => ({ rows }), (error: unknown) => ({ error }));
      // The newest close event per item, which dates the close when the item itself does not.
      const latest = new Map<string, KataCloseRow>();
      let auditFailed = false;
      if ("error" in closes) {
        if (closes.error instanceof KataError && closes.error.kind !== "daemon_unavailable") auditFailed = true;
        else throw closes.error;
      } else {
        for (const row of closes.rows) {
          // An item deleted from Kata keeps its close event, without an id.
          if (!row.issue) continue;
          const ref = `${project.name}#${row.issue}`;
          const seen = latest.get(ref);
          if (!seen || Date.parse(row.time) >= Date.parse(seen.time)) latest.set(ref, row);
        }
      }
      // An item that closes while the pages are read can land ahead of kata's cursor and be on no
      // page; its close event in the window names it, so it is read on its own, with its parent
      // from the links. One Kata no longer finds was deleted, so it is left out.
      const listed = new Set(list.issues.map(issue => issue.qualified_id));
      const shown = await Promise.all([...latest.keys()].filter(ref => !listed.has(ref)).map(async ref => {
        try {
          const show = await run.kata.show(ref, signal);
          return { ref, issue: show.issue.status === "closed" ? showIssue(show, ref) : null, unread: false };
        } catch (error) {
          if (error instanceof KataError && (error.code === "not_found" || error.exitCode === 4)) return { ref, issue: null, unread: false };
          if (error instanceof KataError && error.kind !== "daemon_unavailable") return { ref, issue: null, unread: true };
          throw error;
        }
      }));
      return { project, list, latest, auditFailed, shown };
    };
    const read = await Promise.all(known.value.filter(item => !config.excludedProjects.includes(item.name)).map(readProject));
    for (const { project, list, latest, auditFailed, shown } of read) {
      if (auditFailed) out.auditFailed.push(project.name);
      out.closes.push(...latest);
      const issues = [...list.issues];
      for (const { ref, issue, unread } of shown) {
        if (issue) issues.push(issue);
        if (unread) out.unread.push(ref);
      }
      // An item is in the window by when it was closed, never by when it was last updated: an
      // imported close can be later than the item's last update. With no usable close time, from
      // the item or its close event, the item may be in the window, so it is counted as undated.
      for (const issue of issues) {
        const closedAt = timeOf(issue.closed_at) ?? timeOf(latest.get(issue.qualified_id)?.time);
        if (closedAt === null) out.undated += 1;
        else if (closedAt >= since) out.issues.push(...lean([issue]));
      }
      if (list.truncated) out.truncated = true;
    }
    const complete = !out.truncated && out.auditFailed.length === 0 && out.undated === 0 && out.unread.length === 0 && out.projects.error === null;
    return { value: out, complete };
  });
  // Decision cards, open and recently closed, read apart: the closed history failing never hides
  // the open cards that need you.
  // Its own cache key: a stored copy from the build that read open and closed cards together never shows here.
  const decisions = dataset<Decisions>("decisions-open", async (run, signal) => {
    const { config } = run;
    const list = await run.kata.list({ all: true, labels: [config.decisionLabel], status: "open", maxRows: DECISION_ROWS }, signal);
    return { value: { issues: lean(list.issues), truncated: list.truncated }, complete: !list.truncated };
  });
  const decisionsClosed = dataset<Decisions>("decisions-closed", async (run, signal) => {
    const { config } = run;
    const since = Date.now() - config.recentDays * 86_400_000;
    const closedAt = (issue: KataIssue) => { const at = issue.closed_at ? Date.parse(issue.closed_at) : NaN; return Number.isFinite(at) ? at : null; };
    const list = await run.kata.list({ all: true, labels: [config.decisionLabel], status: "closed", maxRows: DECISION_ROWS }, signal);
    // A closed card shows only when its close time is in the window; one without a usable close time is left out.
    return { value: { issues: lean(list.issues.filter(issue => (closedAt(issue) ?? 0) >= since)), truncated: list.truncated }, complete: !list.truncated };
  });
  const datasets = [projects, open, ready, work, recent, decisions, decisionsClosed];

  /** Coordinator threads by id, from bb, in calls of at most 200 ids; null when bb could not be read. */
  async function readThreads(ids: string[], signal: AbortSignal): Promise<Map<string, Coordinator> | null> {
    const unique = [...new Set(ids)];
    const found = new Map<string, Coordinator>();
    if (unique.length === 0) return found;
    try {
      const list = async (threadIds: string[], archived?: boolean) =>
        await bb.sdk.threads.list({ threadIds, includeHidden: true, limit: threadIds.length, ...(archived === undefined ? {} : { archived }), signal }) as ThreadRow[];
      const rows = await threadRows(unique, list);
      for (const id of unique) found.set(id, classifyThread(id, rows.get(id)));
      return found;
    } catch (error) {
      bb.log.warn(`Reading coordinator threads failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * Names of the bb threads `ids`, reusing threads already read. A thread bb does not know, or
   * could not be read, is left out: the page shows its id instead, so names never fail a read.
   */
  async function threadNames(run: Run, ids: string[], known?: Map<string, Coordinator>): Promise<ThreadNames> {
    const unread = ids.filter(id => !known?.has(id));
    const read = unread.length > 0 ? await readThreads(unread, run.signal) : null;
    ensureCurrent(run);
    return namesOf(ids.flatMap(id => known?.get(id) ?? read?.get(id) ?? []));
  }

  /**
   * The thread Info row: the initiatives with a site of the thread, or else of its nearest ancestor
   * with any initiative. Reads the copy of every issue All tasks caches. The row is extra, so any failure,
   * older copy or incomplete read gives none: a ticket it missed could name another initiative.
   */
  async function threadInitiatives(threadId: string): Promise<ThreadInitiative[]> {
    return withRun(async run => {
      const { config } = run;
      if (missingSettings(config).length > 0 || !config.initiativeLabel || !config.threadKey) return [];
      const { value, state, partial } = await work.get(run, false);
      ensureCurrent(run);
      if (!value || state !== "ok" || partial) return [];
      const byThread = initiativesByThread(config, value.issues);
      if (byThread.size === 0) return [];
      const seen = new Set<string>();
      for (let id: string | null = threadId; id && !seen.has(id);) {
        const found = byThread.get(id);
        if (found) {
          const titles = new Map(value.issues.map(issue => [issue.qualified_id, issue.title]));
          return [...found].flatMap(({ ref, uid, site }) => site ? [{ ref, uid, title: titles.get(ref) ?? ref, site }] : []);
        }
        seen.add(id);
        try {
          id = (await bb.sdk.threads.get({ threadId: id, signal: run.signal })).parentThreadId;
        } catch (error) {
          ensureCurrent(run);
          bb.log.warn(`Reading a thread's parent failed: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        }
        ensureCurrent(run);
      }
      return [];
    });
  }

  const empty = (tab: Tab, config: Config | null, extra: Partial<TaskView> = {}): TaskView => ({
    tab, state: "ok", missingSettings: [], error: null, fetchedAt: null, truncated: false, incomplete: [], complete: true, unavailable: [], warnings: [],
    features: {
      attention: Boolean(config?.attentionKey && config.attentionValues.length > 0),
      someday: Boolean(config?.somedayKey),
      initiatives: config ? missingInitiativeSettings(config).length === 0 : false,
      decisionLabel: config && missingDecisionSettings(config).length === 0 ? config.decisionLabel : null,
      writeActor: config && writesEnabled(config) && config.writeActor ? config.writeActor : null,
      attentionKey: config?.attentionKey || null,
      attentionMessageKey: config?.attentionMessageKey || null,
      recentDays: config?.recentDays ?? 7,
    },
    items: [], initiatives: [], decisions: null, facets: null, threadNames: {},
    counts: { decisions: null, ready: null, "in-progress": null, blocked: null, initiatives: null, recent: null },
    ...extra,
  });

  async function view(tab: Tab, refresh: boolean, closed: boolean, filters: TaskFilters = DEFAULT_FILTERS): Promise<TaskView> {
    return withRun(async run => {
      const { config } = run;
      const missing = missingSettings(config);
      if (missing.length > 0) return empty(tab, config, { state: "setup", missingSettings: missing });
      if (tab === "initiatives" && missingInitiativeSettings(config).length > 0) {
        return empty(tab, config, { state: "setup", missingSettings: missingInitiativeSettings(config) });
      }
      if (tab === "decisions" && missingDecisionSettings(config).length > 0) {
        return empty(tab, config, { state: "setup", missingSettings: missingDecisionSettings(config) });
      }
      // The tab's own data first; the rest of what it shows after.
      const needs: { part: UnavailablePart; load: () => Promise<Loaded<unknown>> }[] = [];
      // Each part reads with its own kata client, so Kata found unavailable by one (such as the
      // extra closed decision cards) never stops another's reads.
      const want = (part: UnavailablePart, set: { get: (run: Run, force: boolean) => Promise<Loaded<unknown>> }) =>
        needs.push({ part, load: () => set.get({ ...run, kata: new KataClient(run.config, kataConnections), parts: needs.length }, refresh) });
      if (tab === "ready") { want("ready", ready); want("open", open); }
      if (tab === "in-progress" || tab === "blocked") want("open", open);
      if (tab === "initiatives") want("initiatives", work);
      // Kata's ready list says which tasks are ready; read only for that filter.
      if (tab === "all") { want("tasks", work); if (filters.state === "ready") want("ready", ready); }
      if (tab === "recent") { want("recent", recent); want("open", open); }
      // The open list names each ticket's initiative.
      if (tab === "decisions") { want("decisions", decisions); want("open", open); want("decisions-closed", decisionsClosed); }
      const loaded = new Map<UnavailablePart, Loaded<unknown>>();
      // The parts load together, as far as Kata's queue lets, the tab's own queued first.
      const results = await Promise.all(needs.map(need => need.load()));
      ensureCurrent(run);
      needs.forEach((need, index) => {
        const result = results[index]!;
        // The decision cards' closed history is extra: when it fails, an older copy is not shown and
        // never makes the fresh open cards look stale; only that section is unavailable.
        loaded.set(need.part, need.part === "decisions-closed" && result.state !== "ok" ? { ...result, value: null, fetchedAt: null, state: "error" } : result);
      });
      if (refresh) invalidate([tags.view]);
      const primary = loaded.get(needs[0]!.part)!;
      const value = <T>(part: UnavailablePart) => (loaded.get(part)?.value ?? null) as T | null;
      // By initiative's read of every issue, when cached, places the rows of other tabs under their
      // initiative too. All tasks takes the close details of a cached Recent read.
      const data = viewData(value<Open>("open"), value<Ready>("ready"), value<Work>("initiatives") ?? value<Work>("tasks") ?? work.cached(config)?.value ?? null,
        value<Recent>("recent") ?? (tab === "all" ? recent.cached(config)?.value ?? null : null), value<Decisions>("decisions"), value<Decisions>("decisions-closed"));
      const unavailable = needs.filter(need => !loaded.get(need.part)!.value).map(need => need.part);
      const warnings: string[] = [];
      const recentValue = value<Recent>("recent");
      if (recentValue && recentValue.auditFailed.length > 0) {
        unavailable.push("close-details");
        warnings.push(`Close details could not be read for ${recentValue.auditFailed.join(", ")}.`);
      }
      const workPart: UnavailablePart | null = tab === "initiatives" ? "initiatives" : tab === "all" ? "tasks" : null;
      const workValue = workPart ? value<Work>(workPart) : null;
      const readySet = tab === "all" && filters.state === "ready" ? new Set(value<Ready>("ready")?.issues.map(issue => issue.qualified_id) ?? []) : null;
      // All tasks' list and, with one initiative in its filters, that initiative's tree; By initiative's trees.
      const listed: { tasks: ReturnType<typeof allTasks> | null } = { tasks: null };
      const build = () => {
        if (tab !== "all") return buildInitiatives(config, data, closed);
        const tasks = listed.tasks = allTasks(config, data, filters, readySet);
        return { nodes: tasks.initiative ? [tasks.initiative] : [], unplaced: tasks.unplaced };
      };
      let initiatives = workValue ? build() : null;
      // The trees name their lead and delivery threads, read from bb before they are built again.
      if (initiatives && config.threadKey && initiativeThreads(initiatives.nodes).length > 0) {
        const threads = await readThreads(initiativeThreads(initiatives.nodes), run.signal);
        ensureCurrent(run);
        if (threads) data.threads = threads;
        else { data.threadsUnavailable = true; unavailable.push("coordinators"); }
        initiatives = build();
      }
      if (workValue && workValue.failed.length > 0) {
        warnings.push(tab === "all" ? `Kata could not read ${workValue.failed.join(", ")}, so their tasks are missing.`
          : `Kata could not read ${workValue.failed.join(", ")}, so every initiative's totals are partial.`);
      }
      if (workValue?.projects.error) {
        warnings.push(tab === "all" ? "Kata's project list could not be read, so an older copy was used and a new project's tasks may be missing."
          : "Kata's project list could not be read, so an older copy was used and every initiative's totals are partial.");
      }
      if (readySet && !value<Ready>("ready")) warnings.push("Kata's ready list could not be read, so the Ready filter matches nothing.");
      const unplaced = initiatives?.unplaced ?? [];
      if (unplaced.length > 0) {
        warnings.push(`The parent of ${unplaced.slice(0, 5).map(entry => entry.ref).join(", ")}${unplaced.length > 5 ? ` and ${unplaced.length - 5} more` : ""} could not be read, so ${unplaced.length === 1 ? "its initiative is" : "their initiatives are"} unknown.`);
      }
      if (recentValue && recentValue.undated > 0) {
        warnings.push(`${recentValue.undated} closed ${recentValue.undated === 1 ? "item has" : "items have"} no usable close time in Kata, so Recent leaves ${recentValue.undated === 1 ? "it" : "them"} out.`);
      }
      if (recentValue && recentValue.unread.length > 0) {
        warnings.push(`Kata logged a recent close for ${recentValue.unread.join(", ")}, but ${recentValue.unread.length === 1 ? "that item" : "those items"} could not be read, so Recent may miss ${recentValue.unread.length === 1 ? "it" : "them"}.`);
      }
      // A Recent read from a stale project list is as stale as that list.
      const states: Pick<Loaded<unknown>, "state" | "error" | "fetchedAt">[] = [...loaded.values()];
      if (recentValue?.projects.error) states.push({ state: "stale", error: recentValue.projects.error, fetchedAt: recentValue.projects.fetchedAt });
      if (workValue?.projects.error) states.push({ state: "stale", error: workValue.projects.error, fetchedAt: workValue.projects.fetchedAt });
      const cut = needs.map(need => need.part).filter(part => (value<{ truncated: boolean }>(part))?.truncated);
      // Parts that may miss items: cut off by Kata, an older copy kept after a failed read (or
      // Recent read from an older project list), or Recent with closes it could not date or read,
      // or without the close log of a project. By initiative misses the projects it could not read.
      const incomplete = needs.map(need => need.part).filter(part => cut.includes(part) || loaded.get(part)!.state === "stale"
        || (part === "recent" && Boolean(recentValue && (recentValue.undated > 0 || recentValue.unread.length > 0 || recentValue.auditFailed.length > 0
          || recentValue.projects.error)))
        || (part === workPart && Boolean(workValue && (workValue.failed.length > 0 || workValue.projects.error))));
      const truncated = cut.length > 0;
      if (truncated) warnings.push("Kata cut a list off at its row limit; some items may be missing.");
      const stale = states.find(part => part.state === "stale");
      const fetched = states.map(part => part.fetchedAt).filter((at): at is number => at !== null);
      const base = empty(tab, config, {
        state: !primary.value ? "error" : stale ? "stale" : "ok",
        error: !primary.value ? primary.error : stale?.error ?? null,
        fetchedAt: fetched.length > 0 ? Math.min(...fetched) : null,
        truncated, incomplete, unavailable, warnings,
        complete: !incomplete.includes(needs[0]!.part),
        counts: tabCounts(config, cachedData(config)),
      });
      const shown: TaskView = tab === "initiatives" ? { ...base, initiatives: initiatives?.nodes ?? [] }
        : tab === "decisions" ? { ...base, decisions: decisionGroups(config, data) }
        : tab === "all" ? { ...base, items: listed.tasks?.items ?? [], initiatives: initiatives?.nodes ?? [], facets: listed.tasks?.facets ?? null }
        : { ...base, items: tabItems(tab, config, data) ?? [] };
      // All tasks names the owners and threads its filters offer too.
      const named = [...viewThreadIds(shown), ...threadIdsIn([...shown.facets?.owners ?? [], ...shown.facets?.threads ?? []])];
      return { ...shown, threadNames: await threadNames(run, [...new Set(named)], data.threads) };
    });
  }

  function viewData(openValue: Open | null, readyValue: Ready | null, workValue: Work | null, recentValue: Recent | null, decisionsValue: Decisions | null = null, closedDecisions: Decisions | null = null): ViewData {
    const data: ViewData = {};
    if (decisionsValue) data.decisions = decisionsValue.issues;
    if (closedDecisions) data.decisionsClosed = closedDecisions.issues;
    if (openValue) data.open = openValue.issues;
    if (readyValue) data.ready = readyValue.issues;
    if (workValue) data.work = { issues: workValue.issues, gaps: { projects: [...workValue.failed, ...workValue.cut], projectListStale: workValue.projects.error !== null } };
    if (recentValue) data.recent = { issues: recentValue.issues, closes: new Map(recentValue.closes) };
    return data;
  }

  /** Every dataset currently cached for `config`, for the tab counts. */
  function cachedData(config: Config): ViewData {
    const value = <T>(set: { cached: (config: Config) => Loaded<unknown> | null }) => (set.cached(config)?.value ?? null) as T | null;
    return viewData(value<Open>(open), value<Ready>(ready), value<Work>(work), value<Recent>(recent), value<Decisions>(decisions), value<Decisions>(decisionsClosed));
  }

  // Detail: one cache entry per ref, the most recently used kept.
  type DetailLoader = ReturnType<typeof cachedLoader<TaskDetail>>;
  const details = new Map<string, DetailLoader>();
  function detailLoader(ref: string): DetailLoader {
    let loader = details.get(ref);
    if (loader) { details.delete(ref); details.set(ref, loader); return loader; }
    loader = cachedLoader<TaskDetail>({
      load: (_force, run) => readDetail(run, ref),
      scopeOf: kataScope, isCurrent,
    });
    details.set(ref, loader);
    while (details.size > DETAIL_LIMIT) {
      const oldest = details.keys().next().value!;
      details.get(oldest)?.dispose();
      details.delete(oldest);
    }
    return loader;
  }

  const emptyDetail = (config: Config): TaskDetail => ({
    state: "ok", error: null, fetchedAt: null, item: null, body: null, comments: [], commentsTruncated: false,
    links: [], activity: [], activityDays: config.recentDays, activityError: null,
    // Set when the detail is served: who writes about this item would be recorded as, now.
    writer: null, writesOff: null, decision: null, missing: null,
  });

  /** Where a read found the issue with this UID, when that is not `ref`: the ref it moved to. */
  function movedTo(config: Config, uid: string | undefined, ref: string): string | null {
    if (!uid) return null;
    const data = cachedData(config);
    const found = [...data.decisions ?? [], ...data.decisionsClosed ?? [], ...data.open ?? [], ...data.work?.issues ?? []].find(issue => issue.uid === uid);
    return found && found.qualified_id !== ref ? found.qualified_id : null;
  }

  /** The requested card is not there: never another issue in its place, only where it went, when known. */
  const missingDetail = (config: Config, ref: string, uid: string | undefined, message: string): TaskDetail => ({
    ...emptyDetail(config), state: "error", error: { kind: "failed", message }, missing: { movedTo: movedTo(config, uid, ref) },
  });

  /**
   * The id of the project a ref names, by Kata's project list (read now when not cached; an older
   * copy will do, as project ids never change). Null when the list does not have it.
   */
  async function projectIdOf(run: Run, ref: string): Promise<number | null> {
    const known = await projects.get(run, false);
    ensureCurrent(run);
    return known.value?.find(each => each.name === ref.slice(0, ref.indexOf("#")))?.id ?? null;
  }

  /**
   * Whether `show` is an issue of the project its ref names and has its short ID; `projectId`
   * gives that project's id (see projectIdOf) and is asked only when needed. Null when that
   * cannot be told, which never counts as a match.
   */
  async function ownedBy(ref: string, show: KataShow, projectId: () => Promise<number | null>): Promise<boolean | null> {
    if (show.issue.short_id !== ref.slice(ref.indexOf("#") + 1)) return false;
    if (show.issue.project_id === null) return null;
    const id = await projectId();
    return id === null ? null : id === show.issue.project_id;
  }

  async function readDetail(run: Run, ref: string): Promise<TaskDetail> {
    const { config } = run;
    const signal = deadline(run);
    const base = emptyDetail(config);
    // The activity of the project the ref names. It is used only once show is confirmed to be in
    // that project, so its id is show's project id.
    const readActivity = (on: Run) => {
      const projectId = projectIdOf(on, ref);
      const activity = projectId.then(id => id === null ? null : on.kata.digest(id, config.recentDays, signal));
      activity.catch(() => {});
      return { projectId, activity };
    };
    // Read beside show, on a client of its own, so its failure never stops show. When calls run
    // one at a time it is read after show, as each read then waits for the one before.
    let side = kataConnections.runsAlone(config) ? null : readActivity({ ...run, kata: new KataClient(config, kataConnections) });
    let show: KataShow;
    try {
      show = await run.kata.show(ref, signal);
    } catch (error) {
      if (!isCurrent(run)) throw new Superseded();
      if (error instanceof KataError && (error.code === "not_found" || error.exitCode === 4)) {
        return missingDetail(config, ref, undefined, `${ref} is not in Kata, or this Kata token cannot read it.`);
      }
      return { ...base, state: "error", error: failureOf(error) };
    }
    ensureCurrent(run);
    // The ref names its project: an issue Kata returns from another project is never shown for it,
    // nor one whose project cannot be confirmed.
    const owned = await ownedBy(ref, show, () => (side ??= readActivity(run)).projectId);
    if (owned === false) return missingDetail(config, ref, undefined, `Kata answered ${ref} with an issue from another project, so it is not shown.`);
    if (owned === null) return { ...base, state: "error", error: { kind: "failed", message: `Kata's project list could not confirm that ${ref} is in its project, so it is not shown.` } };
    let digest: KataDigest | null = null;
    let activityError: string | null = null;
    if (show.issue.project_id !== null) {
      try { digest = await side!.activity; } catch (error) {
        if (!isCurrent(run)) throw new Superseded();
        activityError = failureOf(error).message;
      }
    }
    ensureCurrent(run);
    const cached = cachedData(config);
    const issue = showIssue(show, ref);
    const builder = new ItemBuilder(config, [...cached.work?.issues ?? [], ...cached.open ?? [], issue], cached.recent?.closes);
    const item = builder.item(issue);
    const decision = isDecision(issue, config) ? parseDecision(issue, item, config, show.comments) : null;
    if (decision && issue.uid) {
      const uid = issue.uid;
      const answerId = answerIdOf(issue);
      const kv = bb.storage.kv;
      const rawValue = issue.metadata[config.attentionKey]?.trim();
      const messageSet = Boolean(config.attentionMessageKey) && Object.hasOwn(issue.metadata, config.attentionMessageKey);
      decision.saving = issue.status === "open" && !answerId && Boolean(await readPending(kv, uid).catch(() => null));
      // Left by an answer whose clear stopped part way: the asker's flag, or the message without any flag.
      decision.leftover = decision.state === "answered" && (rawValue === HUMAN_ATTENTION || (messageSet && !rawValue));
      decision.delivery = answerId ? deliveryView(uid, answerId, await readDelivery(kv, uid, answerId).catch(() => null)) : null;
    }
    return {
      ...base,
      fetchedAt: Date.now(),
      item,
      decision,
      body: show.issue.body,
      comments: show.comments.map(comment => ({ id: comment.uid, author: comment.author, body: comment.body, at: comment.created_at })),
      commentsTruncated: show.commentsTruncated,
      links: detailLinks(show, ref, builder),
      activity: digest ? issueActivity(digest, show.issue.uid) : [],
      activityError,
    };
  }

  /**
   * One item's detail, for exactly the ref asked for and, when given, its UID. A ref that now
   * names another issue is reported missing, with where the asked-for UID went when a read knows.
   */
  async function detail(ref: string, uid: string | undefined, refresh: boolean): Promise<TaskDetail> {
    return withRun(async run => {
      const result = await detailOf(run, ref, uid, refresh);
      return result.item ? { ...result, threadNames: await threadNames(run, detailThreadIds(result)) } : result;
    });
  }

  async function detailOf(run: Run, ref: string, uid: string | undefined, refresh: boolean): Promise<TaskDetail> {
    if (missingSettings(run.config).length > 0) return { ...emptyDetail(run.config), state: "setup" };
    // The writer is read beside the detail, on a client of its own so its failure never stops the
    // detail's reads, and used only when the detail needs it (below). When calls run one at a
    // time it is read after the detail, under its own deadline.
    const early = kataConnections.runsAlone(run.config) ? null
      : writerState(run.config, new KataClient(run.config, kataConnections), ref, refresh, deadline(run));
    early?.catch(() => {});
    const result = await detailLoader(ref).get(run, run.config.cacheMs, refresh);
    if (refresh) invalidate([detailTag(ref)]);
    if (uid && result.item && result.item.uid !== uid) {
      return missingDetail(run.config, ref, uid, `${ref} now names another issue than the one linked here.`);
    }
    if (result.missing && uid) return { ...result, missing: { movedTo: movedTo(run.config, uid, ref) } };
    // The writer is worked out as the detail is served, so it is always the live one. Any open
    // item can be closed, and one that needs attention, or a decision card, answered.
    if (!result.item || result.item.status === "closed") return result;
    return { ...result, ...await (early ?? writerState(run.config, run.kata, ref, refresh, deadline(run))) };
  }

  // Writes: a comment; Resolve (the comment, then clearing the attention value and message with
  // --if-match); Reply on a decision card; and the one-click closes. They run one at a time, are never aborted once
  // started, and check the write scope before each kata launch instead.
  /** What the page showed: the writer of the detail read it acts on (scope, actor, attention key). */
  type Shown = { scope: string; actor: string; attentionKey: string };
  type Guarded = { revision: number; attention: string; message: string | null };
  type ReplyRequest = { kind: "reply"; ref: string; uid: string; body: string; requestId: string; revision: number; attention: string | null; message: string | null } & Shown;
  type CloseRequest = { kind: "close"; ref: string; as: CloseKind; requestId: string; revision: number } & Shown;
  type WriteRequest = CloseRequest | (({ kind: "comment"; ref: string; body: string; requestId: string }
    | ({ kind: "resolve"; ref: string; body: string; requestId: string } & Guarded)) & Shown) | ReplyRequest;
  /** What a reply leaves for after the queue: the answer to send to the creator, if any. */
  type Facts = { generation: number; delivery?: Omit<DeliveryContext, "sdk" | "kv"> };

  let writeQueue: Promise<unknown> = Promise.resolve();
  // A card's replies and their delivery run one after another, without blocking writes on other cards.
  const replies = new Map<string, Promise<WriteResult>>();
  function write(request: WriteRequest): Promise<WriteResult> {
    const facts: Facts = { generation: settingsGeneration };
    const enqueue = () => {
      const job = writeQueue.then(() => request.kind === "reply" ? runReply(request, facts) : request.kind === "close" ? runClose(request) : runWrite(request));
      writeQueue = job.catch(() => {});
      return job;
    };
    if (request.kind !== "reply") return enqueue();
    const previous = replies.get(request.ref);
    const job = (previous ? previous.then(enqueue, enqueue) : enqueue()).then(async result => {
      // A write Kata recorded as another actor sends nothing (check the answer and its author in Kata).
      if (!facts.delivery || result.wroteAs) return result;
      const delivered = await deliverAnswer({ sdk: bb.sdk, kv: bb.storage.kv, ...facts.delivery }).catch(() => null);
      details.get(request.ref)?.clear();
      invalidate([detailTag(request.ref)]);
      if (!delivered) return result;
      return { ...result, message: `${result.message} ${delivered.note}`, notified: delivered.notified, ...(delivered.queuedUntil ? { queuedUntil: delivered.queuedUntil, queuedFor: delivered.queuedFor } : {}) };
    }).finally(() => {
      if (replies.get(request.ref) === job) replies.delete(request.ref);
    });
    replies.set(request.ref, job);
    return job;
  }

  type Step = "comment" | "answer" | "attention" | "message";
  const DONE: Record<Step, string> = { comment: "comment posted", answer: "answer recorded", attention: "attention cleared", message: "message cleared" };
  const NOT_DONE: Record<Step, string> = { comment: "comment not posted", answer: "answer not recorded", attention: "attention not cleared", message: "message not cleared" };
  const UNKNOWN: Record<Step, string> = { comment: "whether the comment was posted is not known", answer: "whether the answer was recorded is not known", attention: "whether the attention was cleared is not known", message: "whether the message was cleared is not known" };

  /**
   * One write's session: the live writer check, a client that checks the write scope before each
   * kata launch, and what the write did so far, for its result.
   */
  async function session(request: WriteRequest) {
    const run = await startRun();
    const { config } = run;
    const { ref } = request;
    if (!writesEnabled(config)) {
      return { refused: { status: "error", step: null, posted: "no", message: "Writes are off: set writeActor, attentionKey and attentionValues.", fresh: null } satisfies WriteResult };
    }
    // The write lands only under the scope of the read it acts on, as the actor and on the
    // attention key that read showed: one queued behind others, one from a read under other
    // settings, or one whose scope expired writes nothing.
    let state: WriterState;
    try { state = await writerState(config, run.kata, ref); } catch (error) {
      return { refused: { status: "error", step: "preflight", posted: "no", message: `Nothing was written: ${failureOf(error).message}`, fresh: null } satisfies WriteResult };
    }
    const live = state.writer;
    if (!live || request.scope !== live.scope || request.actor !== live.actor || request.attentionKey !== live.attentionKey) {
      // The page reads the item and asks the token's identity again, so it picks up the live writer.
      forgetIdentity();
      details.get(ref)?.clear();
      invalidate([detailTag(ref)]);
      const message = state.writesOff ? `Nothing was written. ${state.writesOff}`
        : !live ? "Nothing was written: writes are off. Set writeActor, attentionKey and attentionValues."
        : request.actor !== live.actor && request.scope === live.scope ? `Nothing was written: Kata would record it as ${live.actor}, not ${request.actor} as shown. Check the item and send again.`
        : "Nothing was written: the Kata settings changed, or the page was read too long ago. Check the item and send again.";
      return { refused: { status: "error", step: null, posted: "no", message, fresh: null } satisfies WriteResult };
    }
    /** Raised by the launch check below, before kata starts, so that step certainly did not run. */
    const settingsChanged = new KataError("refused", "the settings changed during the write");
    // Writes wait in kata's shared queue behind reads. Right before each kata process starts
    // (retries included), the scope must still be live; otherwise nothing more is sent. A change
    // of display settings alone keeps the scope, so it does not stop a write.
    const kata = new KataClient({ ...config, writeActor: live.actor }, kataConnections, {
      beforeLaunch: async () => {
        if (lifetime.signal.aborted || scopeFor(await readConfig()) !== request.scope) throw settingsChanged;
      },
    });
    const done: Step[] = [];
    let planned: Step[] = ["comment"];
    let fresh: WriteResult["fresh"] = null;
    /** The actor Kata recorded the comment as, when it said. */
    let recordedAs: string | null = null;
    const log = (step: string, outcome: string) => bb.log.info(`kata ${request.kind} ${ref}: ${step} ${outcome}`);
    /** Every step named: what was done, what failed or is unknown, and what was not tried. */
    const summary = (failed: Step, unknown: boolean, reason: string | null) => {
      const parts = [...done.map(step => DONE[step]), unknown ? UNKNOWN[failed] : NOT_DONE[failed], ...planned.slice(planned.indexOf(failed) + 1).map(step => NOT_DONE[step])];
      const text = parts.join("; ");
      return `${text[0]!.toUpperCase()}${text.slice(1)}${reason ? ` (${reason})` : ""}.${unknown ? " Reload to check." : ""}`;
    };
    const posted = (): WriteResult["posted"] => done.includes("comment") ? "yes" : "no";
    const stop = (step: Step, error: unknown, hint = ""): WriteResult => {
      const failure = failureOf(error);
      // Kata would have recorded the step as someone else: the page asks the identity again.
      if (error instanceof KataError && error.code === ACTOR_MISMATCH) forgetIdentity();
      log(step, isIdempotencyMismatch(error) ? "idempotency mismatch" : failure.kind);
      // Kata already holds a different comment under this key: an earlier send under the same
      // request was posted, with other text. This send posted nothing.
      if (step === "comment" && isIdempotencyMismatch(error)) {
        return { status: "error", step, posted: "no", reconcile: "mismatch", fresh,
          message: "Kata already has an earlier version of this text, sent under the same request, so that version was posted and this one was not. Reload and check the comments, then start again if you still need to." };
      }
      // A write Kata may have received is never reported as not written.
      if (!certainlyNotWritten(error)) return { status: "unknown", step, posted: step === "comment" ? "unknown" : posted(), message: summary(step, true, null) + hint, fresh };
      const reason = failure.kind === "conflict" ? "the item changed" : request.kind === "reply" ? "Kata refused the write" : failure.message;
      if (done.length === 0) {
        return failure.kind === "conflict" ? { status: "conflict", step, posted: "no", message: "The item changed; nothing was written.", fresh }
          : { status: "error", step, posted: "no", message: `Nothing was written: ${reason}`, fresh };
      }
      return { status: "partial", step, posted: posted(), message: summary(step, false, reason) + hint, fresh };
    };
    /**
     * Kata recorded a step as someone other than the actor shown: that is the truth reported, the
     * token's identity is asked again next time, and the write stops before its next step.
     */
    const otherActor = (step: Step, actor: string | null): WriteResult | null => {
      if (step === "comment") recordedAs = actor;
      if (actor === null || actor === request.actor) return null;
      forgetIdentity();
      log(step, "recorded as another actor");
      const rest = planned.slice(planned.indexOf(step) + 1);
      const parts = [...done.map(each => each === step ? `${DONE[each]} as ${actor}, not as ${request.actor} as shown` : DONE[each]), ...rest.map(each => NOT_DONE[each])];
      const text = parts.join("; ");
      return {
        status: rest.length > 0 ? "partial" : "ok", step: rest[0] ?? null, posted: posted(), wroteAs: actor, fresh,
        message: `${text[0]!.toUpperCase()}${text.slice(1)}. Kata records writes with this token as ${actor}; check the Kata token and writeActor.`,
      };
    };
    const asWhom = () => recordedAs ? ` as ${recordedAs}` : "";
    const unreported = () => recordedAs ? "" : " Kata did not report as whom.";
    /** Trimmed for display and for comparing with what the page showed; guards use the raw values. */
    const freshOf = (meta: { revision: number; metadata: Record<string, string> }) => ({
      revision: meta.revision,
      attention: meta.metadata[config.attentionKey]?.trim() || null,
      attentionMessage: config.attentionMessageKey ? meta.metadata[config.attentionMessageKey]?.trim() || null : null,
    });
    return {
      refused: null, run, config, live, kata, done, log, stop, otherActor, asWhom, unreported, freshOf,
      plan: (steps: Step[]) => { planned = steps; },
      setFresh: (value: WriteResult["fresh"]) => { fresh = value; },
      fresh: () => fresh,
    };
  }

  /** Whatever happened, the item and the lists it appears in are read again. */
  const afterWrite = (ref: string) => {
    details.get(ref)?.clear();
    for (const set of [open, ready, work, recent, decisions, decisionsClosed]) set.clear();
    invalidate([tags.view, detailTag(ref)]);
  };

  /** A comment, or Resolve: the comment, then the flag and message cleared under the revision shown. */
  async function runWrite(request: Exclude<WriteRequest, ReplyRequest | CloseRequest>): Promise<WriteResult> {
    const started = await session(request);
    if (started.refused) return started.refused;
    const s = started as Session;
    const { config, kata, done, log, stop, otherActor, asWhom, unreported, freshOf } = s;
    const { ref } = request;
    try {
      let meta: { revision: number; metadata: Record<string, string> };
      try { meta = await kata.meta(ref); } catch (error) {
        log("preflight", failureOf(error).kind);
        return { status: "error", step: "preflight", posted: "no", message: `Nothing was written: ${failureOf(error).message}`, fresh: null };
      }
      const fresh = freshOf(meta);
      s.setFresh(fresh);
      const rawValue = meta.metadata[config.attentionKey];
      const rawMessage = config.attentionMessageKey ? meta.metadata[config.attentionMessageKey] : undefined;
      if (!fresh.attention || !config.attentionValues.includes(fresh.attention)) {
        log("preflight", "not flagged");
        return { status: "conflict", step: "preflight", posted: "no", message: "The item changed: it no longer needs attention. Nothing was written.", fresh };
      }
      if (request.kind === "resolve" && (meta.revision !== request.revision || fresh.attention !== request.attention || fresh.attentionMessage !== (request.message?.trim() || null))) {
        log("preflight", "changed");
        return { status: "conflict", step: "preflight", posted: "no", message: "The item changed since it was read. Nothing was written; review it and try again.", fresh };
      }
      // Kata's key: from the scope and the request id.
      const key = idempotencyKey(request.scope, request.requestId);
      if (request.kind === "resolve") s.plan(["comment", "attention", ...rawMessage !== undefined ? ["message" as const] : []]);
      let receipt;
      try { receipt = await kata.comment(ref, request.body, key); } catch (error) { return stop("comment", error); }
      done.push("comment");
      log("comment", "posted");
      const commentAs = otherActor("comment", receipt.actor);
      if (commentAs) return commentAs;
      if (request.kind === "comment") return { status: "ok", step: null, posted: "yes", message: `Comment posted${asWhom()}.${unreported()}`, fresh };
      // Kata keeps comments apart from the issue: posting one leaves the issue's revision as it
      // was. So the revision the user saw, confirmed by the preflight, still guards the first
      // unset, and each unset names the value it clears.
      const cleared = await clearFlag(s, ref, meta.revision, rawValue!, rawMessage);
      if ("status" in cleared) return cleared;
      return { status: "ok", step: null, posted: "yes", fresh: s.fresh(), message: `Resolved: comment posted${asWhom()} and attention cleared.${unreported()}` };
    } finally {
      afterWrite(ref);
    }
  }

  /** A one-click close: one kata write at the revision shown. Kata's own refusals are passed on. */
  async function runClose(request: CloseRequest): Promise<WriteResult> {
    const started = await session(request);
    if (started.refused) return started.refused;
    const { kata, log } = started as Session;
    const { ref } = request;
    const result = (status: WriteResult["status"], message: string): WriteResult => ({ status, step: null, posted: "no", message, fresh: null });
    try {
      let actor: string | null;
      try { ({ actor } = await kata.close(ref, request.as, request.revision, idempotencyKey(request.scope, request.requestId))); } catch (error) {
        const { kind, message } = failureOf(error);
        const code = error instanceof KataError ? error.code : null;
        if (code === ACTOR_MISMATCH) forgetIdentity();
        log("close", code ?? kind);
        // Kata answers other refusals, such as open children, as conflicts too: only this one is a change.
        if (code === "revision_conflict") return result("conflict", "The item changed since it was read. Nothing was closed; review it and try again.");
        if (certainlyNotWritten(error) || code === "close.throttled") return result("error", `Nothing was closed: ${message}`);
        return result("unknown", `Whether the item was closed is not known (${message}). Reload to check.`);
      }
      log("close", "closed");
      if (actor !== null && actor !== request.actor) {
        forgetIdentity();
        return { ...result("ok", `Closed as ${actor}, not as ${request.actor} as shown. Kata records writes with this token as ${actor}; check the Kata token and writeActor.`), wroteAs: actor };
      }
      return result("ok", `${CLOSED_AS[request.as]}${actor ? `, by ${actor}.` : ". Kata did not report by whom."}`);
    } finally {
      afterWrite(ref);
    }
  }
  const CLOSED_AS: Record<CloseKind, string> = { "not-doing": "Closed as not doing", duplicate: "Closed as duplicate", "already-done": "Closed as already done" };

  type Session = Exclude<Awaited<ReturnType<typeof session>>, { refused: WriteResult }>;
  /**
   * Clear the attention flag (when `rawValue` is set) and then the message (when `rawMessage` is
   * set), each only at the revision the step before left and only while it holds the value read.
   */
  async function clearFlag(s: Session, ref: string, revision: number, rawValue: string | undefined, rawMessage: string | undefined): Promise<WriteResult | { revision: number }> {
    const { config, kata, done, log, stop, otherActor } = s;
    let at: number | null = revision;
    if (rawValue !== undefined) {
      let cleared;
      try { cleared = await kata.unset(ref, config.attentionKey, at, rawValue); } catch (error) { return stop("attention", error); }
      at = cleared.revision;
      done.push("attention");
      log("attention", "cleared");
      s.setFresh({ revision: at ?? revision, attention: null, attentionMessage: rawMessage?.trim() || null });
      const as = otherActor("attention", cleared.actor);
      if (as) return as;
    }
    if (rawMessage !== undefined) {
      if (at === null) return stop("message", new KataError("refused", "Kata did not report the revision to guard the message with"));
      let cleared;
      try { cleared = await kata.unset(ref, config.attentionMessageKey, at, rawMessage); } catch (error) { return stop("message", error); }
      at = cleared.revision;
      done.push("message");
      log("message", "cleared");
      s.setFresh({ revision: at ?? revision, attention: null, attentionMessage: null });
      const as = otherActor("message", cleared.actor);
      if (as) return as;
    }
    return { revision: at ?? revision };
  }

  /**
   * Reply on a decision card that needs you, or (an empty body) Finish what an earlier reply left.
   * State comes from the card's status and fields and from this plugin's records keyed by the
   * card's UID, never from comment text. One answer per card: an answer recorded in
   * `decision.answer_id`, or one being saved under another request, refuses a new one.
   */
  async function runReply(request: ReplyRequest, facts: Facts): Promise<WriteResult> {
    const started = await session(request);
    if (started.refused) return started.refused;
    const s = started as Session;
    const { run, config, live, kata, done, log, stop, freshOf } = s;
    const { ref, uid } = request;
    const kv = bb.storage.kv;
    const conflict = (message: string, posted: WriteResult["posted"] = "no"): WriteResult => ({ status: "conflict", step: "preflight", posted, message, fresh: s.fresh() });
    try {
      let card: KataIssue;
      let owned: boolean | null;
      try {
        const shown = await kata.show(ref);
        card = showIssue(shown, ref);
        owned = await ownedBy(ref, shown, () => projectIdOf(run, ref));
      } catch (error) {
        log("preflight", failureOf(error).kind);
        return { status: "error", step: "preflight", posted: "no", message: `Nothing was written: ${failureOf(error).message}`, fresh: null };
      }
      if (owned !== true) return conflict(`Kata did not confirm that ${ref} is in its own project. Nothing was written.`);
      if (card.uid !== uid) return conflict(`${ref} now names another issue than the card you read. Nothing was written.`);
      if (card.status !== "open" || !isDecision(card, config)) return conflict("This is no longer an open decision card. Nothing was written.");
      if (card.revision === null) return { status: "error", step: "preflight", posted: "no", message: "Nothing was written: Kata did not report the card's revision.", fresh: null };
      s.setFresh(freshOf({ revision: card.revision, metadata: card.metadata }));
      const answerId = answerIdOf(card);
      let pending: PendingAnswer | null;
      try { pending = await readPending(kv, uid); } catch { return { ...conflict("The plugin's record of answers being saved could not be read. Nothing was written."), status: "error" }; }
      // An answer recorded by any path makes one still being saved here moot.
      if (pending && answerId) { await dropPending(kv, uid); pending = null; }
      const rawValue = card.metadata[config.attentionKey];
      const rawMessage = config.attentionMessageKey ? card.metadata[config.attentionMessageKey] : undefined;
      const flagged = rawValue?.trim() === HUMAN_ATTENTION;
      // The message is the question only beside the needs-human flag, or with no flag at all; one
      // beside another flag (set since) belongs to that flag and stays.
      const leftMessage = rawMessage !== undefined && (flagged || !rawValue?.trim());
      const changed = card.revision !== request.revision;
      const own = async (id: string) => (await readDelivery(kv, uid, id).catch(() => null))?.requestId === request.requestId;
      const delivery = (id: string) => { facts.delivery = { config, kata, ref, uid, answerId: id, current: currentFor(run, request, facts, config) }; };

      if (request.body.trim()) {
        if (answerId) {
          // A repeated submission: the answer is recorded. It posts and sends nothing new; a retry
          // of the reply that recorded it only completes a send that never started.
          if (!await own(answerId)) return conflict("This card already has an answer. Nothing was written.");
          delivery(answerId);
          return { status: "ok", step: null, posted: "yes", fresh: s.fresh(), message: "Your answer is already recorded on the card; nothing was posted again." };
        }
        if (pending && pending.requestId !== request.requestId) return conflict("An earlier answer to this card is still being saved. Use Finish on the card to complete it; nothing was written.");
        if (pending && pending.body !== request.body) return { status: "error", step: "preflight", posted: "no", reconcile: "mismatch", fresh: s.fresh(), message: "An earlier version of this reply is being saved under the same request. Use Finish on the card to complete it; this text was not sent." };
        if (changed || (!pending && (!flagged || rawValue!.trim() !== request.attention || (rawMessage?.trim() || null) !== (request.message?.trim() || null)))) {
          log("preflight", "changed");
          return conflict(flagged || pending ? "The card changed since it was read. Nothing was written; review it and try again." : "The card no longer asks for you. Nothing was written.");
        }
        if (request.body.length > MAX_BODY) return { status: "error", step: "preflight", posted: "no", fresh: s.fresh(), message: `Nothing was written: the reply is too long for a Kata comment (${MAX_BODY.toLocaleString("en")} characters).` };
        return await saveAnswer(pending ?? { requestId: request.requestId, key: replyKey(uid, request.requestId), body: request.body, actor: live.actor, at: Date.now() }, !pending);
      }

      // Finish: complete what an earlier reply left, for the card exactly as it was read.
      if (changed) return conflict("The card changed since it was read. Nothing was written; review it and try again.");
      if (pending) return await saveAnswer(pending, false);
      if (!answerId) return conflict("Nothing is left to finish: no answer to this card is being saved or recorded.");
      const record = await readDelivery(kv, uid, answerId).catch(() => null);
      const sendable = record?.state === "pending" || record?.state === "failed";
      if (!flagged && !leftMessage && !sendable) return conflict("Nothing is left to finish.");
      s.plan([...flagged ? ["attention" as const] : [], ...leftMessage ? ["message" as const] : []]);
      const cleared = await clearFlag(s, ref, card.revision, flagged ? rawValue : undefined, leftMessage ? rawMessage : undefined);
      if ("status" in cleared) return cleared;
      delivery(answerId);
      return { status: "ok", step: null, posted: record?.requestId === request.requestId ? "yes" : "no", fresh: s.fresh(),
        message: flagged || leftMessage ? "The answer is recorded and the flag is cleared." : "The answer is recorded." };

      /**
       * Post the answer under its saved key (the same comment at most once, whichever page or
       * restart sends it), record the comment's UID as `decision.answer_id` at the revision read,
       * then clear the flag and message. The record is kept until `answer_id` holds the comment.
       */
      async function saveAnswer(answer: PendingAnswer, fresh: boolean): Promise<WriteResult> {
        if (answer.actor !== live.actor) return conflict(`The answer being saved was started as ${answer.actor}, and writes now post as ${live.actor}. Nothing was written.`);
        if (Date.now() - answer.at > PENDING_MAX_AGE_MS) return conflict("The answer being saved is too old to post again safely. Check the card's comments, and record the answer in Kata by hand.");
        s.plan(["comment", "answer", ...flagged ? ["attention" as const] : [], ...leftMessage ? ["message" as const] : []]);
        if (fresh) {
          try { await savePending(kv, uid, answer); } catch {
            return { status: "error", step: "preflight", posted: "no", fresh: s.fresh(), message: "The answer could not be saved before posting it, so nothing was written." };
          }
        }
        let commentId = answer.commentId ?? null;
        if (commentId === null) {
          let receipt;
          try { receipt = await kata.comment(ref, answer.body, answer.key); } catch (error) {
            // Only a send that certainly posted nothing lets go of the answer it started.
            if (fresh && (certainlyNotWritten(error) || isIdempotencyMismatch(error))) await dropPending(kv, uid);
            return stop("comment", error, " Finish on the card completes the answer once it is clear.");
          }
          log("comment", "posted");
          commentId = receipt.id ?? null;
          done.push("comment");
          const commentAs = s.otherActor("comment", receipt.actor);
          if (commentAs) return commentAs;
        } else done.push("comment");
        if (!commentId) return { status: "partial", step: "answer", posted: "yes", fresh: s.fresh(), message: "The answer is posted, but Kata did not return its comment ID, so it is not recorded as the card's answer yet." };
        // Delivery is reserved for this answer before Kata names it, so a restart in between still sends it once.
        try {
          await savePending(kv, uid, { ...answer, commentId });
          await saveDelivery(kv, uid, commentId, { state: "pending", requestId: answer.requestId, to: null, at: null, reason: null });
        } catch {
          return { status: "partial", step: "answer", posted: "yes", fresh: s.fresh(), message: "The answer is posted but not recorded as the card's answer: the plugin's storage did not answer. Use Finish to record it." };
        }
        let recorded;
        try { recorded = await kata.setAnswer(ref, commentId, card.revision!); } catch (error) {
          return stop("answer", error, " Review the card, then use Finish to record it.");
        }
        done.push("answer");
        log("answer", "recorded");
        await dropPending(kv, uid);
        const answerAs = s.otherActor("answer", recorded.actor);
        if (answerAs) {
          // As in 0.9.0, nothing is sent for an answer Kata recorded as someone else; it stays on the card.
          await saveDelivery(kv, uid, commentId, { state: "failed", requestId: answer.requestId, to: null, at: null,
            reason: `Kata recorded the answer as ${recorded.actor}, not ${live.actor}; check its author in Kata before sending it.` }).catch(() => {});
          return answerAs;
        }
        delivery(commentId);
        if (recorded.revision === null) return stop("attention", new KataError("refused", "Kata did not report the revision to guard the clear with"), " Use Finish to clear it.");
        const cleared = await clearFlag(s, ref, recorded.revision, flagged ? rawValue : undefined, leftMessage ? rawMessage : undefined);
        if ("status" in cleared) return { ...cleared, message: `${cleared.message} Finish on the card clears the rest.` };
        return { status: "ok", step: null, posted: answer.requestId === request.requestId ? "yes" : "no", fresh: s.fresh(),
          message: answer.requestId === request.requestId ? `Answer posted${s.asWhom()}, recorded, and the flag cleared.${s.unreported()}` : "The answer started earlier is posted, recorded, and the flag cleared." };
      }
    } finally {
      afterWrite(ref);
    }
  }

  /** A reply's Kata key: from the card's UID and the request id, never the write scope, so a retry after a restart posts the same comment. */
  const replyKey = (uid: string, requestId: string) => createHash("sha256").update(`answer:${uid}:${requestId}`).digest("hex").slice(0, 40);

  /** Whether the settings that pick where and as whom an answer goes are still the ones a reply ran under. */
  const currentFor = (run: Run, request: ReplyRequest, facts: Facts, config: Config) => async () => {
    const now = await readConfig();
    return facts.generation === run.generation && isCurrent(run) && scopeFor(now) === request.scope && now.threadKey === config.threadKey && now.decisionLabel === config.decisionLabel;
  };

  settings.onChange(async () => {
    settingsGeneration++;
    generationAbort.abort(new Superseded());
    kataConnections.http.close();
    generationAbort = new AbortController();
    for (const set of datasets) set.clear();
    for (const loader of details.values()) loader.clear();
    details.clear();
    // Every change is seen by the scope, so settings switched away and back still issue a new one.
    try { scopes.scopeFor(writeSettings(await readConfig())); } catch { /* the next read sees it */ }
    bb.rpc.experimental_invalidateAll();
  });

  // BB calls these on every thread command and puts the result over the host's own environment.
  for (const providerId of ["claude-code", "codex"]) {
    bb.providers.experimental_contributeEnv(providerId, async ({ threadId, projectId, hostId }) => {
      if (!threadId || !(await readConfig()).threadKataAuthor || await hasExplicitKataAuthor(bb, projectId, hostId)) return [];
      return [{ name: "KATA_AUTHOR", value: threadId, reason: "Default Kata actor: this bb thread" }];
    });
  }

  bb.onDispose(() => {
    lifetime.abort();
    kataConnections.http.close();
    for (const set of datasets) set.dispose();
    for (const loader of details.values()) loader.dispose();
  });

  bb.rpc.register(rpcContract, {
    view: ({ tab, refresh, closed, filters }) => view(tab, refresh, closed, filters),
    detail: ({ ref, uid, refresh }) => detail(ref, uid, refresh),
    threadInitiatives: async ({ threadId }) => ({ initiatives: await threadInitiatives(threadId) }),
    links: async () => {
      const methods = await bb.sdk.plugins.experimental_discoverRpc({ pluginId: "mission-control" }).catch(() => []);
      return { missionControl: methods.some(method => method.pluginId === "mission-control") };
    },
    replyStatus: async () => {
      const config = await readConfig().catch(() => null);
      const enabled = config && writesEnabled(config) && missingSettings(config).length === 0;
      return {
        directReply: true as const,
        reply: Boolean(enabled && missingDecisionSettings(config).length === 0),
      };
    },
    comment: input => write({ kind: "comment", ...input }),
    resolve: input => write({ kind: "resolve", ...input }),
    reply: input => write({ kind: "reply", ...input }),
    close: input => write({ kind: "close", ...input }),
  }, { experimental_discoverable: true });

}
