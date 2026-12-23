import { azureDirectory } from "@/azure/directory"
import { dashboard } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { CountSchema } from "@/utils/count-schema"

/**
 * Read-only. Group membership is never changed through the API (RFC v3 §4 decision 9): the only group write is
 * `soci.members.admit` adding the user it just created to Soci, from which the IdP derives the Socio role.
 */
export default createTRPCRouter({
  getAll: policy(dashboard("azure:groups:read")).query(async () => {
    return await azureDirectory.getAllGroups()
  }),

  /** How many groups the tenant has, counted by Microsoft Graph. `getAll` reads only Graph's first page of them. */
  count: policy(dashboard("azure:groups:read"))
    .output(CountSchema)
    .query(async () => ({ count: await azureDirectory.countGroups() })),
})
