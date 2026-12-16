// A tiny emitted declaration in the shape tsup writes for the client package (see package/dist/index.d.ts).
// biome-ignore-all lint/suspicious/noConfusingVoidType: tRPC declares a procedure without input as `input: void`
import * as _trpc_server from "@trpc/server"

declare const appRouter: _trpc_server.TRPCBuiltRouter<
  {
    ctx: object
    meta: object
    errorShape: _trpc_server.TRPCDefaultErrorShape
    transformer: true
  },
  _trpc_server.TRPCDecorateCreateRouterOptions<{
    tg: _trpc_server.TRPCBuiltRouter<
      {
        ctx: object
        meta: object
        errorShape: _trpc_server.TRPCDefaultErrorShape
        transformer: true
      },
      _trpc_server.TRPCDecorateCreateRouterOptions<{
        groups: {
          count: _trpc_server.TRPCQueryProcedure<{
            input: void
            output: { count: number }
            meta: object
          }>
          getAll: _trpc_server.TRPCQueryProcedure<{
            input: void
            output: { telegramId: number; title: string; link: string | null }[]
            meta: object
          }>
        }
      }>
    >
    web: {
      reports: {
        resolve: _trpc_server.TRPCMutationProcedure<{
          input: { ids: number[] }
          output: { error: string } | { resolved: number; at: Date }
          meta: object
        }>
      }
    }
  }>
>
type AppRouter = typeof appRouter

export type { AppRouter }
