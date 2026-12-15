import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"

/**
 * Bundles the benchmark host inside a checkout as a production build (minified, NODE_ENV=production), like
 * `bun run build`. `@/server` starts the whole HTTP server on import; routers only use its socket registry for bot
 * commands, which the measured reads never send, so the bundle gets a stand-in that throws if one is used.
 */
export async function buildHost(checkout: string, entry = join(checkout, "scripts/bench/host.ts")): Promise<string> {
  const outdir = join(checkout, ".bench/build")
  await rm(outdir, { recursive: true, force: true })
  await mkdir(outdir, { recursive: true })
  const result = await Bun.build({
    entrypoints: [entry],
    outdir,
    target: "bun",
    minify: true,
    sourcemap: "linked",
    external: ["sharp"],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [
      {
        name: "bench-server-stub",
        setup(build) {
          build.onResolve({ filter: /^@\/server$/ }, () => ({ path: "server", namespace: "bench-stub" }))
          build.onLoad({ filter: /.*/, namespace: "bench-stub" }, () => ({
            contents: `export const WSS = new Proxy({}, { get() { throw new Error("bench: no socket server in the benchmark host") } })`,
            loader: "js",
          }))
        },
      },
    ],
  })
  if (!result.success) throw new AggregateError(result.logs, `Building the benchmark host in ${checkout} failed`)
  return join(outdir, "host.js")
}

if (import.meta.main) console.log(await buildHost(process.argv[2] ?? process.cwd()))
