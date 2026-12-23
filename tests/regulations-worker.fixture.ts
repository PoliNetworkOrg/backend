import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWorkerClient } from "@/regulations/compile/client"
import { type AssetBundle, bundleHash, sourceHash } from "@/regulations/compile/protocol"

const dir = mkdtempSync(join(tmpdir(), "regs-worker-"))
process.env.WORKER_WORK_DIR = join(dir, "work")
process.env.WORKER_TMP_DIR = dir
process.env.WORKER_PORT = "0"
process.env.WORKER_SECRET = "s3cret"
await mkdir(join(dir, "work/assets"), { recursive: true })
const { startWorker } = await import("@/regulations/worker/server")
const server = startWorker()
const checked: string[] = []
try {
  const assets: AssetBundle = {
    version: 1,
    files: { "shared/esempio.sty": Buffer.from("\\newcommand\\esempio{Esempio}\n").toString("base64") },
  }
  const assetsHash = await bundleHash(assets)
  let uploads = 0
  const client = createWorkerClient({
    url: `http://127.0.0.1:${server.port}`,
    secret: "s3cret",
    loadAssets: async () => {
      uploads++
      return assets
    },
  })
  const doc = (body: string) => ({
    "main.tex": `\\documentclass{article}\\usepackage{esempio}\\begin{document}\\esempio{} ${body}\\end{document}\n`,
  })
  const compile = async (files: Record<string, string>) =>
    client.compile({
      key: "d1",
      hash: await sourceHash({ entry: "main.tex", files, assets: assetsHash }),
      entry: "main.tex",
      assets: assetsHash,
      files,
    })
  const ok = await compile(doc("ciao"))
  assert.equal(ok.status === "done" && ok.ok, true)
  assert.equal(
    Buffer.from(ok.status === "done" ? (ok.pdf ?? "") : "", "base64")
      .subarray(0, 4)
      .toString(),
    "%PDF"
  )
  assert.equal(uploads, 1)
  checked.push("compiles a PDF with the shared files under shared/ next to the entry, after uploading the assets")

  const broken = await compile(doc("\\begin{commi}"))
  assert.equal(broken.status === "done" && broken.ok, false)
  assert.equal(broken.status === "done" ? broken.errors[0]?.file : null, "main.tex")
  checked.push("reports a LaTeX error with its file")

  const outside = await compile(doc("\\immediate\\openout1=/tmp/regs-escape.txt\\immediate\\write1{x}"))
  assert.equal(outside.status === "done" && outside.ok, false)
  assert.equal(existsSync("/tmp/regs-escape.txt"), false)
  checked.push("refuses writes outside the workdir (openout_any=p)")

  const shell = await compile(doc(`\\immediate\\write18{touch ${dir}/pwned}`))
  assert.equal(shell.status, "done")
  assert.equal(existsSync(join(dir, "pwned")), false)
  checked.push("runs no shell commands (-no-shell-escape)")

  // A template's whole shared tree: a package two directories down and a font loaded by file name only, both found
  // through TEXINPUTS / OPENTYPEFONTS (./shared//). The font is renamed, so nothing but the shared tree has it.
  const fontPath = spawnSync("kpsewhich", ["lmroman10-regular.otf"]).stdout.toString().trim()
  const tree: AssetBundle = {
    version: 1,
    files: {
      "shared/stili/annidati/profondo.sty": Buffer.from("\\newcommand\\profondo{Profondo}\n").toString("base64"),
      "shared/fonts/TestoProva-Regular.otf": readFileSync(fontPath).toString("base64"),
    },
  }
  const treeHash = await bundleHash(tree)
  const treeClient = createWorkerClient({
    url: `http://127.0.0.1:${server.port}`,
    secret: "s3cret",
    loadAssets: async () => tree,
  })
  const deep = {
    "main.tex":
      "\\documentclass{article}\\usepackage{fontspec}\\setmainfont{TestoProva-Regular.otf}\\usepackage{profondo}" +
      "\\begin{document}\\profondo{} ciao\\end{document}\n",
  }
  const nested = await treeClient.compile({
    key: "d2",
    hash: await sourceHash({ entry: "main.tex", files: deep, assets: treeHash }),
    entry: "main.tex",
    assets: treeHash,
    files: deep,
  })
  assert.equal(nested.status === "done" && nested.ok, true, nested.status === "done" ? nested.log.slice(-2000) : "")
  assert.match(nested.status === "done" ? nested.log : "", /TestoProva-Regular\.otf/)
  checked.push("finds packages and fonts anywhere in the shared tree (TEXINPUTS, OPENTYPEFONTS)")

  // The same workdir with another bundle: the old bundle's files are gone, so a dropped file can't linger.
  const stale = await treeClient.compile({
    key: "d2",
    hash: await sourceHash({ entry: "main.tex", files: deep, assets: assetsHash }),
    entry: "main.tex",
    assets: assetsHash,
    files: deep,
  })
  assert.equal(stale.status === "done" && stale.ok, false)
  checked.push("relinking a workdir to another bundle removes the previous bundle's files")

  // A source at the same path as an asset is written in the workdir, never through the link into the shared bundle.
  const cachedSty = join(dir, "work/assets", assetsHash, "shared/esempio.sty")
  const shadow = {
    ...doc("ombra"),
    "shared/esempio.sty": "\\newcommand\\esempio{Sovrascritto}\n",
  }
  const shadowed = await client.compile({
    key: "d3",
    hash: await sourceHash({ entry: "main.tex", files: shadow, assets: assetsHash }),
    entry: "main.tex",
    assets: assetsHash,
    files: shadow,
  })
  assert.equal(shadowed.status === "done" && shadowed.ok, true)
  assert.equal(readFileSync(cachedSty, "utf8"), "\\newcommand\\esempio{Esempio}\n")
  checked.push("a source at an asset's path never changes the cached bundle")

  // LaTeX that opens an asset's path for writing reaches the link in its workdir: the cached file must stay as it was.
  const overwrite = doc("\\newwrite\\f\\immediate\\openout\\f=shared/esempio.sty\\immediate\\write\\f{\\relax}")
  const written = await client.compile({
    key: "d4",
    hash: await sourceHash({ entry: "main.tex", files: overwrite, assets: assetsHash }),
    entry: "main.tex",
    assets: assetsHash,
    files: overwrite,
  })
  assert.equal(written.status === "done" && written.ok, false)
  assert.equal(readFileSync(cachedSty, "utf8"), "\\newcommand\\esempio{Esempio}\n")
  const after = await compile(doc("dopo"))
  assert.equal(after.status === "done" && after.ok, true)
  checked.push("LaTeX can't write to the cached bundle through an asset's link")

  // A missing font must not start TeX's font generators: other compiles could read this workdir through their processes.
  // Each one that ran and failed is listed in missfont.log.
  const fontless = await client.compile({
    key: "d5",
    hash: "0".repeat(64),
    entry: "main.tex",
    assets: assetsHash,
    files: doc("\\suppressfontnotfounderror=1 \\font\\x=nosuchfont10 "),
  })
  assert.equal(fontless.status === "done" && fontless.ok, true)
  const workdirs = readdirSync(join(dir, "work/w"), { recursive: true }).map(String)
  assert.ok(workdirs.some((path) => path.endsWith("main.pdf")))
  assert.deepEqual(
    workdirs.filter((path) => path.endsWith("missfont.log")),
    []
  )
  checked.push("a missing font starts none of TeX's font generators")

  // Compiles that miss the same bundle upload it at the same time: every upload succeeds.
  const shared: AssetBundle = {
    version: 1,
    files: Object.fromEntries(
      Array.from({ length: 20 }, (_, n) => [`shared/f${n}.sty`, Buffer.from(`${n}`).toString("base64")])
    ),
  }
  const sharedHash = await bundleHash(shared)
  const statuses = await Promise.all(
    Array.from({ length: 16 }, () =>
      fetch(`http://127.0.0.1:${server.port}/assets/${sharedHash}`, {
        method: "PUT",
        headers: { authorization: "Bearer s3cret" },
        body: JSON.stringify(shared),
      }).then((response) => response.status)
    )
  )
  assert.deepEqual(statuses, Array(16).fill(200))
  assert.deepEqual(
    readdirSync(join(dir, "work/assets")).filter((name) => name.startsWith(sharedHash)),
    [sharedHash]
  )
  assert.equal(readdirSync(join(dir, "work/assets", sharedHash, "shared")).length, 20)
  checked.push("uploads of the same bundle at the same time all succeed")

  const unauthorized = await fetch(`http://127.0.0.1:${server.port}/compile`, { method: "POST", body: "{}" })
  assert.equal(unauthorized.status, 401)
  checked.push("refuses requests without the shared secret")
  console.log(JSON.stringify({ checked }))
} finally {
  server.stop(true)
}
