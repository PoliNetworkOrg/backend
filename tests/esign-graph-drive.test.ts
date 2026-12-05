import type { Client } from "@microsoft/microsoft-graph-client"
import type { DriveItem as GraphDriveItem } from "@microsoft/microsoft-graph-types"
import { describe, expect, it } from "vitest"
import { createGraphDrive } from "@/esign/drive/graph"

const folder = (id: string, name: string, parentPath: string | null, parentId: string | null): GraphDriveItem => ({
  id,
  name,
  folder: { childCount: 0 },
  parentReference: parentPath === null ? {} : { path: `/drives/d/root:${parentPath}`, id: parentId ?? undefined },
})

/** A drive whose shared root is /Docs: Docs/Verbali/2026, and Other beside Docs. */
const items = new Map<string, GraphDriveItem>([
  ["drive-root", { id: "drive-root", name: "root", folder: { childCount: 2 }, parentReference: {} }],
  ["docs", folder("docs", "Docs", "", "drive-root")],
  ["verbali", folder("verbali", "Verbali", "/Docs", "docs")],
  ["2026", folder("2026", "2026", "/Docs/Verbali", "verbali")],
  ["other", folder("other", "Other", "", "drive-root")],
  // Its path still reads Docs/Verbali, but its parent was moved out of the root while it was being listed.
  ["stale", folder("stale", "Stale", "/Docs/Verbali", "other")],
])

/** Answers the few Graph calls the drive makes, recording the requests it reads and the folders it creates. */
function fakeClient(onPost: (url: string, body: Record<string, unknown>) => GraphDriveItem) {
  const reads: string[] = []
  const client = {
    api(url: string) {
      const request = {
        select: () => request,
        async get() {
          reads.push(url)
          const children = url.match(/\/items\/([^/]+)\/children/)
          if (children) return { value: [...items.values()].filter((i) => i.parentReference?.id === children[1]) }
          const id = decodeURIComponent(url.split("/items/")[1] ?? "")
          const item = items.get(id)
          if (!item) throw Object.assign(new Error("Not found"), { statusCode: 404 })
          return item
        },
        async post(body: Record<string, unknown>) {
          return onPost(url, body)
        },
      }
      return request
    },
  }
  return { client: client as unknown as Client, reads }
}

function drive(onPost: (url: string, body: Record<string, unknown>) => GraphDriveItem = () => ({})) {
  const fake = fakeClient(onPost)
  return {
    ...fake,
    drive: createGraphDrive({ client: () => fake.client, id: "docs", driveId: "d", rootId: "docs", label: "Docs" }),
  }
}

describe("Graph drive", () => {
  it("lists the folders above the open one, up to the shared root and no further", async () => {
    const { drive: d } = drive()
    expect(await d.list()).toMatchObject({ path: "", ancestors: [], folder: { id: "docs", isRoot: true } })
    expect(await d.list("2026")).toMatchObject({
      path: "Verbali/2026",
      ancestors: [
        { id: "docs", name: "Docs" },
        { id: "verbali", name: "Verbali" },
      ],
      folder: { id: "2026", parentId: "verbali", isRoot: false },
    })
    await expect(d.list("other")).rejects.toMatchObject({ code: "outside_root" })
    await expect(d.list("stale")).rejects.toMatchObject({ code: "unavailable" })
  })

  it("creates a folder that fails on a taken name, only inside the root", async () => {
    const posts: { url: string; body: Record<string, unknown> }[] = []
    const { drive: d } = drive((url, body) => {
      posts.push({ url, body })
      if (body.name === "Taken") throw Object.assign(new Error("Name already exists"), { statusCode: 409 })
      return { id: "new", name: String(body.name), folder: { childCount: 0 } }
    })
    expect(await d.createFolder("verbali", "2027")).toMatchObject({ id: "new", name: "2027", kind: "folder" })
    expect(posts[0]).toEqual({
      url: "/drives/d/items/verbali/children",
      body: { name: "2027", folder: {}, "@microsoft.graph.conflictBehavior": "fail" },
    })
    await expect(d.createFolder("verbali", "Taken")).rejects.toMatchObject({ code: "conflict" })
    await expect(d.createFolder("other", "New")).rejects.toMatchObject({ code: "outside_root" })
    await expect(d.createFolder("verbali", "a:b")).rejects.toMatchObject({ code: "invalid_name" })
    await expect(d.createFolder("verbali", "~$Budget")).rejects.toMatchObject({ code: "invalid_name" })
    expect(posts).toHaveLength(2)
  })
})
