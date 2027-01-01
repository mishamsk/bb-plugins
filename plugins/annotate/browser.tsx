import { experimental_useRpcQuery as useQuery, useRpc, useSdk, type PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { button, collectReview, Editor, Message, ReviewFooter, useDraft, Warning, type Note } from "bb-annotation";
import { Tree } from "./changes";
import { Files, type Selection } from "./files";
import { refsContract, resolved, type Endpoint, type RefFile } from "./refs";
import { digest, type Checkout } from "./source";

type Project = Awaited<ReturnType<PluginBrowserBbSdk["projects"]["list"]>>[number];
type RefDiff = { from: string; to: string; hostId: string; files: RefFile[] };
// The checkout's working state, including uncommitted and untracked files.
const worktree = "Current worktree";
const endpoint = (text: string): Endpoint => text === worktree ? { worktree: true } : { ref: text };
const side = (text: string, sha: string) => sha === "worktree" ? worktree : `${text} (${sha.slice(0, 12)})`;
const picker = button + " min-w-0 max-w-[45vw] max-sm:w-full max-sm:max-w-full";

// The project's own checkouts come first, then its other environments. A
// project that never had a thread has no environments, only its own checkouts.
async function loadCheckouts(sdk: PluginBrowserBbSdk, { id: projectId, name, sources }: Project, signal: AbortSignal) {
  const environments = [];
  for (let page, offset = 0; !page || page.length === 200; offset += 200) {
    page = await sdk.environments.list({ projectId, status: "ready", limit: 200, offset, signal });
    environments.push(...page);
  }
  const machines = new Map((await sdk.hosts.list({ signal })).map(host => [host.id, host.name]));
  const checkouts = new Map<string, Checkout>();
  function add(hostId: string, path: string, title: string | null, route: Checkout["route"]) {
    const id = JSON.stringify([projectId, hostId, path]);
    if (checkouts.has(id)) return;
    const label = [title, path, machines.size > 1 && (machines.get(hostId) ?? hostId)].filter(Boolean).join(" · ");
    checkouts.set(id, { id, project: name, label, hostId, path, route });
  }
  for (const { hostId, path } of [...sources].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))) {
    const environment = environments.find(item => item.hostId === hostId && item.path === path);
    add(hostId, path, environment?.branchName ?? null,
      environment ? { projectId, environmentId: environment.id } : { projectId, hostId });
  }
  for (const { id, hostId, path, name, branchName } of environments) {
    if (path) add(hostId, path, name ?? branchName, { projectId, environmentId: id });
  }
  return [...checkouts.values()];
}

export function ProjectBrowser() {
  const sdk = useSdk();
  const [projects, setProjects] = useState<Project[]>();
  const [project, setProject] = useState<Project>();
  const [checkouts, setCheckouts] = useState<Checkout[]>();
  const [checkout, setCheckout] = useState<Checkout>();
  const [mode, setMode] = useState<"Files" | "Diff">("Files");
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      setError("");
      try {
        if (!project) {
          const next = await sdk.projects.list({ signal });
          if (!signal.aborted) setProjects(next);
          return;
        }
        const next = await loadCheckouts(sdk, project, signal);
        if (signal.aborted) return;
        setCheckouts(next);
        setCheckout(next[0]);
      } catch {
        if (!signal.aborted) setError(project ? "Could not load this project’s checkouts." : "Could not load projects.");
      }
    }
    void load();
    return () => controller.abort();
  }, [sdk, project, attempt]);

  return <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
    <header className="flex flex-wrap items-center gap-2 border-b border-border bg-card px-3 py-2">
      <select aria-label="Project" className={picker} value={project?.id ?? ""} disabled={!projects} onChange={event => {
        setProject(projects?.find(item => item.id === event.target.value));
        setCheckouts(undefined);
        setCheckout(undefined);
      }}>
        <option value="" disabled>Choose a project…</option>
        {projects?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      {project && checkouts && <select aria-label="Checkout" className={picker} value={checkout?.id ?? ""}
        onChange={event => setCheckout(checkouts.find(item => item.id === event.target.value))}>
        {checkouts.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>}
      <div role="group" aria-label="Browse mode" className="flex gap-1">
        {(["Files", "Diff"] as const).map(name => <button key={name} type="button" aria-pressed={mode === name}
          className={button + " aria-pressed:bg-primary aria-pressed:text-primary-foreground"}
          onClick={() => setMode(name)}>{name}</button>)}
      </div>
    </header>
    {error ? <Warning retry={() => retry(n => n + 1)}>{error}</Warning>
      : !project ? <Message>{projects ? "Choose a project to browse." : "Loading projects…"}</Message>
      : !checkouts ? <Message>Loading checkouts…</Message>
      : !checkout ? <Message>This project has no checkouts.</Message>
      : <CheckoutView key={checkout.id} checkout={checkout} mode={mode} />}
  </div>;
}

function CheckoutView({ checkout, mode }: { checkout: Checkout; mode: "Files" | "Diff" }) {
  const [selection, select] = useState<Selection>();
  const [diff, setDiff] = useState<{ title: string; result: RefDiff }>();
  return <>
    <div hidden={mode === "Files"}><RefForm checkout={checkout} onDiff={setDiff} /></div>
    {/* Only sending to a composer closes a review, and there is none here. */}
    {mode === "Files" ? <Files environmentId={checkout.id} checkout={checkout} selection={selection} onSelect={select} close={() => {}} />
      : !diff && <Message>Enter two commits, branches or tags to compare.</Message>}
    {/* Stays mounted in Files, so that the loaded patches still match their notes. */}
    {diff && <RefReview key={diff.result.from + diff.result.to} hidden={mode === "Files"}
      checkout={checkout} title={diff.title} diff={diff.result} />}
  </>;
}

function RefForm({ checkout, onDiff }: {
  checkout: Checkout; onDiff: (diff: { title: string; result: RefDiff } | undefined) => void;
}) {
  const rpc = useRpc<typeof refsContract>();
  // Suggestions are optional: refs can always be typed.
  const suggestions = useQuery({ contract: refsContract, method: "refSuggestions", input: { checkout: checkout.route } }).data;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const [from, to] = [String(form.get("from")).trim(), String(form.get("to")).trim()];
    setLoading(true);
    setError("");
    onDiff(undefined);
    try {
      const result = await rpc.call("diffRefs", { checkout: checkout.route, from: endpoint(from), to: endpoint(to) });
      // Commits may be compared on another machine when this one is offline.
      const title = `${side(from, result.from)} → ${side(to, result.to)}`
        + (result.hostId === checkout.hostId ? "" : ` · on ${result.machine}`);
      if (active.current) onDiff({ title, result });
    } catch (cause) {
      if (active.current) setError(cause instanceof Error ? cause.message : "Could not compare these refs.");
    } finally {
      if (active.current) setLoading(false);
    }
  }
  return <>
    <form className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2" onSubmit={compare}>
      {(["from", "to"] as const).map(name => <input key={name} required name={name} maxLength={256} list="annotate-refs"
        aria-label={name === "from" ? "From ref" : "To ref"} placeholder={name === "from" ? "From" : "To"}
        autoComplete="off" autoCapitalize="off" spellCheck={false}
        className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-sm" />)}
      <datalist id="annotate-refs">
        <option value={worktree} />
        {suggestions?.branches.map(name => <option key={name} value={name} />)}
        {suggestions?.commits.map(({ sha, subject }) => <option key={sha} value={sha.slice(0, 12)} label={subject} />)}
      </datalist>
      <button className={button} disabled={loading}>{loading ? "Comparing…" : "Compare"}</button>
    </form>
    {error && <Warning>{error}</Warning>}
  </>;
}

type Loaded = { patch: string | null; revision: string } | { error: string };

// Loads each patch once per comparison, so that it stays as it was annotated.
function usePatches(checkout: Checkout, diff: RefDiff, paths: string[]) {
  const rpc = useRpc<typeof refsContract>();
  const [patches, setPatches] = useState<ReadonlyMap<string, Loaded>>(new Map());
  const requested = useRef(new Set<string>());
  useEffect(() => {
    async function load({ path, previousPath }: RefFile) {
      const loaded = await rpc.call("refPatch", {
        checkout: checkout.route, hostId: diff.hostId, from: resolved(diff.from), to: resolved(diff.to), path, previousPath,
      }).then(({ patch }): Loaded => ({ patch, revision: digest(patch ?? "too large") }),
        (cause): Loaded => ({ error: cause instanceof Error ? cause.message : "Could not load this patch." }));
      setPatches(patches => new Map(patches).set(path, loaded));
    }
    for (const path of paths) {
      const file = !requested.current.has(path) && diff.files.find(file => file.path === path);
      if (!file) continue;
      requested.current.add(path);
      void load(file);
    }
  });
  function retry() {
    for (const [path, loaded] of patches) if ("error" in loaded) requested.current.delete(path);
    setPatches(patches => new Map([...patches].filter(([, loaded]) => !("error" in loaded))));
  }
  return { patches, retry };
}

function RefReview({ checkout, title, diff, hidden }: { checkout: Checkout; title: string; diff: RefDiff; hidden: boolean }) {
  const context = { environmentId: checkout.id };
  const { draft, entries, error } = useDraft(context, { type: "refs", from: diff.from, to: diff.to });
  const [selected, select] = useState<string>();
  const [browse, setBrowse] = useState(false);
  const file = diff.files.find(item => item.path === selected) ?? diff.files[0];
  const listed = useMemo(() => new Set(diff.files.map(item => item.path)), [diff]);
  // The working tree changes, so a file's patch identifies its revision and
  // notes on text that has since changed are not exported. Files with notes
  // from an earlier comparison load too, to check them.
  const noted = [...new Set(entries?.map(entry => entry.path))].filter(path => listed.has(path));
  const { patches, retry } = usePatches(checkout, diff, entries && file ? [file.path, ...noted] : []);
  const loaded = file && patches.get(file.path);
  const revision = loaded && "revision" in loaded ? loaded.revision : undefined;
  const edit = useCallback((update: (current: Note[]) => Note[]) => {
    if (file && revision) draft.edit({ path: file.path, revision }, update);
  }, [draft, file, revision]);

  if (hidden) return null;
  if (!entries) return <Message>Loading notes…</Message>;
  if (!file) return <Message>No files changed between these refs.</Message>;
  const files = [...patches].flatMap(([path, loaded]) => "revision" in loaded ? [{ path, revision: loaded.revision }] : []);
  const { current, output } = collectReview(entries, files);
  const failed = noted.some(path => path !== file.path && "error" in (patches.get(path) ?? {}));
  const unchecked = noted.some(path => !files.some(item => item.path === path));
  return <>
    {error && <Warning retry={draft.retry}>{error}</Warning>}
    {failed && <Warning retry={retry}>Could not check every file with notes. Export paused.</Warning>}
    <div className="flex items-center gap-3 border-b border-border px-3 py-1.5 text-xs">
      <button type="button" aria-expanded={browse} className={button + " md:hidden"}
        onClick={() => setBrowse(!browse)}>{browse ? "Back to diff" : "Browse"}</button>
      <strong>{diff.files.length.toLocaleString("en")} {diff.files.length === 1 ? "file" : "files"}</strong>
      <span className="truncate font-mono text-muted-foreground">{title}</span>
    </div>
    <div className="flex min-h-0 flex-1">
      <aside aria-label="Changed files" className={`w-[clamp(13rem,23vw,22rem)] shrink-0 border-r border-border max-md:w-full ${browse ? "" : "max-md:hidden"}`}>
        <Tree files={diff.files} selected={file.path} onSelect={path => { select(path); setBrowse(false); }} />
      </aside>
      <section className={`flex min-w-0 flex-1 flex-col ${browse ? "max-md:hidden" : ""}`}>
        {!loaded ? <Message>Loading {file.path}…</Message>
          : "error" in loaded ? <Warning retry={retry}>{file.path} · {loaded.error}</Warning>
          : <Editor key={file.path} viewer={{ path: file.path, patch: loaded.patch ?? "", view: "unified", overflow: "scroll" }}
              unavailable={loaded.patch === null ? "This patch is larger than 8 MB, the most bb can send from a machine." : undefined}
              notes={current.get(file.path) ?? []} setNotes={edit} actions={null} />}
      </section>
    </div>
    <ReviewFooter {...context} draft={draft} context={`Diff · ${checkout.project} · ${checkout.label} · ${title}`}
      output={unchecked ? "" : output} close={() => {}}
      count={[...current.values()].flat().filter(note => note.comment.trim()).length} />
  </>;
}
