/**
 * The cause of a TRPCError that carries a machine-readable reason. The error formatter surfaces it as
 * `error.data.reason`, so a client maps it to its own copy instead of parsing the message.
 */
export class ReasonError<Reason extends string = string> extends Error {
  constructor(
    readonly reason: Reason,
    message: string
  ) {
    super(message)
    this.name = "ReasonError"
  }
}
