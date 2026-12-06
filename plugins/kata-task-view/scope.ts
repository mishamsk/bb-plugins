import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";

/**
 * How long a write scope lives. Kata remembers an idempotency key for seven days; three leave a
 * four-day margin for clock skew between the plugin host and Kata.
 */
export const WRITE_SCOPE_LIFETIME_MS = 3 * 86_400_000;
/** A backward wall-clock jump larger than this issues a new scope. */
export const CLOCK_JUMP_MS = 60_000;

/** Why the current scope was issued: at start, after a write setting changed, or because the old one expired. */
export type ScopeIssue = "start" | "settings" | "expired";
export type Clocks = { wall: () => number; mono: () => number };
const systemClocks: Clocks = { wall: () => Date.now(), mono: () => performance.now() };

/**
 * The write scope: a random nonce, held only in memory, that writes must send back. A new one is
 * issued at start, whenever the write settings change (the caller passes them, including the
 * inherited KATA_* environment, as one string), and once it is three days old by either the wall
 * clock or a monotonic clock, or after the wall clock jumps back more than a minute. So a scope
 * never outlives Kata's seven-day memory of the keys derived from it, even if the clock is reset.
 */
export class WriteScopes {
  private current: { nonce: string; settings: string; wallAt: number; monoAt: number; issue: ScopeIssue } | null = null;
  private lastWall: number | null = null;
  private readonly clocks: Clocks;

  constructor(clocks: Clocks = systemClocks) {
    this.clocks = clocks;
  }

  /** The live scope for these write settings, issuing a new one when the old one is no longer valid. */
  scopeFor(settings: string): { nonce: string; issue: ScopeIssue } {
    const wall = this.clocks.wall();
    const mono = this.clocks.mono();
    const jumpedBack = this.lastWall !== null && wall < this.lastWall - CLOCK_JUMP_MS;
    this.lastWall = wall;
    const current = this.current;
    let issue: ScopeIssue | null = null;
    if (!current) issue = "start";
    else if (current.settings !== settings) issue = "settings";
    else if (jumpedBack || wall - current.wallAt >= WRITE_SCOPE_LIFETIME_MS || mono - current.monoAt >= WRITE_SCOPE_LIFETIME_MS) issue = "expired";
    if (issue) this.current = { nonce: randomBytes(16).toString("hex"), settings, wallAt: wall, monoAt: mono, issue };
    return { nonce: this.current!.nonce, issue: this.current!.issue };
  }
}

/** The inherited KATA_* environment, which a write's kata process also gets; compared in memory only. */
export const inheritedKataEnv = () => Object.entries(process.env).filter(([name]) => name.startsWith("KATA_")).sort(([a], [b]) => a.localeCompare(b));
