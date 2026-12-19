/**
 * macOS local Time Machine snapshots, read-only. Eligible snapshots are the `com.apple.TimeMachine.*.local`
 * ones that `diskutil apfs listSnapshots -plist` marks `Purgeable`. A small bundled C helper calls
 * the public `fs_snapshot_list` (flags 0) with `ATTR_CMNEXT_PRIVATESIZE`: the bytes only that
 * snapshot holds. Their sum is a lower bound of space eligible snapshots keep (blocks shared between
 * snapshots are not included) and is never added to free space. Without the purgeable list there is
 * no total. The helper is compiled once into the plugin's data
 * folder, only when Xcode or its Command Line Tools are already installed; otherwise the count comes
 * from `tmutil listlocalsnapshots` and the size stays unknown.
 */
import { createHash } from "node:crypto";
import { access, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Snapshots } from "../shared/model.ts";
import type { Runner } from "../shared/source.ts";

export const helperSource = String.raw`#include <sys/attr.h>
#include <sys/snapshot.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifndef ATTR_CMNEXT_PRIVATESIZE
#define ATTR_CMNEXT_PRIVATESIZE 0x00000008
#endif

/*
 * Prints "<name>\t<private bytes>" per snapshot, or "<name>\t-" when the size is missing or the
 * entry reports an error. Records are laid out as getattrlistbulk(2) documents: length,
 * returned attributes, then ATTR_CMN_ERROR, ATTR_CMN_NAME, and the fork (extended common)
 * attribute ATTR_CMNEXT_PRIVATESIZE. A malformed record stops parsing with exit 3.
 */
static int parse(const char *buf, size_t size, int count) {
  const char *entry = buf;
  const char *end = buf + size;
  for (int i = 0; i < count; i++) {
    uint32_t length;
    if ((size_t)(end - entry) < sizeof length) return 3;
    memcpy(&length, entry, sizeof length);
    if (length < sizeof length + sizeof(attribute_set_t) || length > (size_t)(end - entry)) return 3;
    const char *record_end = entry + length;
    const char *field = entry + sizeof length;
    attribute_set_t returned;
    memcpy(&returned, field, sizeof returned);
    field += sizeof returned;
    uint32_t error = 0;
    if (returned.commonattr & ATTR_CMN_ERROR) {
      if ((size_t)(record_end - field) < sizeof error) return 3;
      memcpy(&error, field, sizeof error);
      field += sizeof error;
    }
    if (!(returned.commonattr & ATTR_CMN_NAME)) return 3;
    attrreference_t ref;
    if ((size_t)(record_end - field) < sizeof ref) return 3;
    memcpy(&ref, field, sizeof ref);
    const char *name = field + ref.attr_dataoffset;
    if (ref.attr_dataoffset < (int32_t)sizeof ref || ref.attr_length < 1 || name < field || name >= record_end
        || ref.attr_length > (uint32_t)(record_end - name) || name[ref.attr_length - 1] != '\0') return 3;
    field += sizeof ref;
    int known = 0;
    off_t bytes = 0;
    if (error == 0 && (returned.forkattr & ATTR_CMNEXT_PRIVATESIZE) && (size_t)(record_end - field) >= sizeof bytes) {
      memcpy(&bytes, field, sizeof bytes);
      known = bytes >= 0;
    }
    if (known) printf("%s\t%lld\n", name, (long long)bytes); else printf("%s\t-\n", name);
    entry = record_end;
  }
  return 0;
}

int main(int argc, char **argv) {
  static char buf[256 * 1024];
  if (argc == 3 && strcmp(argv[1], "--parse") == 0) {
    /* Test mode: a file holding a uint32 record count followed by packed records. */
    FILE *file = fopen(argv[2], "rb");
    if (!file) { fprintf(stderr, "open: %s\n", strerror(errno)); return 1; }
    size_t size = fread(buf, 1, sizeof buf, file);
    fclose(file);
    uint32_t count;
    if (size < sizeof count) return 3;
    memcpy(&count, buf, sizeof count);
    return parse(buf + sizeof count, size - sizeof count, (int)count);
  }
  if (argc != 2) { fprintf(stderr, "usage: snapshot-sizes <volume>\n"); return 2; }
  int fd = open(argv[1], O_RDONLY | O_DIRECTORY);
  if (fd < 0) { fprintf(stderr, "open: %s\n", strerror(errno)); return 1; }
  struct attrlist al;
  memset(&al, 0, sizeof al);
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_ERROR;
  al.forkattr = ATTR_CMNEXT_PRIVATESIZE;
  for (;;) {
    int count = fs_snapshot_list(fd, &al, buf, sizeof buf, 0);
    if (count < 0) { fprintf(stderr, "fs_snapshot_list: %s\n", strerror(errno)); close(fd); return 1; }
    if (count == 0) break;
    int status = parse(buf, sizeof buf, count);
    if (status != 0) { fprintf(stderr, "malformed snapshot record\n"); close(fd); return status; }
  }
  close(fd);
  return 0;
}
`;

const helperHash = createHash("sha256").update(helperSource).digest("hex").slice(0, 16);
const localTimeMachine = /^com\.apple\.TimeMachine\..+\.local$/;
const label = "Space only these snapshots hold (lower bound). macOS frees it when needed; it is not counted as free space.";

export type SnapshotRow = { name: string; privateBytes: number | null };

export function parseHelperOutput(stdout: string): SnapshotRow[] {
  return stdout.split("\n").filter(Boolean).map(line => {
    const tab = line.lastIndexOf("\t");
    const size = tab >= 0 ? line.slice(tab + 1) : "-";
    return { name: tab >= 0 ? line.slice(0, tab) : line, privateBytes: /^\d+$/.test(size) ? Number(size) : null };
  });
}

const unescapeXml = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/**
 * Names of local Time Machine snapshots `diskutil apfs listSnapshots -plist` marks `Purgeable`.
 * Null when the output is not a snapshot list.
 */
export function parsePurgeable(plist: string): Set<string> | null {
  if (!/<key>Snapshots<\/key>\s*<array/.test(plist)) return /<key>Snapshots<\/key>\s*<array\/>/.test(plist) ? new Set() : null;
  const names = new Set<string>();
  for (const block of plist.split("<dict>").slice(1)) {
    const name = /<key>SnapshotName<\/key>\s*<string>([^<]*)<\/string>/.exec(block)?.[1];
    const purgeable = /<key>Purgeable<\/key>\s*<(true|false)\/>/.exec(block)?.[1];
    if (name && purgeable === "true" && localTimeMachine.test(unescapeXml(name))) names.add(unescapeXml(name));
  }
  return names;
}

/** Eligible snapshots with helper sizes: count, and the sum of the sizes returned (unknown when none returned). */
export function summarize(eligible: ReadonlySet<string>, rows: readonly SnapshotRow[]): Snapshots {
  const sizes = new Map(rows.map(row => [row.name, row.privateBytes]));
  const known = [...eligible].map(name => sizes.get(name)).filter((bytes): bytes is number => typeof bytes === "number");
  const unknown = eligible.size - known.length;
  return {
    state: "read", count: eligible.size,
    privateBytes: eligible.size === 0 ? 0 : known.length === 0 ? null : known.reduce((sum, bytes) => sum + bytes, 0),
    message: eligible.size === 0 ? null : unknown > 0 ? `${label} ${unknown} of ${eligible.size} reported no size.` : label,
  };
}

async function exists(path: string) { try { await access(path); return true; } catch { return false; } }

/** Compile the helper once, only when developer tools are already installed (never trigger their installer). */
async function ensureHelper(runner: Runner, options: { dataDir: string; cwd: string; env: Record<string, string>; signal: AbortSignal }): Promise<string | null> {
  const dir = join(options.dataDir, "helpers");
  const binary = join(dir, `snapshot-sizes-${helperHash}`);
  if (await exists(binary)) return binary;
  const run = (argv: string[], timeoutMs: number) => runner(argv, { cwd: options.cwd, env: options.env, timeoutMs, maxOutputBytes: 65536, signal: options.signal });
  const tools = await run(["/usr/bin/xcode-select", "-p"], 10000).catch(() => null);
  if (!tools || tools.exitCode !== 0 || !tools.stdout.trim() || !await exists(tools.stdout.trim())) return null;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const source = join(dir, `snapshot-sizes-${helperHash}.c`);
  const partial = `${binary}.partial`;
  await writeFile(source, helperSource, { mode: 0o600 });
  const compiled = await run(["/usr/bin/cc", "-O2", "-o", partial, source], 120000).catch(() => null);
  if (!compiled || compiled.exitCode !== 0 || !await exists(partial)) return null;
  await rename(partial, binary);
  return binary;
}

export async function readSnapshots(runner: Runner, options: {
  platform: NodeJS.Platform; mount: string | null; dataDir: string; cwd: string; env: Record<string, string>; signal: AbortSignal;
}): Promise<Snapshots> {
  if (options.platform !== "darwin") return { state: "not-applicable", count: null, privateBytes: null, message: null };
  if (!options.mount) return { state: "error", count: null, privateBytes: null, message: "The main volume is unknown" };
  const run = (argv: string[]) => runner(argv, { cwd: options.cwd, env: options.env, timeoutMs: 20000, maxOutputBytes: 4 << 20, signal: options.signal });
  const listed = await run(["/usr/sbin/diskutil", "apfs", "listSnapshots", "-plist", options.mount]).catch(() => null);
  const eligible = listed && !listed.timedOut && listed.exitCode === 0 ? parsePurgeable(listed.stdout) : null;
  if (!eligible) return { state: "error", count: null, privateBytes: null, message: "Could not list snapshots macOS can purge (diskutil apfs listSnapshots)" };
  if (eligible.size === 0) return { state: "read", count: 0, privateBytes: 0, message: null };
  let reason = "Snapshot sizes need Xcode or its Command Line Tools to build a small helper";
  try {
    const helper = await ensureHelper(runner, options);
    if (helper) {
      const result = await run([helper, options.mount]);
      if (!result.timedOut && result.exitCode === 0) return summarize(eligible, parseHelperOutput(result.stdout));
      reason = `Snapshot sizes could not be read: ${result.stderr.trim() || (result.timedOut ? "timed out" : `exit ${result.exitCode ?? result.signal}`)}`;
    }
  } catch (error) { reason = `Snapshot sizes could not be read: ${error instanceof Error ? error.message : String(error)}`; }
  return { state: "unsupported", count: eligible.size, privateBytes: null, message: reason };
}
