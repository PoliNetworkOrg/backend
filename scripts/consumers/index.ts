import { readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { breakingChanges, type ContractDiff, diffContracts, type Procedure, readContract } from "./contract"
import { run, runOrThrow } from "./exec"
import {
  buildTarball,
  declarationEntry,
  describeTarball,
  diffNames,
  type ExportDiff,
  extractTarball,
  fetchPublishedTarball,
  type Inspection,
  inspectPackageDir,
  PACKAGE_NAME,
  type Tarball,
} from "./package"
import {
  build,
  type ConsumerPin,
  checkoutCopy,
  ensureMirror,
  frozenInstall,
  installedVersion,
  installTarball,
  newErrors,
  type ResolvedPeer,
  resolvedPeers,
  type StepResult,
  swapDeclarations,
  type TscError,
  type TypecheckResult,
  typecheck,
} from "./replay"
import {
  castKey,
  judgeScan,
  type ScanVerdict,
  type SourceScan,
  scanSource,
  stringCallKey,
  usedProcedures,
} from "./scan"

export * from "./contract"
export * from "./package"
export * from "./replay"
export * from "./scan"

export const PINS_FILE = join(import.meta.dirname, "consumers.json")

export interface Pins {
  /** the published version the candidate's declarations are compared with */
  baselineVersion: string
  /** procedures whose output change someone has accepted for the website or the bot: `path` → reason */
  reviewedOutputChanges: Record<string, string>
  consumers: ConsumerPin[]
}

export async function readPins(file = PINS_FILE): Promise<Pins> {
  return JSON.parse(await readFile(file, "utf8")) as Pins
}

/** Writes the pins and formats them as `biome ci` expects. */
export async function writePins(pins: Pins, file = PINS_FILE) {
  await writeFile(file, `${JSON.stringify(pins, null, 2)}\n`)
  await run(["bun", "x", "biome", "format", "--write", file], { cwd: dirname(file) })
}

/** Moves every pin to its repository's current default-branch head and the baseline to npm's `latest`. */
export async function refreshPins(pins: Pins, cwd: string) {
  const changes: string[] = []
  for (const pin of pins.consumers) {
    const remote = await runOrThrow(["git", "ls-remote", pin.repo, `refs/heads/${pin.branch}`], { cwd })
    const sha = remote.output.trim().split(/\s+/)[0]
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${pin.name}: no ${pin.branch} on ${pin.repo}`)
    if (sha !== pin.sha) changes.push(`${pin.name}: ${pin.sha.slice(0, 7)} → ${sha.slice(0, 7)}`)
    pin.sha = sha
  }
  const latest = (await runOrThrow(["npm", "view", PACKAGE_NAME, "version"], { cwd })).output.trim()
  if (latest && latest !== pins.baselineVersion) {
    changes.push(`baseline: ${pins.baselineVersion} → ${latest} (reviewed output changes cleared)`)
    pins.baselineVersion = latest
    pins.reviewedOutputChanges = {}
  }
  return changes
}

export type Mode = "declarations" | "tarball"

export interface MatrixOptions {
  root: string
  workDir: string
  cacheDir: string
  consumers?: string[]
  modes: Mode[]
  /** `cheap` runs the builds a pin marks cheap */
  build: "none" | "cheap" | "all"
  /** an already packed tarball: skips `build:npm` and `npm pack` */
  tarball?: string
  /** pack `package/` as it is, without `build:npm` */
  skipBuild?: boolean
  /** a published version to compare with, or null to skip the comparison */
  baselineVersion: string | null
  keep?: boolean
  echo?: boolean
  log?: (line: string) => void
}

export interface ConsumerReport {
  name: string
  repo: string
  sha: string
  ok: boolean
  failures: string[]
  installedVersion: string | null
  install: StepResult | null
  baseline: TypecheckResult | null
  declarations: (TypecheckResult & { swapped: string[]; newErrors: TscError[] }) | null
  tarball:
    | (TypecheckResult & {
        install: StepResult & { peerWarnings: string[] }
        peers: Record<string, ResolvedPeer>
        newErrors: TscError[]
      })
    | null
  build: StepResult | { skipped: string } | null
  scan: (ScanVerdict & { calls: SourceScan }) | null
  /** procedures the consumer calls whose output changed since the baseline */
  outputChanges: string[]
}

export interface MatrixReport {
  generatedAt: string
  backend: { root: string; commit: string | null; dirty: boolean }
  tarball: Tarball
  inspection: Inspection
  contract: {
    procedures: number
    diagnostics: string[]
    baseline: {
      version: string
      tarball: Tarball
      exports: ExportDiff
      diff: ContractDiff
      breaking: string[]
    } | null
  }
  consumers: ConsumerReport[]
  ok: boolean
  failures: string[]
}

async function gitState(root: string) {
  const commit = await run(["git", "rev-parse", "HEAD"], { cwd: root })
  const status = await run(["git", "status", "--porcelain"], { cwd: root })
  return { commit: commit.code === 0 ? commit.output.trim() : null, dirty: status.output.trim().length > 0 }
}

/** The client package, its inspection and its contract, without any consumer. */
export async function inspectCandidate(options: MatrixOptions) {
  const log = options.log ?? (() => undefined)
  const packDir = join(options.workDir, "pack")
  log(options.tarball ? `using ${options.tarball}` : "building the client package (build:npm, npm pack)")
  const tarball = options.tarball
    ? await describeTarball(options.tarball)
    : await buildTarball(options.root, packDir, { skipBuild: options.skipBuild, echo: options.echo })
  log(`tarball ${tarball.id} sha256 ${tarball.sha256}`)
  const modules = join(options.root, "node_modules")
  const packageDir = await extractTarball(tarball.file, join(options.workDir, "candidate"), modules)
  const inspection = await inspectPackageDir(packageDir)
  const contract = readContract(await declarationEntry(packageDir))
  log(`contract: ${contract.procedures.length} procedures`)

  let baseline: MatrixReport["contract"]["baseline"] = null
  if (options.baselineVersion) {
    const published = await fetchPublishedTarball(options.baselineVersion, join(options.workDir, "baseline-pack"))
    const publishedDir = await extractTarball(published.file, join(options.workDir, "baseline"), modules)
    const publishedInspection = await inspectPackageDir(publishedDir)
    const before = readContract(await declarationEntry(publishedDir))
    const diff = diffContracts(before.procedures, contract.procedures)
    baseline = {
      version: options.baselineVersion,
      tarball: published,
      exports: diffNames(publishedInspection.typeExports, inspection.typeExports),
      diff,
      breaking: breakingChanges(diff),
    }
    log(`baseline ${options.baselineVersion}: +${diff.added.length} -${diff.removed.length} procedures`)
  }
  return { tarball, packageDir, inspection, contract, baseline }
}

/** Replays one consumer against the candidate in a disposable copy. */
export async function replayConsumer(
  pin: ConsumerPin,
  candidate: { tarball: Tarball; packageDir: string; procedures: Procedure[]; changedOutputs: Set<string> },
  pins: Pins,
  options: MatrixOptions
): Promise<ConsumerReport> {
  const log = options.log ?? (() => undefined)
  const report: ConsumerReport = {
    name: pin.name,
    repo: pin.repo,
    sha: pin.sha,
    ok: false,
    failures: [],
    installedVersion: null,
    install: null,
    baseline: null,
    declarations: null,
    tarball: null,
    build: null,
    scan: null,
    outputChanges: [],
  }
  const fail = (message: string) => report.failures.push(message)
  let dir: string | null = null
  try {
    log(`${pin.name}: checkout ${pin.sha.slice(0, 7)}`)
    dir = await checkoutCopy(pin, await ensureMirror(pin, options.cacheDir), options.workDir)

    const paths = new Set(candidate.procedures.map((procedure) => procedure.path))
    const calls = await scanSource(dir, pin.sourceDirs, paths)
    const verdict = judgeScan(calls, candidate.procedures, pin.reviewed)
    report.scan = { ...verdict, calls }
    for (const missing of verdict.missing) fail(`${missing.key} at ${missing.at}: ${missing.reason}`)
    for (const key of verdict.unreviewedCalls) fail(`unreviewed untyped call ${key}`)
    for (const key of verdict.unreviewedCasts) fail(`unreviewed client cast ${key}`)
    for (const path of usedProcedures(calls)) {
      if (candidate.changedOutputs.has(path)) report.outputChanges.push(path)
    }
    if (pin.reviewOutputChanges) {
      for (const path of report.outputChanges) {
        if (!(path in pins.reviewedOutputChanges)) fail(`unreviewed output change of ${path}, which ${pin.name} calls`)
      }
    }

    log(`${pin.name}: frozen install`)
    report.install = await frozenInstall(pin, dir, options.echo)
    if (!report.install.ok) {
      fail("frozen install failed")
      return report
    }
    report.installedVersion = await installedVersion(dir)

    log(`${pin.name}: typecheck with the installed ${PACKAGE_NAME}@${report.installedVersion}`)
    report.baseline = await typecheck(dir, pin.typecheck, options.echo)
    const baselineErrors = report.baseline.errors

    if (options.modes.includes("declarations")) {
      log(`${pin.name}: typecheck with the candidate's declarations only`)
      const swapped = await swapDeclarations(dir, candidate.packageDir)
      const result = await typecheck(dir, pin.typecheck, options.echo)
      const added = newErrors(baselineErrors, result.errors)
      report.declarations = { ...result, swapped, newErrors: added }
      if (added.length > 0) fail(`declarations: ${added.length} new type errors`)
      else if (!result.ok && report.baseline.ok) fail("declarations: typecheck failed")
    }

    if (options.modes.includes("tarball")) {
      log(`${pin.name}: install the tarball and typecheck`)
      const install = await installTarball(dir, candidate.tarball.file, options.echo)
      if (!install.ok) {
        report.tarball = { ok: false, durationMs: 0, command: "", errors: [], install, peers: {}, newErrors: [] }
        fail("tarball install failed")
      } else {
        const peers = await resolvedPeers(dir)
        const result = await typecheck(dir, pin.typecheck, options.echo)
        const added = newErrors(baselineErrors, result.errors)
        report.tarball = { ...result, install, peers, newErrors: added }
        if (added.length > 0) fail(`tarball: ${added.length} new type errors`)
        else if (!result.ok && report.baseline.ok) fail("tarball: typecheck failed")
        for (const [name, peer] of Object.entries(peers)) {
          if (!peer.resolved && !peer.optional) {
            fail(`tarball: peer ${name} is not resolved`)
          }
        }

        const wantsBuild = pin.build && (options.build === "all" || (options.build === "cheap" && pin.build.cheap))
        if (!pin.build) report.build = { skipped: "no build command" }
        else if (!wantsBuild) report.build = { skipped: `build not run (--build ${options.build})` }
        else {
          log(`${pin.name}: build`)
          report.build = await build(dir, pin.build.command, options.echo)
          if (!report.build.ok) fail("build failed")
        }
      }
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  } finally {
    if (dir && !options.keep) await rm(dir, { recursive: true, force: true })
  }
  report.ok = report.failures.length === 0
  return report
}

/** Builds the candidate once and replays every selected consumer against it, one at a time. */
export async function runMatrix(pins: Pins, options: MatrixOptions): Promise<MatrixReport> {
  const candidate = await inspectCandidate(options)
  const changedOutputs = new Set(candidate.baseline?.diff.outputChanged.map((change) => change.path) ?? [])
  const selected = pins.consumers.filter((pin) => !options.consumers || options.consumers.includes(pin.name))
  const consumers: ConsumerReport[] = []
  for (const pin of selected) {
    consumers.push(
      await replayConsumer(
        pin,
        {
          tarball: candidate.tarball,
          packageDir: candidate.packageDir,
          procedures: candidate.contract.procedures,
          changedOutputs,
        },
        pins,
        options
      )
    )
  }

  const failures = [
    ...candidate.inspection.problems.map((problem) => `package: ${problem}`),
    ...candidate.contract.diagnostics.map((diagnostic) => `declarations: ${diagnostic}`),
    ...(candidate.baseline?.breaking ?? []).map((change) => `contract: ${change}`),
    ...(candidate.baseline?.exports.removed ?? []).map((name) => `package: export ${name} was removed`),
    ...consumers.flatMap((consumer) => consumer.failures.map((failure) => `${consumer.name}: ${failure}`)),
  ]
  return {
    generatedAt: new Date().toISOString(),
    backend: { root: options.root, ...(await gitState(options.root)) },
    tarball: candidate.tarball,
    inspection: candidate.inspection,
    contract: {
      procedures: candidate.contract.procedures.length,
      diagnostics: candidate.contract.diagnostics,
      baseline: candidate.baseline,
    },
    consumers,
    ok: failures.length === 0,
    failures,
  }
}

/** Writes the current scan into the reviewed inventory: run after reading the report, never blindly. */
export function acceptScan(pin: ConsumerPin, scan: SourceScan) {
  pin.reviewed.stringCalls = [...new Set(scan.stringCalls.map(stringCallKey))].sort()
  pin.reviewed.casts = [...new Set(scan.casts.map(castKey))].sort()
}

/** One line per consumer and mode, for the terminal. */
export function summarize(report: MatrixReport) {
  const mark = (ok: boolean | undefined) => (ok === undefined ? "–" : ok ? "pass" : "FAIL")
  const lines = [
    `${report.tarball.id} sha256:${report.tarball.sha256.slice(0, 16)} ${report.tarball.bytes} B, package ${mark(report.inspection.ok)}`,
  ]
  const baseline = report.contract.baseline
  if (baseline) {
    const diff = baseline.diff
    lines.push(
      `vs ${baseline.version}: +${diff.added.length} -${diff.removed.length} procedures, ${diff.kindChanged.length} kind, ${diff.inputChanged.length} input, ${diff.outputChanged.length} output changes`
    )
  }
  for (const consumer of report.consumers) {
    const decl = consumer.declarations
    const tar = consumer.tarball
    const buildResult = consumer.build && "ok" in consumer.build ? consumer.build.ok : undefined
    lines.push(
      [
        consumer.name.padEnd(9),
        consumer.sha.slice(0, 7),
        `installed ${consumer.installedVersion ?? "?"}: ${mark(consumer.baseline?.ok)}`,
        `declarations: ${decl ? `${mark(decl.newErrors.length === 0 && (decl.ok || !consumer.baseline?.ok))} (+${decl.newErrors.length})` : "–"}`,
        `tarball: ${tar ? `${mark(tar.install.ok && tar.newErrors.length === 0)} (+${tar.newErrors.length})` : "–"}`,
        `build: ${mark(buildResult)}`,
        `untyped ${consumer.scan?.counts.stringCalls ?? 0}, casts ${consumer.scan?.counts.casts ?? 0}`,
        consumer.ok ? "OK" : "FAIL",
      ].join(" | ")
    )
  }
  for (const failure of report.failures) lines.push(`  ✗ ${failure}`)
  lines.push(report.ok ? "matrix: pass" : "matrix: FAIL")
  return lines.join("\n")
}
