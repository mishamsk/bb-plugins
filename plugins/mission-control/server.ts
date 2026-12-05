import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract, tags, type MissionSnapshot } from "./contract.ts";
import { mapLimit } from "./exec.ts";
import { KataClient, KataError, type KataList, type KataShow } from "./kata.ts";
import { buildBoard, type AttentionHits } from "./model.ts";
import { missingKataSettings, parseConfig, settingsDescriptors, type Config } from "./settings.ts";
import { readCoordinators } from "./threads.ts";
import { readProviderUsage } from "./usage.ts";

const LAST_SNAPSHOT_KEY = "last-snapshot";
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
  bb.onDispose(() => lifetime.abort());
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
        const list = await kata.list({ ...filters, includeTotal: true }, signal);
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

  const snapshots = cachedLoader(() => fetchSnapshot(config));

  async function missionSnapshot(refresh: boolean): Promise<MissionSnapshot> {
    await loadConfig();
    const missingSettings = missingKataSettings(config);
    if (missingSettings.length > 0) return emptySnapshot("setup", { missingSettings });
    const snapshot = await snapshots.get(config.cacheMs, refresh);
    if (refresh) bb.rpc.experimental_invalidate([tags.snapshot]);
    return snapshot;
  }

  const usage = cachedLoader(force => readProviderUsage(bb.sdk, force, lifetime.signal));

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
    diskUsage: async () => ({ machines: [], error: null, suggestions: [] }),
  }, { experimental_discoverable: true });
}
