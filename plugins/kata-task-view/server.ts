import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ReplyInput } from "bb-kata-decision-card/types.ts";
import { bindSubmission, deliverReply, marked, reconcileDelivery, replyBinding, submission, verifyClear, type ReplyRoute } from "./delivery.ts";
import { detailTag, rpcContract, tags, type Coordinator, type Tab, type TaskDetail, type TaskView, type UnavailablePart, type WriteResult } from "./contract.ts";
import { inheritedKataEnv, WriteScopes } from "./scope.ts";
import { ACTOR_MISMATCH, certainlyNotWritten, isIdempotencyMismatch, KataClient, KataConnections, KataError, MAX_BODY, projectOf, type KataCloseRow, type KataDigest, type KataIssue, type KataProject, type KataShow } from "./kata.ts";
import { answerComment, answerOf, requestTag, buildInitiatives, classifyThread, decisionGroups, detailLinks, initiativeThreads, isDecision, issueActivity, ItemBuilder, parseDecision, roundOf, showIssue, tabCounts, tabItems, type ThreadRow, type ViewData } from "./model.ts";
import { missingDecisionSettings, missingInitiativeSettings, missingSettings, parseConfig, settingsDescriptors, writesEnabled, type Config } from "./settings.ts";

export { timing } from "./delivery.ts";

/** The least time one view read may take; three kata timeouts when that is longer. */
const RUN_DEADLINE_MS = 30_000;
const DETAIL_LIMIT = 50;
/**
 * Pages of closed items read per project for Recent (2,000 rows). Kata cannot filter or sort by
 * close time, so Recent reads every closed item and dates each by its close; past this cap the
 * list counts as cut off.
 */
const RECENT_PAGES = 10;
/** Pages of decision cards read (2,000 cards, open and closed); past this the list counts as cut off. */
const DECISION_PAGES = 10;
/** Pages of issues read per project for By initiative (2,000 rows, open and closed); past this the project counts as cut off. */
const WORK_PAGES = 10;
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
type Run = { config: Config; generation: number; signal: AbortSignal; kata: KataClient };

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
 * that is still current fills the cache. `onExpire` runs when a cached value's time is up, so an
 * open page reads it again. (Copied from mission-control@c265041.)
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
  const start = (force: boolean, run: Run, ttl: number, after?: Promise<unknown>) => {
    const scope = options.scopeOf(run.config);
    const promise: Promise<T> = (after ? after.catch(() => {}).then(() => options.load(force, run)) : options.load(force, run))
      .then(value => {
        if (options.isCurrent(run)) {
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
    clear() { cached = null; inflight = null; clearTimeout(expiry); },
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
   */
  let identity: { scope: string; tokenActor: string | null; at: number } | null = null;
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
      try { tokenActor = await kata.tokenActor(ref, signal); } catch (error) {
        return { writer: null, writesOff: `Writes are off: Kata did not say which actor they would be recorded as (${failureOf(error).message}).` };
      }
      identity = { scope: nonce, tokenActor, at: Date.now() };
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
  /** The read's deadline, so a slow Kata cannot hold a view for minutes. */
  const deadline = (run: Run) => AbortSignal.any([run.signal, AbortSignal.timeout(Math.max(RUN_DEADLINE_MS, run.config.kata.timeoutMs * 3))]);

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
        try {
          const { value, complete } = await read(run, deadline(run), force);
          ensureCurrent(run);
          const fetchedAt = Date.now();
          if (complete) {
            const record = { scope, value, fetchedAt };
            lastGood = record;
            await persist(key, () => isCurrent(run) ? record : undefined);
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
    for (const project of known.value) {
      try {
        const list = await run.kata.list({ project: project.name, status: "all", maxPages: WORK_PAGES }, signal);
        out.issues.push(...lean(list.issues));
        if (list.truncated) out.cut.push(project.name);
      } catch (error) {
        // One project that cannot be read leaves the rest; Kata being down fails the whole read.
        if (error instanceof KataError && error.kind !== "daemon_unavailable") out.failed.push(project.name);
        else throw error;
      }
    }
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
    for (const project of known.value.filter(item => !config.excludedProjects.includes(item.name))) {
      const list = await run.kata.list({ project: project.name, status: "closed", maxPages: RECENT_PAGES }, signal);
      // The newest close event per item, which dates the close when the item itself does not.
      const latest = new Map<string, KataCloseRow>();
      try {
        for (const row of await run.kata.closes(project.name, new Date(since).toISOString(), signal)) {
          // An item deleted from Kata keeps its close event, without an id.
          if (!row.issue) continue;
          const ref = `${project.name}#${row.issue}`;
          const seen = latest.get(ref);
          if (!seen || Date.parse(row.time) >= Date.parse(seen.time)) latest.set(ref, row);
        }
      } catch (error) {
        if (error instanceof KataError && error.kind !== "daemon_unavailable") out.auditFailed.push(project.name);
        else throw error;
      }
      out.closes.push(...latest);
      // An item that closes while the pages are read can land ahead of kata's cursor and be on no
      // page; its close event in the window names it, so it is read on its own, with its parent
      // from the links. One Kata no longer finds was deleted, so it is left out.
      const issues = [...list.issues];
      const listed = new Set(issues.map(issue => issue.qualified_id));
      for (const ref of latest.keys()) {
        if (listed.has(ref)) continue;
        try {
          const show = await run.kata.show(ref, signal);
          if (show.issue.status !== "closed") continue;
          issues.push(showIssue(show, ref));
        } catch (error) {
          if (error instanceof KataError && (error.code === "not_found" || error.exitCode === 4)) continue;
          if (error instanceof KataError && error.kind !== "daemon_unavailable") out.unread.push(ref);
          else throw error;
        }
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
    const list = await run.kata.list({ all: true, labels: [config.decisionLabel], status: "open", maxPages: DECISION_PAGES }, signal);
    return { value: { issues: lean(list.issues), truncated: list.truncated }, complete: !list.truncated };
  });
  const decisionsClosed = dataset<Decisions>("decisions-closed", async (run, signal) => {
    const { config } = run;
    const since = Date.now() - config.recentDays * 86_400_000;
    const closedAt = (issue: KataIssue) => { const at = issue.closed_at ? Date.parse(issue.closed_at) : NaN; return Number.isFinite(at) ? at : null; };
    const list = await run.kata.list({ all: true, labels: [config.decisionLabel], status: "closed", maxPages: DECISION_PAGES }, signal);
    // A closed card shows only when its close time is in the window; one without a usable close time is left out.
    return { value: { issues: lean(list.issues.filter(issue => (closedAt(issue) ?? 0) >= since)), truncated: list.truncated }, complete: !list.truncated };
  });
  const datasets = [projects, open, ready, work, recent, decisions, decisionsClosed];

  /** Coordinator threads by id, from bb; null when bb could not be read. */
  async function readThreads(ids: string[], signal: AbortSignal): Promise<Map<string, Coordinator> | null> {
    const unique = [...new Set(ids)];
    const found = new Map<string, Coordinator>();
    if (unique.length === 0) return found;
    try {
      const list = async (threadIds: string[], archived?: boolean) =>
        await bb.sdk.threads.list({ threadIds, includeHidden: true, limit: threadIds.length, ...(archived === undefined ? {} : { archived }), signal }) as ThreadRow[];
      const rows = new Map((await list(unique)).map(row => [row.id, row]));
      const missing = unique.filter(id => !rows.has(id));
      if (missing.length > 0) for (const row of await list(missing, true)) rows.set(row.id, row);
      for (const id of unique) found.set(id, classifyThread(id, rows.get(id)));
      return found;
    } catch (error) {
      bb.log.warn(`Reading coordinator threads failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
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
    items: [], initiatives: [], decisions: null,
    counts: { decisions: null, ready: null, "in-progress": null, blocked: null, initiatives: null, recent: null },
    ...extra,
  });

  async function view(tab: Tab, refresh: boolean, closed: boolean): Promise<TaskView> {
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
      const want = (part: UnavailablePart, set: { get: (run: Run, force: boolean) => Promise<Loaded<unknown>> }) =>
        needs.push({ part, load: () => set.get(run, refresh) });
      if (tab === "ready") { want("ready", ready); want("open", open); }
      if (tab === "in-progress" || tab === "blocked") want("open", open);
      if (tab === "initiatives") want("initiatives", work);
      if (tab === "recent") { want("recent", recent); want("open", open); }
      // The open list names each ticket's initiative.
      if (tab === "decisions") { want("decisions", decisions); want("open", open); want("decisions-closed", decisionsClosed); }
      const loaded = new Map<UnavailablePart, Loaded<unknown>>();
      for (const need of needs) {
        const result = await need.load();
        ensureCurrent(run);
        // The decision cards' closed history is extra: when it fails, an older copy is not shown and
        // never makes the fresh open cards look stale; only that section is unavailable.
        loaded.set(need.part, need.part === "decisions-closed" && result.state !== "ok" ? { ...result, value: null, fetchedAt: null, state: "error" } : result);
      }
      if (refresh) invalidate([tags.view]);
      const primary = loaded.get(needs[0]!.part)!;
      const value = <T>(part: UnavailablePart) => (loaded.get(part)?.value ?? null) as T | null;
      // By initiative's read of every issue, when cached, places the rows of other tabs under their initiative too.
      const data = viewData(value<Open>("open"), value<Ready>("ready"), value<Work>("initiatives") ?? work.cached(config)?.value ?? null, value<Recent>("recent"), value<Decisions>("decisions"), value<Decisions>("decisions-closed"));
      const unavailable = needs.filter(need => !loaded.get(need.part)!.value).map(need => need.part);
      const warnings: string[] = [];
      const recentValue = value<Recent>("recent");
      if (recentValue && recentValue.auditFailed.length > 0) {
        unavailable.push("close-details");
        warnings.push(`Close details could not be read for ${recentValue.auditFailed.join(", ")}.`);
      }
      const workValue = tab === "initiatives" ? value<Work>("initiatives") : null;
      let initiatives = workValue ? buildInitiatives(config, data, closed) : null;
      if (initiatives && config.threadKey && initiativeThreads(initiatives.nodes).length > 0) {
        const threads = await readThreads(initiativeThreads(initiatives.nodes), run.signal);
        ensureCurrent(run);
        if (threads) data.threads = threads;
        else { data.threadsUnavailable = true; unavailable.push("coordinators"); }
        initiatives = buildInitiatives(config, data, closed);
      }
      if (workValue && workValue.failed.length > 0) {
        warnings.push(`Kata could not read ${workValue.failed.join(", ")}, so every initiative's totals are partial.`);
      }
      if (workValue?.projects.error) {
        warnings.push("Kata's project list could not be read, so an older copy was used and every initiative's totals are partial.");
      }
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
        || (part === "initiatives" && Boolean(workValue && (workValue.failed.length > 0 || workValue.projects.error))));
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
      if (tab === "initiatives") return { ...base, initiatives: initiatives?.nodes ?? [] };
      if (tab === "decisions") return { ...base, decisions: decisionGroups(config, data) };
      return { ...base, items: tabItems(tab, config, data) ?? [] };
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

  async function readDetail(run: Run, ref: string): Promise<TaskDetail> {
    const { config } = run;
    const signal = deadline(run);
    const base: TaskDetail = {
      state: "ok", error: null, fetchedAt: null, item: null, body: null, comments: [], commentsTruncated: false,
      links: [], activity: [], activityDays: config.recentDays, activityError: null,
      // Set when the detail is served: who writes about this item would be recorded as, now.
      writer: null, writesOff: null, decision: null,
    };
    let show: KataShow;
    try {
      show = await run.kata.show(ref, signal);
    } catch (error) {
      if (!isCurrent(run)) throw new Superseded();
      return { ...base, state: "error", error: failureOf(error) };
    }
    ensureCurrent(run);
    let digest: KataDigest | null = null;
    let activityError: string | null = null;
    if (show.issue.project_id !== null) {
      try { digest = await run.kata.digest(show.issue.project_id, config.recentDays, signal); } catch (error) {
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
    if (decision) {
      decision.binding = replyBinding(show, config);
      const recovery = decision.answered && await reconcileDelivery(bb.storage.kv, show, config).catch(() => "unconfirmed");
      if (recovery) decision.recovery = recovery;
    }
    return {
      ...base,
      fetchedAt: Date.now(),
      item,
      decision,
      body: show.issue.body,
      comments: show.comments.map(comment => ({ author: comment.author, body: comment.body, at: comment.created_at })),
      commentsTruncated: show.commentsTruncated,
      links: detailLinks(show, ref, builder),
      activity: digest ? issueActivity(digest, show.issue.uid) : [],
      activityError,
    };
  }

  async function detail(ref: string, refresh: boolean): Promise<TaskDetail> {
    return withRun(async run => {
      if (missingSettings(run.config).length > 0) {
        return { state: "setup", error: null, fetchedAt: null, item: null, body: null, comments: [], commentsTruncated: false, links: [], activity: [], activityDays: run.config.recentDays, activityError: null, writer: null, writesOff: null, decision: null };
      }
      const result = await detailLoader(ref).get(run, run.config.cacheMs, refresh);
      if (refresh) invalidate([detailTag(ref)]);
      // The writer is worked out as the detail is served, so it is always the live one; only an
      // item that needs attention can be answered, so only then is Kata asked about the actor.
      // A decision card whose answer is posted but whose message is left can be finished too.
      const finishable = Boolean(result.decision?.answered && (result.decision.messageSet || result.decision.recovery));
      if (!result.item || result.item.status === "closed" || (!result.item.attention && !finishable)) return result;
      return { ...result, ...await writerState(run.config, run.kata, ref, refresh, deadline(run)) };
    });
  }

  // Writes: a comment, and Resolve (the comment, then clearing the attention value and message
  // with --if-match). They run one at a time, are never aborted once started, and check the
  // write scope before each kata launch instead.
  /** What the page showed: the writer of the detail read it acts on (scope, actor, attention key). */
  type Shown = { scope: string; actor: string; attentionKey: string };
  type Guarded = { revision: number; attention: string; message: string | null };
  type WriteRequest = ({ kind: "comment"; ref: string; body: string; requestId: string; guard?: Guarded }
    | ({ kind: "resolve"; ref: string; body: string; requestId: string } & Guarded)
    | ({ kind: "reply" } & ReplyInput)) & Shown;
  type Facts = { generation: number; route?: ReplyRoute };

  let writeQueue: Promise<unknown> = Promise.resolve();
  // Keep a Finish behind delivery for its own card, without blocking writes on other cards.
  const replies = new Map<string, Promise<WriteResult>>();
  function write(request: WriteRequest): Promise<WriteResult> {
    const facts: Facts = { generation: settingsGeneration };
    const enqueue = () => {
      const job = writeQueue.then(() => runWrite(request, facts));
      writeQueue = job.catch(() => {});
      return job;
    };
    if (request.kind !== "reply") return enqueue();
    const previous = replies.get(request.ref);
    const job = (previous ? previous.then(enqueue, enqueue) : enqueue()).then(async result => {
      const posted = finishHint(result);
      const route = facts.route;
      if (!route) return posted;
      // A different page can finish an already routed answer without owning its delivery.
      if (result.status === "ok" && marked(route.show, `${route.show.issue.short_id}.r${request.round}`)) {
        await route.kata.show(request.ref).then(show => reconcileDelivery(route.kv, show, route.config)).catch(() => {});
      }
      if (result.posted !== "yes") return posted;
      if (result.status !== "ok" && result.status !== "partial") return posted;
      return deliverReply(bb.sdk, request, posted, route);
    }).finally(() => {
      if (replies.get(request.ref) === job) replies.delete(request.ref);
    });
    replies.set(request.ref, job);
    return job;
  }

  /** A reply whose answer is posted but whose flag is not (known to be) cleared: Reply finishes it. */
  function finishHint(result: WriteResult): WriteResult {
    const unfinished = result.posted === "yes" && result.status === "partial";
    return unfinished ? { ...result, message: `${result.message} The answer is posted; press Reply again to finish the remaining step.` } : result;
  }

  async function runWrite(request: WriteRequest, facts: Facts): Promise<WriteResult> {
    const run = await startRun();
    const { config } = run;
    const { ref } = request;
    if (!writesEnabled(config)) {
      return { status: "error", step: null, posted: "no", message: "Writes are off: set writeActor, attentionKey and attentionValues.", fresh: null };
    }
    // The write lands only under the scope of the read it acts on, as the actor and on the
    // attention key that read showed: one queued behind others, one from a read under other
    // settings, or one whose scope expired writes nothing.
    let state: WriterState;
    try { state = await writerState(config, run.kata, ref); } catch (error) {
      return { status: "error", step: "preflight", posted: "no", message: `Nothing was written: ${failureOf(error).message}`, fresh: null };
    }
    const live = state.writer;
    if (!live || request.scope !== live.scope || request.actor !== live.actor || request.attentionKey !== live.attentionKey) {
      // The page reads the item and asks the token's identity again, so it picks up the live writer.
      identity = null;
      details.get(ref)?.clear();
      invalidate([detailTag(ref)]);
      const message = state.writesOff ? `Nothing was written. ${state.writesOff}`
        : !live ? "Nothing was written: writes are off. Set writeActor, attentionKey and attentionValues."
        : request.actor !== live.actor && request.scope === live.scope ? `Nothing was written: Kata would record it as ${live.actor}, not ${request.actor} as shown. Check the item and send again.`
        : "Nothing was written: the Kata settings changed, or the page was read too long ago. Check the item and send again.";
      return { status: "error", step: null, posted: "no", message, fresh: null };
    }
    /** Raised by the launch check below, before kata starts, so that step certainly did not run. */
    const settingsChanged = new KataError("refused", "the settings changed during the write");
    // Writes wait in kata's shared queue behind reads. Right before each kata process starts
    // (retries included), the scope must still be live; otherwise nothing more is sent. A change
    // of display settings alone keeps the scope, so it does not stop a write.
    const guardedClient = () => new KataClient({ ...config, writeActor: live.actor }, kataConnections, {
      beforeLaunch: async () => {
        if (lifetime.signal.aborted || scopeFor(await readConfig()) !== request.scope) throw settingsChanged;
      },
    });
    const kata = guardedClient();
    /** Trimmed for display and for comparing with what the page showed; guards use the raw values. */
    const freshOf = (meta: { revision: number; metadata: Record<string, string> }) => ({
      revision: meta.revision,
      attention: meta.metadata[config.attentionKey]?.trim() || null,
      attentionMessage: config.attentionMessageKey ? meta.metadata[config.attentionMessageKey]?.trim() || null : null,
    });
    type Step = "comment" | "attention" | "message";
    const DONE: Record<Step, string> = { comment: "comment posted", attention: "attention cleared", message: "message cleared" };
    const NOT_DONE: Record<Step, string> = { comment: "comment not posted", attention: "attention not cleared", message: "message not cleared" };
    const UNKNOWN: Record<Step, string> = { comment: "whether the comment was posted is not known", attention: "whether the attention was cleared is not known", message: "whether the message was cleared is not known" };
    /** The steps this write will take, in order; the ones done so far. */
    let planned: Step[] = ["comment"];
    const done: Step[] = [];
    let fresh: WriteResult["fresh"] = null;
    /** A reply's own answer (from the button) is already on the card: this send only clears. */
    let ownOnCard = false;
    /** Where another answer on the card came from, when this reply only clears under it. */
    let otherAnswer: string | null = null;
    /** Said with any result a reply gets under another source's answer: its own text was not posted. */
    const notPosted = () => request.kind === "reply" && otherAnswer && !ownOnCard
      ? ` An answer is already on the card (from ${otherAnswer}), so this text was not posted.` : "";
    const log = (step: string, outcome: string) => bb.log.info(`kata ${request.kind} ${ref}: ${step} ${outcome}`);
    /** Every step named: what was done, what failed or is unknown, and what was not tried. */
    const summary = (failed: Step, unknown: boolean, reason: string | null) => {
      const parts = [...ownOnCard ? ["answer already on the card"] : [], ...done.map(step => DONE[step]), unknown ? UNKNOWN[failed] : NOT_DONE[failed],
        ...planned.slice(planned.indexOf(failed) + 1).map(step => NOT_DONE[step])];
      const text = parts.join("; ");
      return `${text[0]!.toUpperCase()}${text.slice(1)}${reason ? ` (${reason})` : ""}.${unknown ? " Reload to check." : ""}`;
    };
    const stop = (step: Step, error: unknown): WriteResult => {
      const failure = failureOf(error);
      // Kata would have recorded the step as someone else: the page asks the identity again.
      if (error instanceof KataError && error.code === ACTOR_MISMATCH) identity = null;
      log(step, isIdempotencyMismatch(error) ? "idempotency mismatch" : failure.kind);
      // Kata already holds a different comment under this reply's key: an earlier send of this
      // reply was posted, with other text. This send posted nothing.
      if (step === "comment" && isIdempotencyMismatch(error)) {
        return {
          status: "error", step, posted: "no", reconcile: "mismatch", fresh,
          message: "Kata already has an earlier version of this reply, sent under the same request, so that version was posted and this one was not. Reload and check the comments, then start a new reply if you still need to.",
        };
      }
      // A write Kata may have received is never reported as not written.
      if (!certainlyNotWritten(error)) {
        return { status: "unknown", step, posted: step === "comment" ? "unknown" : done.includes("comment") || ownOnCard || request.kind !== "reply" ? "yes" : "no", message: summary(step, true, null), fresh };
      }
      const reason = failure.kind === "conflict" ? "the item changed" : request.kind === "reply" ? "Kata refused the write" : failure.message;
      // A clear that fails again under the reply's own answer: still posted, still to finish.
      if (done.length === 0 && !ownOnCard) {
        return failure.kind === "conflict"
          ? { status: "conflict", step, posted: "no", message: "The item changed; nothing was written.", fresh }
          : { status: "error", step, posted: "no", message: `Nothing was written: ${reason}`, fresh };
      }
      // Partial: a step of this send landed. Posted only when the answer on the card is this request's.
      return { status: "partial", step, posted: done.includes("comment") || ownOnCard || request.kind !== "reply" ? "yes" : "no", message: summary(step, false, reason) + notPosted(), fresh };
    };
    // A client that timed out remembers the outage. Reconcile through a fresh guarded client,
    // without repeating a mutation or assuming that an unanswered clear failed.
    const failedStep = async (step: Step, error: unknown): Promise<WriteResult> => {
      const result = stop(step, error);
      const route = facts.route;
      if (request.kind !== "reply" || !route?.expected || result.status !== "unknown") return result;
      try {
        route.kata = guardedClient();
        const shown = await route.kata.show(ref);
        const card = shown.issue;
        const record = await submission(route.kv, shown, config);
        if (record?.body !== route.expected || card.status !== "open" || !isDecision(card, config)
          || card.revision === null || replyBinding(shown, config) !== request.binding || !await route.current()) return result;
        const checked = freshOf({ revision: card.revision, metadata: card.metadata });
        if (!checked.attention && !Object.hasOwn(card.metadata, config.attentionMessageKey)) {
          return { status: "ok", posted: "yes", step: null, fresh: checked, message: "Kata confirmed the answer and cleared flag." };
        }
        return { status: "unknown", posted: "yes", step, fresh: checked, message: "Kata confirmed the posted answer. Review the remaining fields and use Finish. No delivery attempted." };
      } catch { return result; }
    };
    /** The actor Kata recorded the comment as, when it said. */
    let recordedAs: string | null = null;
    /**
     * Kata recorded a step as someone other than the actor shown: that is the truth reported, the
     * token's identity is asked again next time, and Resolve stops before its next step.
     */
    const otherActor = (step: Step, actor: string | null): WriteResult | null => {
      if (step === "comment") recordedAs = actor;
      if (actor === null || actor === request.actor) return null;
      identity = null;
      log(step, "recorded as another actor");
      const rest = planned.slice(planned.indexOf(step) + 1);
      const parts = [...done.map(each => each === step ? `${DONE[each]} as ${actor}, not as ${request.actor} as shown` : DONE[each]), ...rest.map(each => NOT_DONE[each])];
      const text = parts.join("; ");
      return {
        status: rest.length > 0 ? "partial" : "ok", step: rest[0] ?? null, posted: done.includes("comment") || ownOnCard || request.kind !== "reply" ? "yes" : "no", wroteAs: actor, fresh,
        message: `${text[0]!.toUpperCase()}${text.slice(1)}. Kata records writes with this token as ${actor}; check the Kata token and writeActor.`,
      };
    };
    const asWhom = () => recordedAs ? ` as ${recordedAs}` : "";
    const unreported = () => recordedAs ? "" : " Kata did not report as whom.";
    try {
      let meta: { revision: number; metadata: Record<string, string> };
      /** A reply's card comments, to find an answer already given for the round. */
      let comments: { body: string }[] = [];
      let commentsCut = false;
      try {
        if (request.kind === "reply") {
          // A reply reads the whole card: it must still be an open decision card, and the
          // revision, attention and round guard it like Resolve.
          const shown = await kata.show(ref);
          const card = showIssue(shown, ref);
          comments = shown.comments;
          commentsCut = shown.commentsTruncated;
          if (card.status !== "open" || !isDecision(card, config) || ref !== `${projectOf(card)}#${card.short_id}`) {
            log("preflight", "not an open decision card");
            return { status: "conflict", step: "preflight", posted: "no", message: "This is no longer an open decision card. Nothing was written.", fresh };
          }
          if (card.revision === null) throw new KataError("failed", "Kata did not report the card's revision");
          if (request.binding !== replyBinding(shown, config)) {
            return { status: "conflict", step: "preflight", posted: "no", message: "The card, requester or delivery settings changed. Review the card before replying. Nothing was written.", fresh };
          }
          facts.route = {
            config, kata, kv: bb.storage.kv, show: shown, uid: card.uid, requester: config.threadKey && card.metadata[config.threadKey],
            expected: null,
            current: async () => {
              const now = await readConfig();
              return facts.generation === run.generation && isCurrent(run) && scopeFor(now) === request.scope && now.threadKey === config.threadKey
                && now.decisionLabel === config.decisionLabel;
            },
            invalidate: () => { details.get(ref)?.clear(); invalidate([detailTag(ref)]); },
          };
          meta = { revision: card.revision, metadata: card.metadata };
        } else meta = await kata.meta(ref);
      } catch (error) {
        log("preflight", failureOf(error).kind);
        return { status: "error", step: "preflight", posted: "no", message: `Nothing was written: ${failureOf(error).message}`, fresh };
      }
      fresh = freshOf(meta);
      const value = fresh.attention;
      const message = fresh.attentionMessage;
      const rawValue = meta.metadata[config.attentionKey]!;
      const rawMessage = config.attentionMessageKey ? meta.metadata[config.attentionMessageKey] : undefined;
      const short = ref.slice(ref.indexOf("#") + 1);
      const hasMessage = rawMessage !== undefined && Boolean(config.attentionMessageKey);
      /**
       * A reply's answer for this round already on the card, from an earlier send of this reply or
       * from another path (the decision thread's chat): no second answer is posted. Whatever of the
       * flag and message is left is cleared under the same guards, or the reply is refused.
       */
      let existing: { body: string } | null = null;
      let guardedAnswer: string | undefined;
      /** Where the answer on the card came from, from its ledger line (`src chat`). */
      let source: string | null = null;
      if (request.kind === "reply") {
        const round = roundOf(meta.metadata);
        if (round === null) {
          log("preflight", "round unreadable");
          return { status: "conflict", step: "preflight", posted: "no", message: "The card's round cannot be read, so an answer could not name it. Nothing was written; answer in the decision thread.", fresh };
        }
        if (round !== request.round) {
          log("preflight", "another round");
          return { status: "conflict", step: "preflight", posted: "no", message: "The card is on another round of this decision now. Nothing was written; read the card again.", fresh };
        }
        existing = answerOf(comments, short, round);
        // This request's own answer: its ledger line carries this request's tag (an earlier send of
        // the same reply). Any other answer (chat, or a Reply from another page) is not this reply's.
        const lineOf = (comment: { body: string }) => comment.body.trimStart().split(/\r?\n/)[0]!;
        // This request's tag, or an earlier request's of the same reply (one a restart replaced). The
        // tag hashes the request id alone, never the write scope, so it survives new settings.
        const mineTags = new Set([request.requestId, ...request.priorRequestIds].map(requestTag));
        const tagged = (comment: { body: string }) => mineTags.has(/· req ([0-9a-f]{8})(?:\s|$)/.exec(lineOf(comment))?.[1] ?? "");
        const answers = comments.filter(comment => answerOf([comment], short, round) !== null);
        ownOnCard = answers.some(tagged);
        const other = answers.find(comment => !tagged(comment));
        const src = other ? /· src (\S+)/.exec(lineOf(other))?.[1] ?? null : null;
        source = other ? src === "button" ? "another Reply" : src === "chat" ? "chat" : "another source" : null;
        if (!ownOnCard) otherAnswer = source;
        const route = facts.route!;
        if (request.recovery) {
          const recovery = await reconcileDelivery(route.kv, route.show, config).catch(() => null);
          if (recovery !== request.recovery || request.body || request.attention !== null || request.message !== null
            || meta.revision !== request.revision || !existing) {
            return { status: "conflict", step: "preflight", posted: "no", fresh, message: "Delivery cannot be verified. Reload and check the card and thread." };
          }
          route.expected = existing.body;
          return { status: "ok", step: null, posted: "yes", fresh, message: "Answer already posted. No changes to the answer or flags." };
        }
        if (!existing && commentsCut) {
          log("preflight", "comments cut off");
          return { status: "error", step: "preflight", posted: "no", message: `Kata cut this card's comments off, so whether an answer for round ${round} is already on it cannot be checked. Nothing was written; answer in the decision thread.`, fresh };
        }
        if (existing && !value && !hasMessage) {
          log("preflight", "already answered");
          return { status: "conflict", step: "preflight", posted: ownOnCard ? "yes" : "no", message: `An answer for round ${round} is already on the card.`, fresh };
        }
        // Ownership decides whose draft was posted and who can deliver it. The stored
        // question and answer guard protects both clears regardless of the draft id.
        if (existing) {
          const original = await submission(route.kv, route.show, config).catch(() => null);
          if (original === null || (ownOnCard && !original)) {
            return { status: "conflict", step: "preflight", posted: ownOnCard ? "unknown" : "no", fresh, message: "The original question, requester or answer could not be verified. Check Kata and the thread. Nothing was cleared or sent." };
          }
          guardedAnswer = original?.body;
          if (ownOnCard) route.expected = existing.body;
        }
        if (!existing && !request.body.trim()) {
          return { status: "error", step: "preflight", posted: "no", message: "Nothing was written: write an answer first.", fresh };
        }
      }
      // A reply that finishes an answer already posted may find the flag cleared and only the message left.
      const flagged = Boolean(value && config.attentionValues.includes(value));
      if (!flagged && !(existing && !value)) {
        log("preflight", "not flagged");
        return { status: "conflict", step: "preflight", posted: "no", message: "The item changed: it no longer needs attention. Nothing was written.", fresh };
      }
      // A detail refresh can join an older read. Only this queued preflight checks the live request.
      const guard = request.kind === "comment" ? request.guard : request;
      if (guard && (meta.revision !== guard.revision || value !== guard.attention || message !== (guard.message?.trim() || null))) {
        log("preflight", "changed");
        return { status: "conflict", step: "preflight", posted: "no", message: "The item changed since it was read. Nothing was written; review it and try again.", fresh };
      }
      let body = request.kind === "reply" ? answerComment(short, request.round, request.body, requestTag(request.requestId)) : request.body;
      if (body.length > MAX_BODY) {
        return { status: "error", step: "preflight", posted: "no", message: `Nothing was written: the reply is too long for a Kata comment (${MAX_BODY.toLocaleString("en")} characters with its answer line and quoting).`, fresh };
      }
      // Kata's key: from the scope and the request id; a reply's also names the card and its round.
      let key = idempotencyKey(request.scope, request.kind === "reply" ? `${request.requestId}:${ref}:r${request.round}` : request.requestId);
      // Whether there is a message to clear is decided on the raw value: one of only spaces is cleared too.
      if (request.kind !== "comment") planned = [...existing ? [] : ["comment" as const], ...flagged ? ["attention" as const] : [], ...hasMessage ? ["message" as const] : []];

      if (!existing) {
        let onRefusal: (() => Promise<void>) | undefined;
        if (request.kind === "reply" && facts.route) {
          const guard = await bindSubmission(facts.route, request, key).catch(() => null);
          if (!guard) {
            return { status: "error", step: "preflight", posted: "no", fresh, message: "Could not bind this reply to the original card and answer. Nothing was written. Check Kata before retrying." };
          }
          onRefusal = guard.onRefusal;
          key = guard.commentKey;
          body = guard.body;
          facts.route.submittedTag = guard.tag;
          guardedAnswer = body;
        }
        if (facts.route) facts.route.expected = body;
        let receipt;
        try { receipt = await kata.comment(ref, body, key); } catch (error) {
          if (certainlyNotWritten(error) || isIdempotencyMismatch(error)) await onRefusal?.();
          return await failedStep("comment", error);
        }
        done.push("comment");
        log("comment", "posted");
        const commentAs = otherActor("comment", receipt.actor);
        if (commentAs) return commentAs;
        if (request.kind === "comment") return { status: "ok", step: null, posted: "yes", message: `Comment posted${asWhom()}.${unreported()}`, fresh };
      } else log("comment", "already on the card");

      // Kata keeps comments apart from the issue: posting one leaves the issue's revision as it
      // was (checked against kata 0.24). So the revision the user saw, confirmed by the preflight,
      // still guards the first unset: if anything changed the item since, including a new message
      // under the same attention value, --if-match fails and nothing is cleared. Were a Kata
      // version to bump the revision on a comment, this unset would fail as a conflict and the
      // result would be partial; a clear is never unguarded. Each unset also names the value it
      // clears, and the message unset runs only at the revision the first unset returned.
      let cleared;
      let revision: number | null = meta.revision;
      const guardFailure = (step: "attention" | "message"): WriteResult => ({
        status: "conflict", step, posted: done.includes("comment") || ownOnCard ? "yes" : "no", fresh,
        message: "The answer is on the card, but the original question, requester or answer could not be verified. Remaining fields were kept. Nothing was sent.",
      });
      if (planned.includes("attention")) {
        if (guardedAnswer && !await verifyClear(facts.route!, ref, guardedAnswer, meta.revision, !hasMessage).catch(() => false)) return guardFailure("attention");
        try { cleared = await kata.unset(ref, config.attentionKey, meta.revision, rawValue); } catch (error) { return await failedStep("attention", error); }
        revision = cleared.revision;
        done.push("attention");
        log("attention", "cleared");
        fresh = { revision: revision ?? fresh.revision, attention: null, attentionMessage: message };
        const attentionAs = otherActor("attention", cleared.actor);
        if (attentionAs) return attentionAs;
      }
      if (planned.includes("message")) {
        if (revision === null) return stop("message", new KataError("refused", "Kata did not report the revision to guard the message with"));
        if (guardedAnswer && !await verifyClear(facts.route!, ref, guardedAnswer, revision, true).catch(() => false)) return guardFailure("message");
        try { cleared = await kata.unset(ref, config.attentionMessageKey, revision, rawMessage!); } catch (error) { return await failedStep("message", error); }
        revision = cleared.revision;
        done.push("message");
        log("message", "cleared");
        fresh = { revision: revision ?? fresh.revision, attention: null, attentionMessage: null };
        const messageAs = otherActor("message", cleared.actor);
        if (messageAs) return messageAs;
      }
      if (existing && request.kind === "reply") {
        // The answer was already there: this send cleared what was left. The button's own answer
        // counts as this reply posted; another source's leaves this text unposted.
        return {
          status: "ok", step: null, posted: ownOnCard ? "yes" : "no", fresh,
          message: ownOnCard ? `The answer for round ${request.round} was already on the card. The flag is now cleared.`
            : request.body.trim() ? `An answer for round ${request.round} was already on the card (from ${source}), so this text was not posted; the flag is now cleared.`
            : `Flag cleared: the answer for round ${request.round} on the card is from ${source}.`,
        };
      }
      return {
        status: "ok", step: null, posted: "yes", fresh,
        message: request.kind === "reply" ? `Answer posted${asWhom()} and flag cleared.${unreported()}` : `Resolved: comment posted${asWhom()} and attention cleared.${unreported()}`,
      };
    } finally {
      // Whatever happened, the item and the lists it appears in are read again.
      details.get(ref)?.clear();
      for (const set of [open, ready, work, recent, decisions, decisionsClosed]) set.clear();
      invalidate([tags.view, detailTag(ref)]);
    }
  }

  settings.onChange(async () => {
    settingsGeneration++;
    generationAbort.abort(new Superseded());
    generationAbort = new AbortController();
    for (const set of datasets) set.clear();
    for (const loader of details.values()) loader.clear();
    details.clear();
    // Every change is seen by the scope, so settings switched away and back still issue a new one.
    try { scopes.scopeFor(writeSettings(await readConfig())); } catch { /* the next read sees it */ }
    bb.rpc.experimental_invalidateAll();
  });

  bb.onDispose(() => {
    lifetime.abort();
    for (const set of datasets) set.dispose();
    for (const loader of details.values()) loader.dispose();
  });

  bb.rpc.register(rpcContract, {
    view: ({ tab, refresh, closed }) => view(tab, refresh, closed),
    detail: ({ ref, refresh }) => detail(ref, refresh),
    links: async () => {
      const methods = await bb.sdk.plugins.experimental_discoverRpc({ pluginId: "mission-control" }).catch(() => []);
      return { missionControl: methods.some(method => method.pluginId === "mission-control") };
    },
    // Cheap and Kata-free, for Mission control's Reply link: whether a reply can go out at all.
    replyStatus: async () => {
      const config = await readConfig().catch(() => null);
      const enabled = config && writesEnabled(config) && missingSettings(config).length === 0;
      return {
        directReply: true as const,
        taskWrites: Boolean(enabled && config.attentionValues.includes("needs-human")),
        reply: Boolean(enabled && missingDecisionSettings(config).length === 0),
      };
    },
    comment: input => write({ kind: "comment", ...input }),
    guardedComment: ({ revision, attention, message, ...input }) => write({ kind: "comment", ...input, guard: { revision, attention, message } }),
    resolve: input => write({ kind: "resolve", ...input }),
    reply: (input): WriteResult | Promise<WriteResult> => input.binding ? write({ kind: "reply", ...input, binding: input.binding })
      : { status: "error", posted: "no", step: "preflight", fresh: null, message: "Update Tasks and Mission control and reload bb before replying. Nothing was written or sent." },
  }, { experimental_discoverable: true });

}
