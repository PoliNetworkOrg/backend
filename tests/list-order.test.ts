import { sql } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import { expect, it } from "vitest"
import { listOrder } from "@/utils/db"

const render = (fragment: ReturnType<typeof sql>) => new PgDialect().sqlToQuery(fragment)

it("passes a list of any length as one bigint array parameter, numbered from zero", () => {
  const order = listOrder([3, 1, 2])
  expect(render(sql`select ${order.id}, ${order.position} from ${order.source}`)).toMatchObject({
    sql: "select list_order.id, list_order.ordinal - 1 from unnest($1::bigint[]) WITH ORDINALITY AS list_order(id, ordinal)",
    params: ["{3,1,2}"],
  })
  expect(render(listOrder(Array.from({ length: 5000 }, (_, i) => i + 1)).source).params).toHaveLength(1)
})

it("refuses ids that are not safe integers, which the array literal could not carry", () => {
  for (const id of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])
    expect(() => listOrder([1, id])).toThrow(TypeError)
})
