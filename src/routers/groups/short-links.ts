import { z } from "zod"
import { shortLinks } from "@/groups/short-links"
import { dashboard } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"

export default createTRPCRouter({
  /**
   * The state of the sync with polinet.cc (README.md, "Short links"): whether it is on, how many links it has still to
   * push or remove (0 while off), and when the shortener last took a change or the nightly list.
   */
  status: policy(dashboard("admin:access"))
    .output(z.object({ enabled: z.boolean(), pending: z.number().int(), lastSyncedAt: z.date().nullable() }))
    .query(() => shortLinks.status()),
})
