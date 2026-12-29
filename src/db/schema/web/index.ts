import * as acknowledgements from "./acknowledgements"
import * as associationPortal from "./association-portal"
import * as associations from "./associations"
import * as documents from "./documents"
import * as faqs from "./faqs"
import * as freshman from "./freshman"
import * as groupLinkReports from "./group-link-reports"
import * as guides_matricole from "./guides_matricole"
import * as posts from "./posts"
import * as projectPortal from "./project-portal"
import * as projects from "./projects"
import * as test from "./test"

export const schema = {
  ...acknowledgements,
  ...associations,
  ...associationPortal,
  ...test,
  ...faqs,
  ...freshman,
  ...posts,
  ...projects,
  ...projectPortal,
  ...guides_matricole,
  ...documents,
  ...groupLinkReports,
}
