import { createHash, randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract, tags, type Coordinator, type DiskUsage, type MachineDisk, type MissionSnapshot, type PrStatus, type UnavailablePart } from "./contract.ts";
import type { DiskCollector } from "./disk/collector.ts";
import { RexDyskCollector, RexSessions } from "./disk/rex-dysk.ts";
import { KataClient, KataConnections, KataError } from "./kata.ts";
import { ghCredential, ghExec, GithubReads, type GhCredential } from "./github.ts";
import { emptyPrs, groupPrs, linkedPrs } from "./prs.ts";
import { buildBoard, initiativeIndex } from "./model.ts";
import { missingKataSettings, parseConfig, settingsDescriptors, type Config, type DiskMachine } from "./settings.ts";
import { readCoordinators } from "./threads.ts";
import { readProviderUsage } from "./usage.ts";

const LAST_SNAPSHOT_KEY = "last-snapshot";
const DISK_CACHE_KEY = "disk-cache";
const INSTALLATION_KEY = "installation-id";
const USAGE_SALT_KEY = "usage-salt";
const SUGGESTIONS_TTL_MS = 5 * 60_000;
/** Starts every background refresh log line; the README documents the fields after it. */
const REFRESH_LOG = "mission-control refresh";
/** The least time one board read may take; three kata timeouts when that is longer. */
const RUN_DEADLINE_MS = 30_000;
/** How long disposal waits for rex sessions to be killed. */
const DISPOSE_CLEANUP_MS = 5000;

type Cached<T> = { value: T; at: number };
/** A stored value with the settings scope it was read under; another scope never sees it. */
type Scoped<T> = { scope: string; value: T };
type DiskState = { scope: string; machines: Record<string, MachineDisk> };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** Everything that changes what the board shows. Hashed, as it includes the token. */
// Leave widget-only settings and the refresh interval out to preserve the scope of the stored board.
const kataScope = ({ usageMachines: _usage, prs: _prs, refreshMs: _refresh, ...config }: Config) => hash({ boardVersion: 5, ...config, kata: { ...config.kata, timeoutMs: 0 }, cacheMs: 0, disk: null });
/** Everything that changes how disks are collected, apart from the machines themselves. */
const diskScope = (config: Config) => hash([config.disk.rexExecutable, config.disk.rexEnv, config.disk.dyskCommand]);
/** Disk results are keyed by everything that identifies a machine's data, not just its label. */
const machineKey = (machine: DiskMachine) => JSON.stringify([machine.label, machine.rexHost, machine.mounts ?? []]);

function emptySnapshot(state: MissionSnapshot["state"], extra: Partial<MissionSnapshot> = {}): MissionSnapshot {
  return {
    state, missingSettings: [], error: null, fetchedAt: null, truncated: false,
    now: [], next: [], standalone: [], awaitingCreator: [], blocked: [], other: [], decisions: [], requests: [], inactive: [], counters: { triage: null, decay: null },
    summary: { inFlight: 0, running: 0, waiting: 0, failed: 0, idle: 0, unstaffed: 0, other: 0, blocked: 0, needsYou: 0 },
    unavailable: [], warnings: [], ...extra,
  };
}

/**
 * One read: the settings and the settings generation they were read in, captured together, and
 * a signal that aborts when the settings change or the plugin unloads.
 */
type Run = { config: Config; generation: number; signal: AbortSignal };

/** A run whose settings changed before it finished; its caller reads again. */
class Superseded extends Error {
  constructor() {
    super("The settings kept changing while reading; try again.");
    this.name = "Superseded";
  }
}

/**
 * Share one in-flight load between concurrent callers and keep its result for `ttl` ms. Values
 * are kept with the scope of the settings they were read with, and a different scope is a miss.
 * A forced read waits for a non-forced load and then starts its own. Only a run
 * that is still current fills the cache, and never over what a load started after it cached, or
 * once `clear` ran after it started. `onExpire` runs when a cached value's time is up, so an open
 * page reads it again. `lifetimeOf` may shorten one value's time below `ttl`. A caller's `maxAge`
 * accepts only a younger cached value, without shortening the time of the value it loads.
 */
function cachedLoader<T>(options: {
  load: (force: boolean, run: Run) => Promise<T>;
  scopeOf: (config: Config) => string;
  isCurrent: (run: Run) => boolean;
  onExpire?: () => void;
  lifetimeOf?: (value: T) => number | undefined;
}) {
  let cached: (Cached<T> & { scope: string; ttl?: number }) | null = null;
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
          const lifetime = options.lifetimeOf?.(value);
          cached = { value, at: Date.now(), scope, ...lifetime === undefined ? {} : { ttl: lifetime } };
          clearTimeout(expiry);
          if (options.onExpire) (expiry = setTimeout(options.onExpire, Math.min(ttl, lifetime ?? ttl))).unref?.();
        }
        return value;
      })
      .finally(() => { if (inflight?.promise === promise) inflight = null; });
    inflight = { promise, forced: force, scope };
    return promise;
  };
  return {
    pendingFor(config: Config) { return inflight?.scope === options.scopeOf(config) ? inflight.promise : null; },
    /** The cached value when it belongs to `config`'s scope. */
    currentFor(config: Config) { return cached?.scope === options.scopeOf(config) ? cached.value : null; },
    clear() { cached = null; inflight = null; written = started; clearTimeout(expiry); },
    dispose() { clearTimeout(expiry); },
    get(run: Run, ttl: number, force: boolean, maxAge = ttl): Promise<T> {
      const scope = options.scopeOf(run.config);
      if (!force && cached?.scope === scope && Date.now() - cached.at < Math.min(maxAge, cached.ttl ?? ttl)) return Promise.resolve(cached.value);
      const joinable = inflight?.scope === scope ? inflight : null;
      if (joinable && (joinable.forced || !force)) return joinable.promise;
      return start(force, run, ttl, joinable?.promise);
    },
  };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define(settingsDescriptors);
  const lifetime = new AbortController();
  // Rex sessions are named per installation, so cleanup never touches another bb server's sessions.
  let installationId = await bb.storage.kv.get<string>(INSTALLATION_KEY);
  if (!installationId) {
    installationId = randomBytes(4).toString("hex");
    await bb.storage.kv.set(INSTALLATION_KEY, installationId);
  }
  const rexSessions = new RexSessions(installationId);
  // Salts the usage keys the page sees, so none can be matched against a guessed email or account key.
  let usageSalt = await bb.storage.kv.get<string>(USAGE_SALT_KEY);
  if (!usageSalt) {
    usageSalt = randomBytes(16).toString("hex");
    await bb.storage.kv.set(USAGE_SALT_KEY, usageSalt);
  }
  const readConfig = async () => parseConfig(await settings.get());
  const kataConnections = new KataConnections();
  const invalidate = (list: string[]) => { if (!lifetime.signal.aborted) bb.rpc.experimental_invalidate(list); };
  /** Bumped on every settings change; a run from an older generation never stores or changes shared state. */
  let settingsGeneration = 0;
  /** Aborted on every settings change, so the old settings' queued and running Kata calls stop. */
  let generationAbort = new AbortController();
  /** Every run reads the settings once, with the generation taken before the read. */
  const startRun = async (): Promise<Run> => {
    const generation = settingsGeneration;
    const signal = AbortSignal.any([lifetime.signal, generationAbort.signal]);
    return { config: await readConfig(), generation, signal };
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
   * Storage writes run one at a time, and each decides when it starts whether it still applies
   * (`value` returns undefined when not), so an older write never lands after a newer one.
   */
  let writes: Promise<void> = Promise.resolve();
  const persist = (key: string, value: () => unknown) => (writes = writes.then(async () => {
    const current = value();
    if (current !== undefined) await bb.storage.kv.set(key, current).catch(() => {});
  }));

  /** The last board suitable for alert fallback, with its settings scope. */
  let lastGood: Scoped<MissionSnapshot> | null = null;
  /** Board reads begun so far, and the one whose board `lastGood` holds: an older one never replaces it. */
  let boardsBegun = 0, boardSaved = 0;
  /** When the coordinator states a board carried over from the last good one expire. */
  const carriedUntil = new WeakMap<MissionSnapshot, number>();
  async function readLastGood(scope: string): Promise<MissionSnapshot | null> {
    if (!lastGood) {
      const stored = await bb.storage.kv.get<Scoped<MissionSnapshot>>(LAST_SNAPSHOT_KEY).catch(() => null) ?? null;
      // Another read may have stored a newer board while this one waited on storage.
      lastGood ??= stored;
    }
    return lastGood?.scope === scope && lastGood.value?.fetchedAt ? lastGood.value : null;
  }

  const indexes = new WeakMap<MissionSnapshot, ReturnType<typeof initiativeIndex>>();
  async function fetchSnapshot(run: Run): Promise<MissionSnapshot> {
    const { config } = run;
    // The whole board has a deadline, so a slow Kata cannot hold the read for minutes.
    const signal = AbortSignal.any([run.signal, AbortSignal.timeout(Math.max(RUN_DEADLINE_MS, config.kata.timeoutMs * 3))]);
    const scope = kataScope(config);
    const order = ++boardsBegun;
    const kata = new KataClient(config, kataConnections);
    const warnings: string[] = [];
    try {
      // Closed work supplies done counts. Read parents and descendants across project boundaries.
      const listRead = kata.list({ all: true, status: "all" }, signal);
      // Ready starts beside the list, which decides whether the board shows it: only with a lane
      // in Now. Its failure is settled here and reported only when it is shown. It reads with its
      // own kata client, so Kata found unavailable by Ready never stops the list.
      const readyRead = new KataClient(config, kataConnections).ready(signal).then(value => ({ value }), (error: Error) => ({ error }));
      const list = await listRead;
      ensureCurrent(run);
      const last = await readLastGood(scope);
      ensureCurrent(run);
      const unavailable: UnavailablePart[] = [];
      // A cut-off list still carries fresh answers and closures. Keep missing tickets from
      // this scope's last complete read in memory, with every total marked partial.
      const previous = last && indexes.get(last);
      const freshCount = list.issues.length;
      if (list.truncated && previous) {
        const refs = new Set(list.issues.map(issue => issue.qualified_id));
        const uids = new Set(list.issues.map(issue => issue.uid));
        for (const [ref, issue] of previous.issues) {
          if (!refs.has(ref) && !(issue.uid && uids.has(issue.uid))) list.issues.push(issue);
        }
      }
      const projectListStale = list.issues.length > freshCount;
      if (projectListStale) warnings.push("Tickets missing from this read use their last known state.");
      const index = initiativeIndex(config, list, projectListStale);
      const threadIds = [...index.owners.keys()];
      const lastKnown = new Map<string, Coordinator>();
      for (const root of last?.now ?? []) {
        if (root.coordinator) lastKnown.set(root.coordinator.threadId, root.coordinator);
        for (const { activity } of root.deliveries) if (activity) lastKnown.set(activity.threadId, activity);
      }
      // Start bb before the optional preview can consume the remaining board deadline.
      const coordinators = readCoordinators(bb.sdk, threadIds, signal)
        .catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
      const preview = [...index.lanes.values()].some(item => item.lane === "now") ? readyRead.then(read => {
        if ("value" in read) return read.value;
        warnings.push(`Ready tasks could not be read. ${read.error.message}`);
        return null;
      }) : undefined;
      const [result, ready] = await Promise.all([coordinators, preview]);
      ensureCurrent(run);
      // Check fallback age after both reads settle. A slow preview can outlast the carry period.
      const read = result instanceof Error ? null : result;
      let carryUntil: number | null = null;
      if (result instanceof Error) {
        unavailable.push("coordinators");
        const expires = last?.fetchedAt ? last.fetchedAt + 2 * config.cacheMs : 0;
        if (Date.now() < expires) carryUntil = expires;
        warnings.push(`Reading owner threads failed${carryUntil ? "; showing their last known state" : ""}: ${result.message}`);
      }
      if (ready?.truncated) warnings.push("Kata returned only part of the Ready list. Higher priority tasks may be missing.");
      // A partial read shows only what the current rows prove. Carry old states only on total failure.
      const threads = read?.coordinators ?? (carryUntil ? lastKnown : new Map<string, Coordinator>());
      const workerGapsOnly = read && !read.partial.size && read.workersUnread.size > 0;
      if (read && (read.partial.size || read.workersUnread.size)) {
        unavailable.push("coordinators");
        warnings.push("Some owner threads or their workers could not be read completely.");
      }
      const board = buildBoard({
        ready, nowRows: read?.nowRows, workerWaits: read?.workerWaits,
        index, config, threads, threadsUnavailable: !read, unavailable, fetchedAt: Date.now(),
      });
      const snapshot: MissionSnapshot = { state: "ok", missingSettings: [], error: null, ...board, warnings: [...board.warnings, ...warnings] };
      indexes.set(snapshot, index);
      if (carryUntil !== null) carriedUntil.set(snapshot, carryUntil);
      // Ready is optional. Persist fresh alerts and their resolution even if previews failed.
      const missingParts = snapshot.unavailable.filter(part => part !== "ready" && !(part === "coordinators" && workerGapsOnly));
      if (isCurrent(run) && missingParts.length === 0 && !snapshot.truncated && order > boardSaved) {
        const record = { scope, value: snapshot };
        boardSaved = order;
        lastGood = record;
        await persist(LAST_SNAPSHOT_KEY, () => isCurrent(run) && boardSaved === order ? record : undefined);
      }
      ensureCurrent(run);
      return snapshot;
    } catch (error) {
      if (error instanceof Superseded) throw error;
      const failure = error instanceof KataError ? { kind: error.kind, message: error.message }
        : { kind: "failed" as const, message: error instanceof Error ? error.message : String(error) };
      bb.log.warn(`Kata read failed: ${failure.message}`);
      const last = await readLastGood(scope);
      ensureCurrent(run);
      if (!last) return emptySnapshot("error", { error: failure });
      // Only the rendered board persists across reloads. Keep its counts but mark both lanes partial.
      const partial = (item: MissionSnapshot["now"][number]) => ({ ...item, totals: { ...item.totals, partial: true } });
      return { ...last, now: last.now.map(partial), next: last.next.map(partial), inactive: [], state: "stale", error: failure };
    }
  }

  /** The badge's count from the last board that had one; a failed read without a board leaves it alone. */
  let badgeCount: Scoped<number> | null = null;
  /** Whether the last board read failed without a board. Kept across settings changes, until a read succeeds. */
  let readFailed = false;
  // Decision cards need the user as much as blocked work does.
  const countOf = ({ summary }: MissionSnapshot) => summary.blocked + summary.needsYou;

  const snapshots = cachedLoader({
    load: async (_force, run) => {
      const snapshot = await fetchSnapshot(run);
      readFailed = snapshot.state === "error";
      if (!readFailed) badgeCount = { scope: kataScope(run.config), value: countOf(snapshot) };
      invalidate([tags.badge]);
      return snapshot;
    },
    scopeOf: kataScope, isCurrent,
    onExpire: () => invalidate([tags.snapshot, tags.badge]),
    // A board carrying coordinator states is kept no longer than they may be shown.
    lifetimeOf: snapshot => carriedUntil.has(snapshot) ? Math.max(0, carriedUntil.get(snapshot)! - Date.now()) : undefined,
  });

  function missionSnapshot(refresh: boolean): Promise<MissionSnapshot> {
    return withRun(async run => {
      const missingSettings = missingKataSettings(run.config);
      if (missingSettings.length > 0) return emptySnapshot("setup", { missingSettings });
      const snapshot = await snapshots.get(run, run.config.cacheMs, refresh);
      if (refresh) invalidate([tags.snapshot]);
      return snapshot;
    });
  }

  // Keep the navigation badge current while the page is closed: read the board every `refreshMs`.
  // A refresh due while the last one runs is dropped, and every start, finish and drop is logged.
  // The ids are unique across reloads, so a log never pairs lines of two loads.
  const refreshIds = randomBytes(3).toString("hex");
  let refreshCount = 0;
  let refreshing: { id: string; at: number } | null = null;
  const refreshMs = (refresh: { at: number }) => Math.round(performance.now() - refresh.at);
  function finishRefresh(result: MissionSnapshot["state"] | "aborted") {
    if (!refreshing) return;
    bb.log.info(`${REFRESH_LOG} event=finish id=${refreshing.id} ms=${refreshMs(refreshing)} result=${result}`);
    refreshing = null;
  }
  async function refreshBoard() {
    if (refreshing) {
      bb.log.warn(`${REFRESH_LOG} event=drop running_id=${refreshing.id} running_ms=${refreshMs(refreshing)}`);
      return;
    }
    refreshing = { id: `${refreshIds}-${++refreshCount}`, at: performance.now() };
    bb.log.info(`${REFRESH_LOG} event=start id=${refreshing.id}`);
    try {
      const state = await withRun(async run => {
        if (missingKataSettings(run.config).length > 0) return "setup";
        // Never a cached board, but a page's read in progress is joined. The load invalidates the badge.
        const snapshot = await snapshots.get(run, run.config.cacheMs, false, 0);
        invalidate([tags.snapshot]);
        return snapshot.state;
      });
      finishRefresh(state);
    } catch (error) {
      // Unloading has already logged this refresh as aborted, and bb may be gone.
      if (lifetime.signal.aborted) return;
      bb.log.warn(`Background refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      finishRefresh("error");
    }
  }

  // bb's schedules are cron, so nothing under a minute; a service with a timer runs until unload.
  let refreshTimer: { every: number; handle: NodeJS.Timeout } | null = null;
  function setRefreshTimer(every: number) {
    if (refreshTimer?.every === every) return;
    clearInterval(refreshTimer?.handle);
    refreshTimer = { every, handle: setInterval(() => void refreshBoard(), every) };
  }
  bb.background.service("refresh", {
    async start(signal) {
      await withRun(async run => {
        ensureCurrent(run);
        if (!signal.aborted) setRefreshTimer(run.config.refreshMs);
      });
      if (signal.aborted) return;
      // The first refresh runs at once, so the badge is current soon after bb starts.
      void refreshBoard();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      clearInterval(refreshTimer?.handle);
      refreshTimer = null;
    },
  });

  // Keep private rows in memory only. A changed gh executable or login retires the entire loader,
  // including its in-flight reads, without disturbing the board or its persisted snapshot.
  function prLoader(scope: string, executable: string) {
    const retired = new AbortController();
    const github = new GithubReads(ghExec(executable));
    let previous: PrStatus | null = null;
    const loader = cachedLoader<PrStatus>({
      scopeOf: () => scope, isCurrent: (run): boolean => isCurrent(run) && prs?.loader === loader,
      onExpire: () => invalidate([tags.prs]),
      load: async (force, run) => {
        const { config } = run;
        const { days, limit } = config.prs;
        if (!executable) return { ...emptyPrs(days, "setup"), setup: "off" };
        if (missingKataSettings(config).length) return emptyPrs(days, "error");
        retired.signal.throwIfAborted();
        // Retry can join a header refresh, but must not restart the board's expiry timer.
        const existing = snapshots.pendingFor(config) ?? (force ? snapshots.currentFor(config) : null);
        const board = await (existing ?? snapshots.get(run, config.cacheMs, false));
        ensureCurrent(run);
        retired.signal.throwIfAborted();
        const current = AbortSignal.any([run.signal, retired.signal]);
        const index = indexes.get(board);
        const signal = AbortSignal.any([current, AbortSignal.timeout(Math.max(RUN_DEADLINE_MS, config.kata.timeoutMs * 3))]);
        const links = await linkedPrs(new KataClient(config, kataConnections), config.excludedLabels, signal, index)
          .catch(() => null);
        ensureCurrent(run);
        retired.signal.throwIfAborted();
        if (!links) return previous?.fetchedAt && (previous.active.length || previous.merged.length)
          ? { ...previous, state: "stale", failed: 1 } : emptyPrs(days, "error");
        const result = await github.read(links.targets, current, previous);
        ensureCurrent(run);
        // Without gh or its login, no earlier rows are shown.
        if (result.setup) {
          previous = null;
          return { ...emptyPrs(days, "setup"), setup: result.setup };
        }
        const failed = result.failed + links.failed;
        const incompleteAncestry = !index || board.truncated || board.unavailable.includes("work");
        // Only the reserved slot in a group can expire before a lower-ranked candidate.
        const groups = groupPrs(result.rows, limit + 1, days);
        const state = result.stale ? "stale" : failed && !result.read ? "error"
          : failed || incompleteAncestry || links.truncated ? "partial" : "ok";
        previous = {
          ...groups, state, failed, malformed: links.malformed, days, incompleteAncestry, truncated: links.truncated, retryAt: result.retryAt,
          fetchedAt: result.stale ? previous?.fetchedAt ?? null : state === "error" ? null : Date.now(),
        };
        return previous;
      },
    });
    return { scope, loader, dispose() { retired.abort(new Superseded()); loader.dispose(); } };
  }
  let prs: ReturnType<typeof prLoader> | undefined;
  // Concurrent calls share one `gh auth token` run per executable.
  let credentialRead: { executable: string; promise: Promise<GhCredential> } | null = null;
  function credentialOf(executable: string): Promise<GhCredential> {
    if (credentialRead?.executable !== executable) {
      const promise = ghCredential(executable, lifetime.signal)
        .finally(() => { if (credentialRead?.promise === promise) credentialRead = null; });
      credentialRead = { executable, promise };
    }
    return credentialRead.promise;
  }
  const prStatus = (refresh: boolean) => withRun(async run => {
    const { config } = run;
    // The login is part of the scope: another account, or none, never sees the rows or backoff
    // of the last one. Without gh or its login, the loader is dropped with its rows and backoff.
    const credential = config.prs.executable ? await credentialOf(config.prs.executable) : null;
    ensureCurrent(run);
    if (credential && "setup" in credential) {
      prs?.dispose();
      prs = undefined;
      if (refresh) invalidate([tags.prs]);
      return { ...emptyPrs(config.prs.days, "setup"), setup: credential.setup };
    }
    const scope = hash([kataScope(config), config.prs, credential?.fingerprint ?? null]);
    if (prs?.scope !== scope) {
      prs?.dispose();
      prs = prLoader(scope, config.prs.executable);
    }
    const current = prs;
    const value = await current.loader.get(run, config.cacheMs, refresh);
    ensureCurrent(run);
    if (current !== prs) throw new Superseded();
    ensureCurrent(run);
    if (refresh) invalidate([tags.prs]);
    const groups = groupPrs([...value.active, ...value.merged], config.prs.limit, value.days);
    if (value.state === "stale" && !groups.active.length && !groups.merged.length) {
      return { ...value, ...groups, state: "error" as const };
    }
    return { ...value, ...groups };
  });

  const usage = cachedLoader({
    load: (force, run) => readProviderUsage(bb.sdk, { refresh: force, signal: run.signal, machines: run.config.usageMachines, salt: usageSalt }),
    scopeOf: config => hash(config.usageMachines), isCurrent,
    onExpire: () => invalidate([tags.usage]),
  });

  // Disk: results are cached per machine. Stale machines are collected in the background and the
  // page's reads are invalidated when that finishes; a refresh collects and waits. The cache is
  // scoped to the rex settings: when they change, cached results, the error and running
  // collections are dropped.
  /** A collector for one run, with rex's executable and environment fixed from `config`. */
  const collectorFor = (config: Config): DiskCollector => new RexDyskCollector({
    rexExecutable: config.disk.rexExecutable, env: config.disk.rexEnv, dyskCommand: config.disk.dyskCommand, timeoutMs: config.disk.timeoutMs,
  }, rexSessions);
  let diskState: DiskState | null = null;
  let diskError: string | null = null;
  let diskGeneration = 0;
  const diskInflight = new Map<string, Promise<void>>();
  let diskExpiry: NodeJS.Timeout | undefined;
  const suggestions = cachedLoader({
    load: async (_force, run) => {
      try { return await collectorFor(run.config).suggestTargets?.({ signal: lifetime.signal }) ?? []; } catch { return []; }
    },
    scopeOf: diskScope, isCurrent,
  });
  const placeholder = (label: string): MachineDisk => ({
    label, status: "ok", message: null, filesystems: [], collectedAt: null, checkedAt: null, refreshing: false,
  });

  function resetDisk(scope: string) {
    diskState = { scope, machines: {} };
    diskError = null;
    diskGeneration++;
    diskInflight.clear();
    suggestions.clear();
  }

  /**
   * The disk cache for the run's rex settings. Throws `Superseded` instead of touching the cache when `check` finds the settings changed
   * meanwhile: by default any change; a collection only minds changes to the disk settings.
   */
  async function diskCache(run: Run, check: (run: Run) => void = ensureCurrent): Promise<Record<string, MachineDisk>> {
    const { config } = run;
    const scope = diskScope(config);
    if (!diskState) {
      const stored = await bb.storage.kv.get<DiskState>(DISK_CACHE_KEY).catch(() => null) ?? null;
      check(run);
      diskState ??= stored;
    }
    check(run);
    if (diskState?.scope !== scope || typeof diskState.machines !== "object") resetDisk(scope);
    return diskState!.machines;
  }

  /** A failed collection keeps the last good filesystems and their age. */
  function mergeDisk(previous: MachineDisk | undefined, next: MachineDisk): MachineDisk {
    if (next.status === "ok" || !previous?.collectedAt) return next;
    return { ...next, filesystems: previous.filesystems, collectedAt: previous.collectedAt };
  }

  /**
   * Ask the page to read again when the first configured machine's cached result expires.
   * Machines being collected are left out: finishing their collection already asks for a read.
   */
  function scheduleDiskExpiry(config: Config, cache: Record<string, MachineDisk>) {
    clearTimeout(diskExpiry);
    const checked = config.disk.machines
      .filter(machine => !diskInflight.has(machineKey(machine)))
      .map(machine => cache[machineKey(machine)]?.checkedAt).filter((at): at is number => typeof at === "number");
    if (checked.length === 0) return;
    const due = Math.min(...checked) + config.disk.cacheMs - Date.now();
    if (due > 0) (diskExpiry = setTimeout(() => invalidate([tags.disk]), due)).unref?.();
  }

  function collectDisk(run: Run, targets: readonly DiskMachine[]): Promise<void> {
    const { config } = run;
    const waits = targets.flatMap(target => diskInflight.get(machineKey(target)) ?? []);
    const pending = targets.filter(target => !diskInflight.has(machineKey(target)));
    if (pending.length > 0) {
      const generation = diskGeneration;
      // A change to other settings keeps a collection that may have taken minutes.
      const sameDisk = () => { if (generation !== diskGeneration || lifetime.signal.aborted) throw new Superseded(); };
      const collector = collectorFor(config);
      let job: Promise<void> | null = null;
      job = (async () => {
        try {
          const before = await diskCache(run, sameDisk);
          let results: MachineDisk[];
          let error: string | null = null;
          try {
            results = await collector.collect(pending, { signal: lifetime.signal });
          } catch (failure) {
            error = failure instanceof Error ? failure.message : String(failure);
            // Mark the attempt so a failing collector is not retried on every read.
            results = pending.map(target => ({ ...before[machineKey(target)] ?? placeholder(target.label), checkedAt: Date.now(), refreshing: false }));
          }
          // The disk settings changed while collecting: these results belong to the old ones.
          if (generation !== diskGeneration) return;
          const cache = await diskCache(run, sameDisk);
          diskError = error;
          pending.forEach((target, index) => {
            const key = machineKey(target);
            cache[key] = mergeDisk(cache[key], results[index]!);
          });
          await persist(DISK_CACHE_KEY, () => generation === diskGeneration ? diskState : undefined);
          scheduleDiskExpiry(config, cache);
        } catch (failure) {
          if (failure instanceof Superseded) return;
          bb.log.warn(`Disk collection failed: ${failure instanceof Error ? failure.message : String(failure)}`);
        } finally {
          for (const target of pending) if (diskInflight.get(machineKey(target)) === job) diskInflight.delete(machineKey(target));
        }
      })();
      for (const target of pending) diskInflight.set(machineKey(target), job);
      waits.push(job);
    }
    return Promise.all(waits).then(() => {});
  }

  const diskUsage = (refresh: boolean, machine?: string) => withRun(run => readDisk(run, refresh, machine));

  async function readDisk(run: Run, refresh: boolean, machine?: string): Promise<DiskUsage> {
    const { config } = run;
    const machines = config.disk.machines;
    if (machines.length === 0) return { machines: [], error: null, suggestions: await suggestions.get(run, SUGGESTIONS_TTL_MS, refresh) };
    const cache = await diskCache(run);
    // Machines that are no longer configured leave the cache; only a current read decides that.
    const keep = new Set(machines.map(machineKey));
    for (const key of Object.keys(cache)) if (!keep.has(key)) delete cache[key];
    if (refresh) {
      await collectDisk(run, machine ? machines.filter(item => item.label === machine) : machines);
      ensureCurrent(run);
      invalidate([tags.disk]);
    } else {
      const stale = machines.filter(item => {
        const checkedAt = cache[machineKey(item)]?.checkedAt;
        return !diskInflight.has(machineKey(item)) && (!checkedAt || Date.now() - checkedAt >= config.disk.cacheMs);
      });
      if (stale.length > 0) void collectDisk(run, stale).then(() => invalidate([tags.disk]));
    }
    const current = await diskCache(run);
    // A read served from the cache, including one stored before a reload, still expires on time.
    scheduleDiskExpiry(config, current);
    return {
      machines: machines.map(item => ({ ...current[machineKey(item)] ?? placeholder(item.label), label: item.label, refreshing: diskInflight.has(machineKey(item)) })),
      error: diskError,
      suggestions: [],
    };
  }

  settings.onChange(async () => {
    settingsGeneration++;
    generationAbort.abort(new Superseded());
    kataConnections.http.close();
    generationAbort = new AbortController();
    snapshots.clear();
    prs?.dispose();
    prs = undefined;
    usage.clear();
    suggestions.clear();
    const generation = settingsGeneration;
    const config = await readConfig().catch(() => null);
    // A new interval applies at once, counted from now; before the service starts, it reads its own.
    if (config && generation === settingsGeneration && refreshTimer) setRefreshTimer(config.refreshMs);
    if (config && generation === settingsGeneration && diskState && diskState.scope !== diskScope(config)) {
      resetDisk(diskScope(config));
      const generation = diskGeneration;
      await persist(DISK_CACHE_KEY, () => generation === diskGeneration ? diskState : undefined);
    }
    bb.rpc.experimental_invalidateAll();
  });

  bb.onDispose(async () => {
    lifetime.abort();
    finishRefresh("aborted");
    kataConnections.http.close();
    snapshots.dispose();
    prs?.dispose();
    usage.dispose();
    clearTimeout(diskExpiry);
    await rexSessions.drain(DISPOSE_CLEANUP_MS);
  });

  bb.rpc.register(rpcContract, {
    prStatus: ({ refresh }) => prStatus(refresh),
    missionSnapshot: ({ refresh }) => missionSnapshot(refresh),
    badge: async () => {
      const config = await readConfig();
      const scope = kataScope(config);
      if (badgeCount?.scope === scope) return { count: badgeCount.value, failed: false };
      const last = await readLastGood(scope);
      return last ? { count: countOf(last), failed: false } : { count: null, failed: readFailed && missingKataSettings(config).length === 0 };
    },
    providerUsage: ({ refresh }) => withRun(async run => {
      // A settings change while reading aborts the read; withRun then reads again with the new settings.
      const value = await usage.get(run, run.config.cacheMs, refresh).catch(error => {
        ensureCurrent(run);
        // A failed forced read must not leave the page on the old reading as if current: drop the
        // cache and invalidate, so the page reads again and shows the failure beside its kept data.
        if (refresh) { usage.clear(); invalidate([tags.usage]); }
        throw error;
      });
      ensureCurrent(run);
      if (refresh) invalidate([tags.usage]);
      return value;
    }),
    diskUsage: ({ refresh, machine }) => diskUsage(refresh, machine),
  }, { experimental_discoverable: true });
}
