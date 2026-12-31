/**
 * @param time_ms The time to be awaited in milliseconds
 * @returns A promise that resolves when the time is up
 */
export function wait(time_ms: number): Promise<void> {
  return new Promise((res) => {
    setTimeout(() => {
      res()
    }, time_ms)
  })
}
export async function withRetry<T>(fn: () => Promise<T>, maxRetries = 5): Promise<T> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fn()
      return res
    } catch (error) {
      if (attempt === maxRetries) throw error
      await wait(2 ** attempt * 1000)
    }
  }
  throw new Error("unreachable")
}

/** `work`'s answer, or an error after `ms`, also when it ignores the abort (e.g. while it waits for a connection). */
export async function withinLimit<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const limit = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`no answer in ${ms} ms`)
      reject(error)
      limit.abort(error)
    }, ms)
  })
  try {
    return await Promise.race([work(limit.signal), late])
  } finally {
    clearTimeout(timer)
  }
}
