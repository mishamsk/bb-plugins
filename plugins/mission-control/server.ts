import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract, tags, type DiskUsage, type MachineDisk, type MissionSnapshot } from "./contract.ts";
import type { DiskCollector } from "./disk/collector.ts";
import { RexDyskCollector, RexSessions } from "./disk/rex-dysk.ts";
import { mapLimit } from "./exec.ts";
import { KataClient, KataError, type KataList, type KataShow } from "./kata.ts";
import { buildBoard, type AttentionHits } from "./model.ts";
import { missingKataSettings, parseConfig, settingsDescriptors, type Config, type DiskMachine } from "./settings.ts";
import { readCoordinators } from "./threads.ts";
import { readProviderUsage } from "./usage.ts";

const LAST_SNAPSHOT_KEY = "last-snapshot";
const DISK_CACHE_KEY = "disk-cache";
const INSTALLATION_KEY = "installation-id";
/** How long disposal waits for rex sessions to be killed. */
const DISPOSE_CLEANUP_MS = 5000;
const SUGGESTIONS_TTL_MS = 5 * 60_000;
const KATA_CONCURRENCY = 4;

type Cached<T> = { value: T; at: number };

function emptySnapshot(state: MissionSnapshot["state"], extra: Partial<MissionSnapshot> = {}): MissionSnapshot {
  return {
    state, missingSettings: [], error: null, fetchedAt: null, truncated: false,
    now: [], next: [], blocked: [], other: [], counters: { triage: null, decay: null },
    summary: { inFlight: 0, running: 0, idle: 0, waiting: 0, unstaffed: 0, blocked: 0 },
    warnings: [], ...extra,
  };
}

/** Share one in-flight load between concurrent callers and keep its result for `ttl` ms. */
function cachedLoader<T>(load: (force: boolean) => Promise<T>) {
  let cached: Cached<T> | null = null;
  let inflight: Promise<T> | null = null;
  return {
    get current() { return cached; },
    clear() { cached = null; },
    async get(ttl: number, force: boolean): Promise<T> {
      if (!force && cached && Date.now() - cached.at < ttl) return cached.value;
      inflight ??= load(force).then(value => { cached = { value, at: Date.now() }; return value; }).finally(() => { inflight = null; });
      return inflight;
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
  bb.onDispose(async () => {
    lifetime.abort();
    await rexSessions.drain(DISPOSE_CLEANUP_MS);
  });
  let config: Config = parseConfig(await settings.get());
  const loadConfig = async () => (config = parseConfig(await settings.get()));
  const kata = new KataClient(() => config);

  async function fetchSnapshot(config: Config): Promise<MissionSnapshot> {
    const signal = lifetime.signal;
    const warnings: string[] = [];
    const lane = (value: string) => ({
      project: config.project, status: "open" as const,
      labels: config.initiativeLabel ? [config.initiativeLabel] : [],
      noLabels: config.excludedLabels, meta: [`${config.laneKey}=${value}`],
    });
    const counter = async (name: string, enabled: boolean, filters: Parameters<KataClient["list"]>[0]) => {
      if (!enabled) return null;
      try {
        const list = await kata.list({ ...filters, includeTotal: true, limit: 1 }, signal);
        return list.total ?? list.issues.length;
      } catch (error) {
        warnings.push(`The ${name} counter failed: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    };
    try {
      // The Now list goes first: when Kata is unreachable it fails alone instead of four calls at once.
      const now = await kata.list(lane(config.laneNowValue), signal);
      const [next, triage, decay] = await Promise.all([
        config.laneNextValue ? kata.list(lane(config.laneNextValue), signal) : Promise.resolve<KataList | null>(null),
        counter("triage", Boolean(config.ideaLabel && config.stageKey && config.triageStageValue), {
          project: config.project, labels: [config.ideaLabel], status: "open", meta: [`${config.stageKey}=${config.triageStageValue}`],
        }),
        counter("decay", Boolean(config.decayKey), { project: config.project, status: "open", meta: [config.decayKey] }),
      ]);
      const shows = new Map<string, KataShow | Error>(await mapLimit(now.issues, KATA_CONCURRENCY, async issue =>
        [issue.qualified_id, await kata.show(issue.qualified_id, signal).catch((error: unknown) =>
          error instanceof Error ? error : new Error(String(error)))] as const));
      const attention: AttentionHits[] = config.attentionKey
        ? await mapLimit(config.attentionValues, KATA_CONCURRENCY, async value => {
          try {
            return { value, issues: (await kata.list({ all: true, meta: [`${config.attentionKey}=${value}`] }, signal)).issues };
          } catch (error) {
            warnings.push(`Reading "${value}" items failed: ${error instanceof Error ? error.message : String(error)}`);
            return { value, issues: [] };
          }
        })
        : [];
      const threadIds = config.threadKey
        ? now.issues.map(issue => issue.metadata[config.threadKey]?.trim()).filter((id): id is string => Boolean(id))
        : [];
      const threads = await readCoordinators(bb.sdk, threadIds, signal).catch(error => {
        warnings.push(`Reading coordinator threads failed: ${error instanceof Error ? error.message : String(error)}`);
        return new Map();
      });
      const board = buildBoard({ config, now, next, shows, attention, threads, counters: { triage, decay }, fetchedAt: Date.now() });
      const snapshot: MissionSnapshot = { state: "ok", missingSettings: [], error: null, ...board, warnings: [...board.warnings, ...warnings] };
      await bb.storage.kv.set(LAST_SNAPSHOT_KEY, snapshot).catch(() => {});
      return snapshot;
    } catch (error) {
      const failure = error instanceof KataError ? { kind: error.kind, message: error.message }
        : { kind: "failed" as const, message: error instanceof Error ? error.message : String(error) };
      bb.log.warn(`Kata read failed: ${failure.message}`);
      const last = snapshots.current?.value.fetchedAt ? snapshots.current.value : await bb.storage.kv.get<MissionSnapshot>(LAST_SNAPSHOT_KEY);
      return last?.fetchedAt ? { ...last, state: "stale", error: failure } : emptySnapshot("error", { error: failure });
    }
  }

  const snapshots = cachedLoader(async () => {
    const snapshot = await fetchSnapshot(config);
    if (!lifetime.signal.aborted) bb.rpc.experimental_invalidate([tags.badge]);
    return snapshot;
  });

  async function missionSnapshot(refresh: boolean): Promise<MissionSnapshot> {
    await loadConfig();
    const missingSettings = missingKataSettings(config);
    if (missingSettings.length > 0) return emptySnapshot("setup", { missingSettings });
    const snapshot = await snapshots.get(config.cacheMs, refresh);
    if (refresh) bb.rpc.experimental_invalidate([tags.snapshot]);
    return snapshot;
  }

  const usage = cachedLoader(force => readProviderUsage(bb.sdk, force, lifetime.signal));

  // Disk: results are cached per machine label. Stale machines are collected in the background
  // and the page's reads are invalidated when that finishes; a refresh collects and waits.
  /** A collector for one run, with rex's executable and environment fixed from `config`. */
  const collectorFor = (config: Config): DiskCollector => new RexDyskCollector({
    rexExecutable: config.disk.rexExecutable, env: config.disk.rexEnv, dyskCommand: config.disk.dyskCommand, timeoutMs: config.disk.timeoutMs,
  }, rexSessions);
  let diskCache: Record<string, MachineDisk> | null = null;
  let diskError: string | null = null;
  const diskInflight = new Map<string, Promise<void>>();
  const suggestions = cachedLoader(async () => {
    try { return await collectorFor(config).suggestTargets?.({ signal: lifetime.signal }) ?? []; } catch { return []; }
  });
  const invalidateDisk = () => { if (!lifetime.signal.aborted) bb.rpc.experimental_invalidate([tags.disk]); };
  const placeholder = (label: string): MachineDisk => ({
    label, status: "ok", message: null, filesystems: [], collectedAt: null, checkedAt: null, refreshing: false,
  });
  const loadDiskCache = async () => (diskCache ??= await bb.storage.kv.get<Record<string, MachineDisk>>(DISK_CACHE_KEY) ?? {});

  /** A failed collection keeps the last good filesystems and their age. */
  function mergeDisk(previous: MachineDisk | undefined, next: MachineDisk): MachineDisk {
    if (next.status === "ok" || !previous?.collectedAt) return next;
    return { ...next, filesystems: previous.filesystems, collectedAt: previous.collectedAt };
  }

  function collectDisk(targets: readonly DiskMachine[]): Promise<void> {
    const waits = targets.flatMap(target => diskInflight.get(target.label) ?? []);
    const pending = targets.filter(target => !diskInflight.has(target.label));
    if (pending.length > 0) {
      const collector = collectorFor(config);
      const run = (async () => {
        const cache = await loadDiskCache();
        try {
          const results = await collector.collect(pending, { signal: lifetime.signal });
          diskError = null;
          for (const result of results) cache[result.label] = mergeDisk(cache[result.label], result);
        } catch (error) {
          diskError = error instanceof Error ? error.message : String(error);
          // Mark the attempt so a failing collector is not retried on every read.
          for (const target of pending) cache[target.label] = { ...cache[target.label] ?? placeholder(target.label), checkedAt: Date.now() };
        } finally {
          for (const target of pending) diskInflight.delete(target.label);
        }
        await bb.storage.kv.set(DISK_CACHE_KEY, cache).catch(() => {});
      })();
      for (const target of pending) diskInflight.set(target.label, run);
      waits.push(run);
    }
    return Promise.all(waits).then(() => {});
  }

  async function diskUsage(refresh: boolean, machine?: string): Promise<DiskUsage> {
    await loadConfig();
    const machines = config.disk.machines;
    if (machines.length === 0) return { machines: [], error: null, suggestions: await suggestions.get(SUGGESTIONS_TTL_MS, refresh) };
    const cache = await loadDiskCache();
    if (refresh) {
      await collectDisk(machine ? machines.filter(item => item.label === machine) : machines);
      invalidateDisk();
    } else {
      const stale = machines.filter(item => {
        const checkedAt = cache[item.label]?.checkedAt;
        return !diskInflight.has(item.label) && (!checkedAt || Date.now() - checkedAt >= config.disk.cacheMs);
      });
      if (stale.length > 0) void collectDisk(stale).then(invalidateDisk);
    }
    return {
      machines: machines.map(item => ({ ...cache[item.label] ?? placeholder(item.label), label: item.label, refreshing: diskInflight.has(item.label) })),
      error: diskError,
      suggestions: [],
    };
  }

  settings.onChange(() => {
    snapshots.clear();
    usage.clear();
    bb.rpc.experimental_invalidateAll();
  });

  bb.rpc.register(rpcContract, {
    missionSnapshot: ({ refresh }) => missionSnapshot(refresh),
    badge: async () => {
      const snapshot = snapshots.current?.value ?? await bb.storage.kv.get<MissionSnapshot>(LAST_SNAPSHOT_KEY);
      return { count: snapshot?.summary.blocked ?? 0 };
    },
    providerUsage: async ({ refresh }) => {
      await loadConfig();
      const value = await usage.get(config.cacheMs, refresh);
      if (refresh) bb.rpc.experimental_invalidate([tags.usage]);
      return value;
    },
    diskUsage: ({ refresh, machine }) => diskUsage(refresh, machine),
  }, { experimental_discoverable: true });
}
