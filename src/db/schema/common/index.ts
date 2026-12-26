import * as accountMerges from "./account-merges"
import * as auditEvents from "./audit-events"
import * as dashboardFavorites from "./dashboard-favorites"
import * as groupJoinLinks from "./group-join-links"
import * as groupLabels from "./group-labels"
import * as groupSearch from "./group-search"
import * as groupSignals from "./group-signals"
import * as groupSuggestions from "./group-suggestions"
import * as idpState from "./idp-state"
import * as switches from "./switches"
import * as webhookDeliveries from "./webhook-deliveries"

export const schema = {
  ...accountMerges,
  ...auditEvents,
  ...dashboardFavorites,
  ...groupJoinLinks,
  ...groupLabels,
  ...groupSearch,
  ...groupSignals,
  ...groupSuggestions,
  ...idpState,
  ...switches,
  ...webhookDeliveries,
}
