import { TRPCError } from "@trpc/server"
import { eq } from "drizzle-orm"
import type { DB } from "@/db"
import { mergedSubjects } from "@/db/schema/common/account-merges"
import { lockAccountMerge } from "@/idp/account-merge-lock"

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

/** A retired account's permissions belong to its old session. Keep the subject live until the write commits. */
export async function requireLiveAssociationActor(tx: Tx, sub: string) {
  await lockAccountMerge(tx, "shared")
  const [alias] = await tx.select({ sub: mergedSubjects.sub }).from(mergedSubjects).where(eq(mergedSubjects.sub, sub))
  if (alias)
    throw new TRPCError({ code: "CONFLICT", message: "Your account was merged. Sign in again before continuing." })
}
