export type ReasonIssue = { field: string; problem: string; line?: number }

/**
 * The cause of a TRPCError that carries a machine-readable reason. The error formatter surfaces it as
 * `error.data.reason`, so a client maps it to its own copy instead of parsing the message, and `issues`, one for each
 * field the call was refused for, as `error.data.issues`.
 */
export class ReasonError<Reason extends string = string> extends Error {
  constructor(
    readonly reason: Reason,
    message: string,
    readonly issues: readonly ReasonIssue[] | null = null
  ) {
    super(message)
    this.name = "ReasonError"
  }
}
