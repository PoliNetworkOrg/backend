import type { MetricsRegistry } from "./metrics"

/**
 * CPU, memory and event-loop lag, read without perf_hooks' `monitorEventLoopDelay` (not available in every Bun
 * release): a timer that should fire every `intervalMs` records how late it ran. The timer is unref'd.
 */
export function startProcessMetrics(registry: MetricsRegistry, options: { intervalMs?: number } = {}) {
  const intervalMs = options.intervalMs ?? 500
  const startSeconds = Math.floor(Date.now() / 1000 - process.uptime())

  registry.gaugeCallback("process_start_time_seconds", "Start time of the process, Unix seconds.", () => startSeconds)
  registry.gaugeCallback("process_resident_memory_bytes", "Resident memory.", () => process.memoryUsage().rss)
  registry.gaugeCallback("pn_process_heap_used_bytes", "JavaScript heap in use.", () => process.memoryUsage().heapUsed)
  registry.gaugeCallback("process_cpu_user_seconds_total", "User CPU time.", () => process.cpuUsage().user / 1e6)
  registry.gaugeCallback("process_cpu_system_seconds_total", "System CPU time.", () => process.cpuUsage().system / 1e6)

  const lag = registry.histogram(
    "pn_event_loop_lag_seconds",
    `How late a ${intervalMs} ms timer fired: time the event loop was busy.`,
    [],
    [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5]
  )
  let worst = 0
  registry.gaugeCallback("pn_event_loop_lag_recent_max_seconds", "Largest lag since the previous scrape.", () => {
    const value = worst
    worst = 0
    return value
  })

  let expected = performance.now() + intervalMs
  const timer = setInterval(() => {
    const now = performance.now()
    const late = Math.max(0, now - expected) / 1000
    expected = now + intervalMs
    lag.observe(undefined, late)
    if (late > worst) worst = late
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
