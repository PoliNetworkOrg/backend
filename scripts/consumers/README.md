# Consumer release checks

`bun run consumers:check` treats Admin, the website and the Telegram bot as release tests for `@polinetwork/backend`.
It builds the client package and installs it into a throwaway checkout of each consumer at a pinned commit. Each
consumer is typechecked against the installed version, against the candidate's declarations alone and against the
candidate tarball. The run ends with one JSON matrix.

```sh
bun run consumers:check                         # everything; cheap builds only (the bot's tsup)
bun run consumers:check --consumer admin --keep # one consumer, keep its copy for a look
bun run consumers:check --mode declarations     # isolate type changes: peers stay as the consumer resolved them
bun run consumers:check inspect                 # package and contract only, no consumer (a few seconds after build)
bun run consumers:check refresh                 # move the pins to each default branch head and npm's latest
```

Installs, typechecks and builds take minutes and several GB of RAM. On a shared machine, run them one at a time,
under a wrapper such as the swarm's `heavy`. The copies go to `$TMPDIR/pn-consumers` (`--work-dir`). The bare clones
they come from stay in `~/.cache/pn-consumers` (`--cache-dir`). The matrix goes to `<work-dir>/matrix.json` (`--out`).
The exit code is 1 when anything fails.

## What it checks

1. **The package.** `bun run build:npm`, then `npm pack --ignore-scripts` from `package/`. The run records the tarball's
   sha256 and npm integrity. The tarball's source version stays 0.18.1, because release automation assigns the
   published one. Every export target must exist in the tarball. Every module the emitted `.d.ts` and `.js` files
   import must be a peer or a dependency of the package. Effect (an import or a spelled-out `Effect.Effect<…>`),
   server modules (`drizzle-orm`, `hono`, `redis`, …), Node built-ins and undeclared modules fail the run. With
   `skipLibCheck`, a consumer would silently read the affected types as `any`.
2. **The contract.** The TypeScript compiler reads `AppRouter` from the emitted declarations: every procedure's path,
   its kind and a structural fingerprint of its input and output. The declaration file must typecheck on its own. The
   run compares the contract with the published `baselineVersion`. A removed procedure, a changed kind or a removed
   export fails it. Added procedures and changed inputs or outputs are reported.
3. **Each consumer**, in a fresh copy of the pinned commit:
   - `pnpm install --frozen-lockfile`, then the consumer's typecheck with the version its lockfile installs (the
     baseline errors);
   - **declarations**: the candidate's `.d.ts` files replace the installed ones, and everything else stays as it was,
     peers included. The old files are unlinked first, so pnpm's hard-linked store is never written through;
   - **tarball**: the dependency points to the tarball, so pnpm resolves its peers afresh. The run records peer
     warnings and the resolved peer versions, and fails on an unresolved required peer;
   - the build, when the pin marks it cheap or with `--build all`.

   Errors that also occur in the baseline typecheck do not count: only new errors fail the run.
4. **The consumer's source.** A small scan finds what a typecheck cannot see:
   - untyped calls with a string path, such as `client.query("web.acknowledgements.list")` or local helpers such as
     ``query = (path) => client.query(`people.${path}`)`` (with their call sites, across files);
   - casts of a client that can hide a missing method, such as `trpc as unknown as SomeClient` or
     `backend.tg.users as UsersWithCreationHistory`;
   - typed calls, to know which procedures a consumer uses.

   An untyped call fails when the candidate lacks its path or declares it with another kind. A call or cast that is
   not in the pin's `reviewed` inventory also fails. For the website and the bot (`reviewOutputChanges`), a changed
   output of a procedure they call fails until `reviewedOutputChanges` lists it. The report lists the untyped calls the
   candidate now declares as `typable`. Switch them to typed calls once that backend is deployed, not before.

## Pins

`consumers.json` pins each consumer's repository, branch and commit, its typecheck and build commands, the source
directories to scan and its reviewed inventory:

- `refresh` moves every pin to the head of its branch with `git ls-remote`. It moves `baselineVersion` to npm's
  `latest` and clears `reviewedOutputChanges`. Commit the result with the matrix it produced.
- `--accept` writes the scan's calls and casts into `reviewed`. It accepts nothing on its own: read the report first.
  The diff is the review.
- `missingAllowed` lists paths a consumer may call although the candidate lacks them, each with a reason. An example is
  a feature-detected call that falls back on `NOT_FOUND` from an older server.

Source pins describe a checkout, not a deployment: check deployed versions separately.

## Using it from code

`scripts/consumers/index.ts` exports every step (`buildTarball`, `inspectPackageDir`, `readContract`,
`diffContracts`, `scanSource`, `judgeScan`, `replayConsumer`, `runMatrix`, …), so another script or a test can reuse
one part. `tests/consumers-check.test.ts` covers them without a network or a consumer.

## Limits

- Only pnpm consumers: all three use it.
- Types and builds only: runtime fixtures (old client against new server, uploads, long calls through the website's link
  split, the bot's sockets) are not replayed yet.
- The scan uses regular expressions, not an AST. A path built in another way is reported as `dynamic` or not seen.
  Lane A10's contract inventory covers the backend's procedures and their policies. This scan covers only what a
  consumer's own code calls. Merge the two inventories if A10 adds a consumer view, rather than keep two.
