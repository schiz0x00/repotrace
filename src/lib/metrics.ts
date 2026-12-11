import { prisma } from "@/lib/prisma";

export const METRIC_NAMES = [
  "embedding_latency_ms",
  "embedding_failures",
  "qdrant_latency_ms",
  "search_latency_ms",
  "indexing_duration_ms",
  "job_failures",
  "queue_depth",
] as const;

export type MetricName = (typeof METRIC_NAMES)[number];

/** Records a numeric metric event. Cheap fire-and-forget persistence. */
export async function recordMetric(
  name: MetricName,
  value: number,
  projectId?: string,
): Promise<void> {
  try {
    await prisma().metricEvent.create({
      data: { name, value, projectId },
    });
  } catch {
    // Observability must never break the request it observes.
  }
}

export interface MetricSummary {
  count: number;
  sum: number;
  avg: number;
  min: number;
  max: number;
  p95: number;
}

/** Summarizes a list of samples; null when there are none. */
export function summarize(samples: number[]): MetricSummary | null {
  if (samples.length === 0) return null;
  const values = [...samples].sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    count: values.length,
    sum,
    avg: sum / values.length,
    min: values[0],
    max: values[values.length - 1],
    // Nearest-rank percentile.
    p95: values[Math.max(0, Math.ceil(values.length * 0.95) - 1)],
  };
}

/**
 * Aggregates metric events recorded over the last `hours` (default 24h),
 * optionally restricted to one project.
 */
export async function metricSummaries(
  hours = 24,
  projectId?: string,
): Promise<Record<string, MetricSummary>> {
  const since = new Date(Date.now() - hours * 3600_000);
  const events = await prisma().metricEvent.findMany({
    where: {
      name: { in: [...METRIC_NAMES] },
      recordedAt: { gte: since },
      ...(projectId ? { projectId } : {}),
    },
    select: { name: true, value: true },
  });
  const groups = new Map<string, number[]>();
  for (const e of events) {
    const group = groups.get(e.name);
    if (group) group.push(e.value);
    else groups.set(e.name, [e.value]);
  }
  const out: Record<string, MetricSummary> = {};
  for (const [name, values] of groups) {
    const summary = summarize(values);
    if (summary) out[name] = summary;
  }
  return out;
}

/**
 * Deletes metric events and webhook delivery records older than
 * `retentionDays`, so both tables stay bounded. Returns rows removed.
 */
export async function pruneObservabilityData(retentionDays: number): Promise<number> {
  if (retentionDays <= 0) return 0;
  const cutoff = new Date(Date.now() - retentionDays * 24 * 3600_000);
  const db = prisma();
  const [metrics, deliveries] = await Promise.all([
    db.metricEvent.deleteMany({ where: { recordedAt: { lt: cutoff } } }),
    db.webhookDelivery.deleteMany({ where: { createdAt: { lt: cutoff } } }),
  ]);
  return metrics.count + deliveries.count;
}
