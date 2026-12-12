import type { ProviderUsage, UsageAccount } from "../contract.ts";
import { ago, countdown, cx, fiveHourLimitsReached, readState, useNow } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { EmptyState, ErrorBanner, Panel, SkeletonRows } from "./primitives.tsx";

type Window = UsageAccount["windows"][number];

function meterTone(percent: number) {
  return percent >= 90 ? "bg-destructive" : percent >= 75 ? "bg-warning" : "bg-primary";
}

export function UsageMeter({ window, now }: { window: Window; now: number }) {
  const percent = window.usedPercent;
  const resets = countdown(window.resetsAt, now);
  return <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1">
    <span className="truncate text-xs text-foreground">{window.label}</span>
    <span className={cx("font-mono text-sm tabular-nums", percent === null ? "text-muted-foreground" : percent >= 90 ? "text-destructive" : "text-foreground")}>
      {percent === null ? "—" : `${Math.round(percent)}%`}
    </span>
    <span className="col-span-2 h-1.5 overflow-hidden rounded-full bg-surface-recessed" role="meter" aria-label={window.label}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
      {percent !== null ? <span className={cx("block h-full rounded-full", meterTone(percent))} style={{ width: `${Math.min(100, Math.max(1.5, percent))}%` }} /> : null}
    </span>
    <span className="col-span-2 text-[11px] text-muted-foreground">{percent === null ? "No usage reported" : resets ? `resets in ${resets}` : "reset time unknown"}</span>
  </div>;
}

function AccountCard({ account, now }: { account: UsageAccount; now: number }) {
  const ok = account.status === "ok";
  return <li className="space-y-3 px-4 py-3.5">
    <div className="flex items-baseline justify-between gap-3">
      <p className="min-w-0 truncate text-sm font-medium text-foreground">
        {account.label}{account.planLabel ? <span className="ml-2 text-xs font-normal text-muted-foreground">{account.planLabel}</span> : null}
      </p>
      <p className="shrink-0 truncate text-[11px] text-muted-foreground" title={account.machines.join(", ")}>
        {account.machines.length > 2 ? `${account.machines.length} machines` : account.machines.join(" · ")}
      </p>
    </div>
    {ok && account.windows.length > 0
      ? <div className="grid gap-x-6 gap-y-3 @min-[24rem]/usage:grid-cols-2 @min-[38rem]/usage:grid-cols-3">{account.windows.map(window => <UsageMeter key={window.id} window={window} now={now} />)}</div>
      : !ok && account.failures.length > 1
      ? <ul className="space-y-1">{account.failures.map((failure, index) => <li key={index} className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <Glyph name="slash" className="mt-0.5 size-3.5 shrink-0" />
        <span className="min-w-0"><span className="text-foreground">{failure.machine}</span>: {failure.message ?? "Usage could not be read."}</span>
      </li>)}</ul>
      : <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Glyph name={ok ? "info" : "slash"} className="size-3.5" />
        {ok ? "This plan reports no usage limits." : account.message ?? "Usage could not be read."}
      </p>}
    {ok && account.failures.length > 0
      ? <p className="truncate text-[11px] text-muted-foreground" title={account.failures.map(failure => `${failure.machine}: ${failure.message ?? "could not be read"}`).join("\n")}>
        Could not read on {account.failures.map(failure => failure.machine).join(", ")}
      </p>
      : null}
  </li>;
}

const RetryButton = ({ onRetry }: { onRetry: () => void }) =>
  <button type="button" onClick={onRetry} className="text-xs font-medium text-foreground underline underline-offset-2">Retry</button>;

export function UsagePanel({ data, isLoading, isFetching, error, now, onRetry }: {
  data: ProviderUsage | undefined; isLoading: boolean; isFetching: boolean; error: string | null; now: number; onRetry: () => void;
}) {
  const state = readState({ hasData: data !== undefined, error: error !== null, isLoading, isFetching });
  if (state === "error") {
    return <div className="space-y-2">
      <ErrorBanner title="Provider usage could not be read">{error}</ErrorBanner>
      <RetryButton onRetry={onRetry} />
    </div>;
  }
  if (!data || state === "loading") return <Panel><SkeletonRows rows={4} /></Panel>;
  // Data kept from an earlier read, possibly for other settings, is never shown as current: it is
  // dimmed while a read runs and marked with its age when that read fails.
  const stale = state === "stale";
  const refreshing = state === "refreshing";
  return <div className="space-y-2">
    {stale ? <div className="space-y-2">
      <ErrorBanner tone="warning" title={`Usage could not be refreshed · showing data from ${ago(data.fetchedAt, now)}`}>{error}</ErrorBanner>
      <RetryButton onRetry={onRetry} />
    </div> : null}
    {data.errors.length > 0 ? <ErrorBanner tone="warning" title="Some usage sources failed">{data.errors.join("; ")}</ErrorBanner> : null}
    <Panel className={cx("@container/usage overflow-hidden transition-opacity", (refreshing || stale) && "opacity-60", refreshing && "delay-300")} aria-busy={refreshing}>
      {data.accounts.length === 0 && data.notices.length > 0 ? null
        : data.accounts.length === 0
        ? data.filteredOut > 0
          ? <EmptyState icon="gauge" title="No machine selected">usageMachines leaves out every machine that reports usage.</EmptyState>
          : <EmptyState icon="gauge" title="No provider accounts">No installed provider publishes usage limits.</EmptyState>
        : <ul className="divide-y divide-border">{data.accounts.map(account => <AccountCard key={account.key} account={account} now={now} />)}</ul>}
      {data.notices.length > 0
        ? <ul className={cx("space-y-1 px-4 py-3", data.accounts.length > 0 && "border-t border-border")}>
          {data.notices.map((notice, index) => <li key={index} className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
            <Glyph name="slash" className="mt-px size-3 shrink-0" />
            <span className="min-w-0">{notice.label} could not read on {notice.machine}{notice.message ? `: ${notice.message}` : ""}</span>
          </li>)}
        </ul>
        : null}
    </Panel>
  </div>;
}

const clock = (at: string | number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * One line per account that reached its 5-hour limit, with the time until it resets. It ticks on
 * its own so the countdown stays current, and an account leaves once its reset time passes. When
 * the last usage read failed, each line says when its data is from. Screen readers hear which
 * accounts are limited when that changes, not every tick of the countdown.
 */
export function LimitStrip({ data, failed }: { data: ProviderUsage | undefined; failed: boolean }) {
  const now = useNow(10_000);
  const limits = data ? fiveHourLimitsReached(data.accounts, now) : [];
  const announced = limits.length > 0 ? `5-hour limit reached: ${limits.map(limit => limit.label).join(", ")}` : "";
  return <>
    <p className="sr-only" aria-live="polite">{announced}</p>
    {limits.length > 0 ? <ul aria-label="Usage limits reached" className="space-y-1 rounded-xl border border-warning/40 bg-surface-recessed px-4 py-2.5 text-sm text-warning-text">
      {limits.map(limit => <li key={limit.key} className="flex items-start gap-2">
        <Glyph name="gauge" className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 wrap-anywhere">
          <span className="font-medium">{limit.label}</span>
          {limit.machines ? <span className="opacity-80"> ({limit.machines})</span> : null}
          {" · 5-hour limit reached"}
          {limit.resetsAt ? <> · resets in <span className="font-mono tabular-nums">{limit.resetsIn}</span> ({clock(limit.resetsAt)})</> : null}
          {failed && data ? <span className="opacity-80"> · as of {clock(data.fetchedAt)}</span> : null}
        </span>
      </li>)}
    </ul> : null}
  </>;
}
