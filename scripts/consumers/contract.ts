import { createHash } from "node:crypto"
import ts from "typescript"

export type ProcedureKind = "query" | "mutation" | "subscription"

export interface Procedure {
  path: string
  kind: ProcedureKind
  /** hash of the structural description of the input and output types */
  input: string
  output: string
  /** top-level fields of the output (of its element, for a list); empty for a scalar */
  outputFields: string[]
}

export interface Contract {
  source: string
  procedures: Procedure[]
  /** errors TypeScript reports in the declaration file itself, without `skipLibCheck`'s cover */
  diagnostics: string[]
}

const MAX_DEPTH = 7

/**
 * Reads `AppRouter` from an emitted declaration entry with the TypeScript compiler: every procedure's dotted path,
 * kind and a fingerprint of its input and output. Peer types (`@trpc/server`, `zod`, …) resolve the way a consumer's
 * would, from node_modules above the declaration file: `linkModules` provides one next to an extracted package.
 */
export function readContract(declarationFile: string): Contract {
  const program = ts.createProgram([declarationFile], {
    noEmit: true,
    strict: true,
    skipLibCheck: false,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
  })
  const checker = program.getTypeChecker()
  const source = program.getSourceFile(declarationFile)
  if (!source) throw new Error(`TypeScript could not read ${declarationFile}`)
  const diagnostics = ts
    .getPreEmitDiagnostics(program, source)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
  const moduleSymbol = checker.getSymbolAtLocation(source)
  const exported =
    moduleSymbol && checker.getExportsOfModule(moduleSymbol).find((symbol) => symbol.name === "AppRouter")
  if (!exported) throw new Error(`${declarationFile} does not export AppRouter`)
  const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
  const router = checker.getDeclaredTypeOfSymbol(symbol)

  const property = (type: ts.Type, name: string) => {
    const found = type.getProperty(name)
    return found ? checker.getTypeOfSymbol(found) : undefined
  }
  const isLibraryType = libraryTypeCheck(source.fileName)
  const describe = typeDescriber(checker, isLibraryType)
  const record = property(property(router, "_def") ?? router, "record")
  if (!record) throw new Error("AppRouter has no _def.record: not a tRPC 11 router")

  const procedures: Procedure[] = []
  const walk = (type: ts.Type, prefix: string, depth: number) => {
    if (depth > 12) return
    for (const member of type.getProperties()) {
      const memberType = checker.getTypeOfSymbol(member)
      const def = property(memberType, "_def")
      const kind = def && property(def, "type")
      if (kind?.isStringLiteral() && def) {
        const types = property(def, "$types")
        const input = types && property(types, "input")
        const output = types && property(types, "output")
        procedures.push({
          path: `${prefix}${member.name}`,
          kind: kind.value as ProcedureKind,
          input: fingerprint(input ? describe(input) : "unknown"),
          output: fingerprint(output ? describe(output) : "unknown"),
          outputFields: output ? topLevelFields(checker, isLibraryType, output) : [],
        })
      } else {
        walk(memberType, `${prefix}${member.name}.`, depth + 1)
      }
    }
  }
  walk(record, "", 0)
  procedures.sort((a, b) => a.path.localeCompare(b.path))
  return { source: declarationFile, procedures, diagnostics }
}

function fingerprint(description: string) {
  return createHash("sha256").update(description).digest("hex").slice(0, 16)
}

/** A type declared outside the package's own declaration file (`Date`, a zod or tRPC type): named, not expanded. */
function libraryTypeCheck(rootFile: string) {
  return (type: ts.Type) => {
    const declaration = (type.aliasSymbol ?? type.getSymbol())?.declarations?.[0]
    if (!declaration) return false
    return declaration.getSourceFile().fileName !== rootFile
  }
}

/** A structural description: aliases are expanded, so a field added deep in a named type still changes it. */
function typeDescriber(checker: ts.TypeChecker, isLibraryType: (type: ts.Type) => boolean) {
  const text = (type: ts.Type) => checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation)
  const describe = (type: ts.Type, depth: number, seen: Set<ts.Type>): string => {
    if (depth > MAX_DEPTH || seen.has(type)) return text(type)
    if (type.isUnion() || type.isIntersection()) {
      const parts = type.types.map((part) => describe(part, depth + 1, seen)).sort()
      return parts.join(type.isUnion() ? " | " : " & ")
    }
    if (checker.isArrayType(type)) {
      const [element] = checker.getTypeArguments(type as ts.TypeReference)
      return `${element ? describe(element, depth + 1, seen) : "unknown"}[]`
    }
    if (checker.isTupleType(type)) {
      const elements = checker.getTypeArguments(type as ts.TypeReference)
      return `[${elements.map((element) => describe(element, depth + 1, seen)).join(", ")}]`
    }
    if (!(type.flags & ts.TypeFlags.Object) || isLibraryType(type)) return text(type)
    const next = new Set(seen).add(type)
    const fields = type
      .getProperties()
      .map((member) => {
        const optional = member.flags & ts.SymbolFlags.Optional ? "?" : ""
        return `${member.name}${optional}: ${describe(checker.getTypeOfSymbol(member), depth + 1, next)}`
      })
      .sort()
    const calls = type.getCallSignatures().length ? ["(call)"] : []
    return `{ ${[...calls, ...fields].join("; ")} }`
  }
  return (type: ts.Type) => describe(type, 0, new Set())
}

function topLevelFields(checker: ts.TypeChecker, isLibraryType: (type: ts.Type) => boolean, type: ts.Type): string[] {
  const element = checker.isArrayType(type) ? checker.getTypeArguments(type as ts.TypeReference)[0] : type
  if (element?.isUnion()) {
    return [...new Set(element.types.flatMap((part) => topLevelFields(checker, isLibraryType, part)))].sort()
  }
  if (!element || !(element.flags & ts.TypeFlags.Object) || isLibraryType(element)) return []
  return element
    .getProperties()
    .map((member) => member.name)
    .sort()
}

export interface ContractDiff {
  added: string[]
  removed: string[]
  kindChanged: { path: string; before: ProcedureKind; after: ProcedureKind }[]
  inputChanged: string[]
  outputChanged: { path: string; fieldsAdded: string[]; fieldsRemoved: string[] }[]
}

export function diffContracts(before: Procedure[], after: Procedure[]): ContractDiff {
  const old = new Map(before.map((procedure) => [procedure.path, procedure]))
  const next = new Map(after.map((procedure) => [procedure.path, procedure]))
  const diff: ContractDiff = { added: [], removed: [], kindChanged: [], inputChanged: [], outputChanged: [] }
  for (const procedure of after) {
    const previous = old.get(procedure.path)
    if (!previous) {
      diff.added.push(procedure.path)
      continue
    }
    if (previous.kind !== procedure.kind) {
      diff.kindChanged.push({ path: procedure.path, before: previous.kind, after: procedure.kind })
    }
    if (previous.input !== procedure.input) diff.inputChanged.push(procedure.path)
    if (previous.output !== procedure.output) {
      const was = new Set(previous.outputFields)
      const is = new Set(procedure.outputFields)
      diff.outputChanged.push({
        path: procedure.path,
        fieldsAdded: procedure.outputFields.filter((field) => !was.has(field)),
        fieldsRemoved: previous.outputFields.filter((field) => !is.has(field)),
      })
    }
  }
  for (const procedure of before) if (!next.has(procedure.path)) diff.removed.push(procedure.path)
  return diff
}

/** Removing a procedure or changing its kind breaks every caller that still uses it. */
export function breakingChanges(diff: ContractDiff) {
  return [
    ...diff.removed.map((path) => `removed ${path}`),
    ...diff.kindChanged.map((change) => `${change.path} changed from ${change.before} to ${change.after}`),
  ]
}
