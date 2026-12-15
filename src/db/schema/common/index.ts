import * as accountMerges from "./account-merges"
import * as auditEvents from "./audit-events"
import * as groupLabels from "./group-labels"
import * as groupSearch from "./group-search"
import * as idpState from "./idp-state"
import * as webhookDeliveries from "./webhook-deliveries"

export const schema = {
  ...accountMerges,
  ...auditEvents,
  ...groupLabels,
  ...groupSearch,
  ...idpState,
  ...webhookDeliveries,
}
