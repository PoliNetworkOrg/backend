import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  acceptScan,
  inspectCandidate,
  type MatrixOptions,
  type Mode,
  PINS_FILE,
  readPins,
  refreshPins,
  runMatrix,
  summarize,
  writePins,
} from "./index"

export const USAGE = `Replays the client package against its consumers (scripts/consumers/README.md).

  bun run consumers:check [options]            build, pack, inspect, replay every consumer, print the matrix
  bun run consumers:check inspect [options]    build, pack and inspect the package and its contract only
  bun run consumers:check refresh              move the pins to each default branch head and npm's latest

Options:
  --consumer <a,b>      only these consumers (admin, web, telegram)
  --mode <m>            both (default), declarations or tarball
  --build <b>           cheap (default), all or none
  --tarball <file>      use this tarball instead of building and packing
  --skip-build          pack package/ as it is, without build:npm
  --baseline <v|none>   published version to compare with (default: the pins' baselineVersion)
  --out <file>          write the JSON matrix here (default: <work-dir>/matrix.json)
  --pins <file>         another pins file, e.g. a consumer's pull request commit (default: consumers.json)
  --work-dir <dir>      disposable copies (default: $TMPDIR/pn-consumers)
  --cache-dir <dir>     bare clones reused across runs (default: $HOME/.cache/pn-consumers)
  --keep                keep the consumer copies for inspection
  --accept              write the scanned untyped calls and casts into consumers.json as reviewed
  --verbose             echo every command's output

Installs, typechecks and builds are heavy: on a shared machine run it under the swarm's 'heavy' wrapper.`

export function parseCli(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      consumer: { type: "string" },
      mode: { type: "string", default: "both" },
      build: { type: "string", default: "cheap" },
      tarball: { type: "string" },
      "skip-build": { type: "boolean", default: false },
      baseline: { type: "string" },
      out: { type: "string" },
      pins: { type: "string" },
      "work-dir": { type: "string" },
      "cache-dir": { type: "string" },
      keep: { type: "boolean", default: false },
      accept: { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  })
  const command = positionals[0] ?? "check"
  if (!["check", "inspect", "refresh"].includes(command)) throw new Error(`unknown command ${command}`)
  const modes: Mode[] =
    values.mode === "both"
      ? ["declarations", "tarball"]
      : values.mode === "declarations"
        ? ["declarations"]
        : ["tarball"]
  if (!["both", "declarations", "tarball"].includes(values.mode)) throw new Error(`unknown mode ${values.mode}`)
  if (!["none", "cheap", "all"].includes(values.build)) throw new Error(`unknown build ${values.build}`)
  return { command, values, modes, build: values.build as MatrixOptions["build"] }
}

async function main() {
  const parsed = (() => {
    try {
      return parseCli(process.argv.slice(2))
    } catch (error) {
      console.error(`${error instanceof Error ? error.message : error}\n\n${USAGE}`)
      process.exit(2)
    }
  })()
  if (parsed.values.help) {
    console.log(USAGE)
    return
  }
  const root = resolve(import.meta.dirname, "../..")
  const pinsFile = resolve(parsed.values.pins ?? PINS_FILE)
  const pins = await readPins(pinsFile)

  if (parsed.command === "refresh") {
    const changes = await refreshPins(pins, root)
    await writePins(pins, pinsFile)
    console.log(changes.length ? changes.join("\n") : "pins already current")
    return
  }

  const workDir = resolve(parsed.values["work-dir"] ?? join(tmpdir(), "pn-consumers"))
  const options: MatrixOptions = {
    root,
    workDir,
    cacheDir: resolve(parsed.values["cache-dir"] ?? join(process.env.HOME ?? tmpdir(), ".cache", "pn-consumers")),
    consumers: parsed.values.consumer?.split(",").map((name) => name.trim()),
    modes: parsed.modes,
    build: parsed.build,
    tarball: parsed.values.tarball && resolve(parsed.values.tarball),
    skipBuild: parsed.values["skip-build"],
    baselineVersion: parsed.values.baseline === "none" ? null : (parsed.values.baseline ?? pins.baselineVersion),
    keep: parsed.values.keep,
    echo: parsed.values.verbose,
    log: (line) => console.error(`· ${line}`),
  }
  const unknown = options.consumers?.filter((name) => !pins.consumers.some((pin) => pin.name === name)) ?? []
  if (unknown.length) throw new Error(`unknown consumer ${unknown.join(", ")}`)
  await mkdir(workDir, { recursive: true })
  const out = resolve(parsed.values.out ?? join(workDir, "matrix.json"))
  await mkdir(dirname(out), { recursive: true })

  if (parsed.command === "inspect") {
    const candidate = await inspectCandidate(options)
    const report = {
      tarball: candidate.tarball,
      inspection: candidate.inspection,
      contract: {
        procedures: candidate.contract.procedures,
        diagnostics: candidate.contract.diagnostics,
        baseline: candidate.baseline,
      },
    }
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`)
    const ok = candidate.inspection.ok && candidate.contract.diagnostics.length === 0
    console.log(`${candidate.tarball.id} sha256:${candidate.tarball.sha256} ${ok ? "pass" : "FAIL"}`)
    for (const problem of [...candidate.inspection.problems, ...candidate.contract.diagnostics])
      console.log(`  ✗ ${problem}`)
    for (const change of candidate.baseline?.breaking ?? []) console.log(`  ✗ ${change}`)
    console.log(`report: ${out}`)
    process.exitCode = ok && !candidate.baseline?.breaking.length ? 0 : 1
    return
  }

  const report = await runMatrix(pins, options)
  await writeFile(out, `${JSON.stringify(report, null, 2)}\n`)
  if (parsed.values.accept) {
    for (const consumer of report.consumers) {
      const pin = pins.consumers.find((candidate) => candidate.name === consumer.name)
      if (pin && consumer.scan) acceptScan(pin, consumer.scan.calls)
    }
    await writePins(pins, pinsFile)
    console.error("· wrote the scanned calls and casts into consumers.json: review the diff before committing")
  }
  console.log(summarize(report))
  console.log(`report: ${out}`)
  process.exitCode = report.ok ? 0 : 1
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
