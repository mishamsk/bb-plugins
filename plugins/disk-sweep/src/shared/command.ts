/** Display-only shell quoting of an argv; commands never run through a shell. */
export function commandLine(argv: readonly string[]): string {
  return argv.map(arg => /^[A-Za-z0-9_./=:,@%+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");
}

/**
 * A short form for a row: the tool's name instead of its full path, and only the variables that name
 * the folder it works on. The review shows the exact command with every variable.
 */
export function shortCommand(spec: { argv: readonly string[]; env: Readonly<Record<string, string>> }): string {
  const folders = Object.entries(spec.env).filter(([, value]) => value.startsWith("/")).map(([name, value]) => `${name}=${commandLine([value])}`);
  const [program = "", ...args] = spec.argv;
  return [...folders, commandLine([program.split("/").pop()!, ...args])].join(" ");
}
