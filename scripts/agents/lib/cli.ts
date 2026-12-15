/** A small flag parser: `--name value`, `--name=value` and boolean `--name`. Unknown flags are errors. */
export function parseArgs(
  argv: readonly string[],
  spec: { booleans: readonly string[]; values: readonly string[] }
): { flags: Record<string, string | true>; positionals: string[] } {
  const flags: Record<string, string | true> = {}
  const positionals: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1))
      break
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg)
      continue
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined]
    if (spec.booleans.includes(name)) flags[name] = true
    else if (spec.values.includes(name)) {
      const value = inline ?? argv[++index]
      if (value === undefined) throw new Error(`--${name} needs a value`)
      flags[name] = value
    } else throw new Error(`unknown flag --${name}`)
  }
  return { flags, positionals }
}

export function positiveInt(name: string, value: string | true | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`)
  return parsed
}
