/**
 * The three recommendation queries behind `groups.recommend` (README.md, "Recommendations"). Each reads what it needs in
 * a fixed number of statements, whatever the course. The context is never logged: a failure is reported by its SQLSTATE,
 * since the driver's message carries the statement's parameters.
 */
import { TRPCError } from "@trpc/server"
import { DB } from "@/db"
import { env } from "@/env"
import { logger } from "@/logger"
import { polinetcc } from "@/polinetcc"
import { sqlState } from "./prepared-search"
import { currentAcademicYear, type GroupPlatform, type GroupSignals, groupKey, noSignals } from "./ranking"
import {
  type CourseCatalogue,
  type DirectoryGroup,
  popularGroups,
  type Ranking,
  type RecommendContext,
  type RecommendedGroup,
  type RelatedGroup,
  type ResolvedCourse,
  relatedGroups,
  resolveCourse,
  type Section,
  sectionsFor,
} from "./recommend"
import {
  type Db,
  loadCatalogue,
  loadCoListed,
  loadCourses,
  loadDirectory,
  loadExamNames,
  loadLabelCourses,
} from "./recommend-store"
import { groupSignals } from "./signals"

export type RecommendOptions = {
  db?: Db
  /** For the academic year; tests fix it. */
  now?: Date
  /** `groupSignals()` unless given, which follows the switch `groups-click-signals`. */
  signals?: GroupSignals
  /** The URL of a join code; null while the shortener is off. */
  joinUrl?: ((code: string) => string) | null
}

const settings = (options: RecommendOptions) => ({
  db: options.db ?? DB,
  academicYear: currentAcademicYear(options.now, env.GROUPS_ACADEMIC_YEAR_SWITCH),
  signals: options.signals ?? groupSignals(),
  joinUrl: options.joinUrl === undefined ? (polinetcc?.joinUrl ?? null) : options.joinUrl,
})
type Settings = ReturnType<typeof settings>

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    logger.error({ code: sqlState(error) }, "[groups] recommendations failed")
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Cannot read the recommendations" })
  }
}

const rankingOf = async (groups: readonly DirectoryGroup[], { signals, academicYear }: Settings): Promise<Ranking> => ({
  academicYear,
  features: await signals.features(groups.map(groupKey)),
})

const NO_CATALOGUE: CourseCatalogue = { placements: [], tracks: [] }

async function readContext(context: RecommendContext, { db, academicYear }: Settings) {
  const [labelCourses, loaded] = await Promise.all([loadLabelCourses(db), loadCourses(db)])
  const course: ResolvedCourse = resolveCourse(context, labelCourses, loaded, academicYear)
  return { course, labelCourses }
}

async function readCourse(context: RecommendContext, using: Settings) {
  const { course } = await readContext(context, using)
  return { course, catalogue: course.catalogue ? await loadCatalogue(using.db, course.catalogue) : NO_CATALOGUE }
}

/** Everything for a course: its groups, its cohort's, its exams by study year, electives and what is popular there. */
export const recommendForContext = (
  input: { context: RecommendContext; limit?: number },
  options: RecommendOptions = {}
): Promise<{ sections: Section[] }> =>
  guarded(async () => {
    const using = settings(options)
    const [groups, { course, catalogue }] = await Promise.all([
      loadDirectory(using.db, using.joinUrl),
      readCourse(input.context, using),
    ])
    const ranking = await rankingOf(groups, using)
    return { sections: sectionsFor(input.context, course, groups, catalogue, ranking, input.limit) }
  })

/** The groups next to one, through its exams. None for a group without exams, or one that isn't listed. */
export const recommendRelated = (
  input: { platform: GroupPlatform; groupId: number; context?: RecommendContext; limit: number },
  options: RecommendOptions = {}
): Promise<{ groups: RelatedGroup[] }> =>
  guarded(async () => {
    const using = settings(options)
    const groups = await loadDirectory(using.db, using.joinUrl)
    const source = groups.find((group) => group.type === input.platform && group.id === input.groupId)
    if (!source || source.exams.length === 0) return { groups: [] }
    const { context } = input
    const examCodes = source.exams.map((exam) => exam.examCode)
    const [coListed, examNames, read, ranking] = await Promise.all([
      loadCoListed(using.db, examCodes),
      loadExamNames(using.db, examCodes),
      context
        ? readContext(context, using)
        : loadLabelCourses(using.db).then((labelCourses) => ({ labelCourses, course: null })),
      rankingOf(groups, using),
    ])
    const within = context && read.course ? { context, course: read.course } : undefined
    return {
      groups: relatedGroups(source, groups, coListed, examNames, read.labelCourses, ranking, {
        context: within,
        limit: input.limit,
      }),
    }
  })

/** The most clicked groups of a course, or among the `extra` ones. None while the click signals are off. */
export const recommendPopular = (
  input: { context?: RecommendContext; platform?: GroupPlatform; limit?: number },
  options: RecommendOptions = {}
): Promise<{ groups: RecommendedGroup[] }> =>
  guarded(async () => {
    const using = settings(options)
    if (using.signals === noSignals) return { groups: [] }
    const { context, platform, limit } = input
    const [groups, read] = await Promise.all([
      loadDirectory(using.db, using.joinUrl),
      context ? readCourse(context, using) : null,
    ])
    const ranking = await rankingOf(groups, using)
    return {
      groups: popularGroups(groups, ranking, {
        context: context && read ? { context, ...read } : undefined,
        platform,
        limit,
      }),
    }
  })
