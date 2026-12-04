import z from "zod"

export const PROJECT_SLUG_MAX_LENGTH = 100

/**
 * A project's address on the website, `/progetti/<slug>`: lowercase kebab-case with at least one letter, so a path of
 * digits only is always one of the old numeric addresses (`/progetti/17`), which the website redirects.
 */
export const projectSlugSchema = z
  .string()
  .max(PROJECT_SLUG_MAX_LENGTH)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase kebab-case")
  .regex(/[a-z]/, "Use at least one letter")

/** Cuts a slug to the maximum length without leaving a dash at the end. */
const cut = (slug: string) => slug.slice(0, PROJECT_SLUG_MAX_LENGTH).replace(/-+$/, "")

/**
 * The slug a title suggests: "PoliMi Webex Enhancer" → "polimi-webex-enhancer", "@alpolimibot" → "alpolimibot". The
 * old website's project pages (`/en/projects/webeepsync/`) used this same rule, so their addresses keep working.
 * Migration 0055 fills in the existing projects with the same rule written in SQL: keep the two in step.
 */
export function projectSlugFromTitle(title: string) {
  const slug = cut(
    title
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
  )
  if (/[a-z]/.test(slug)) return slug
  return slug ? cut(`project-${slug}`) : "project"
}

/**
 * `slug`, or the first of `slug-2`, `slug-3`, … that isn't in `taken`. The slug is shortened to make room for the
 * suffix, and a shortened slug left without letters becomes `project-2`, `project-3`, … Migration 0055 numbers the
 * existing projects' slugs the same way in SQL: keep the two in step.
 */
export function freeSlug(slug: string, taken: ReadonlySet<string>) {
  if (!taken.has(slug)) return slug
  for (let n = 2; ; n++) {
    const suffix = `-${n}`
    const shortened = slug.slice(0, PROJECT_SLUG_MAX_LENGTH - suffix.length).replace(/-+$/, "")
    const candidate = `${/[a-z]/.test(shortened) ? shortened : "project"}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
}
