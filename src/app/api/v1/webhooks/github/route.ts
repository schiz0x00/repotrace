import { AppError, badRequest, unauthorized } from "@/lib/errors";
import {
  githubEventSchema,
  projectsForEvent,
  verifyWebhookSignature,
  webhookSecretFor,
} from "@/lib/github/webhook";
import { json, route } from "@/lib/http";
import { enqueueJob } from "@/lib/jobs/queue";
import { prisma } from "@/lib/prisma";

/**
 * POST /api/v1/webhooks/github — webhook-driven incremental indexing.
 *
 * Nothing is written until a project's secret has verified the signature
 * over the raw body: recording deliveries or resolving projects first would
 * let any unauthenticated caller write rows and poison delivery ids.
 * Deliveries are then claimed with a create (unique provider+deliveryId)
 * before any job is enqueued, so concurrent redeliveries cannot
 * double-enqueue.
 */

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const ZERO_SHA = /^0+$/;

export async function POST(request: Request) {
  return route(async (req) => {
    const declared = Number(req.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw payloadTooLarge();
    const rawBody = await readBodyWithLimit(req);

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
      throw badRequest("invalid_json", "Webhook payload must be valid JSON");
    }
    const event = githubEventSchema.parse(payload);

    const projects = await projectsForEvent(event);
    const signature = req.headers.get("x-hub-signature-256");
    const verified = projects.filter((project) =>
      verifyWebhookSignature(webhookSecretFor(project.id).secret, rawBody, signature),
    );
    // No matching project and a bad signature are indistinguishable: either
    // way nothing is recorded and the caller learns nothing about which.
    if (verified.length === 0) {
      throw unauthorized("invalid_signature", "Invalid webhook signature");
    }

    const deliveryId = req.headers.get("x-github-delivery");
    const eventName = req.headers.get("x-github-event") ?? "push";

    if (eventName === "ping") return json({ status: "pong" });

    if (eventName !== "push") {
      const reason = `event ${eventName} not handled`;
      const claimed = await claimDelivery({
        deliveryId,
        projectId: verified[0].id,
        event: eventName,
        status: "ignored",
        error: reason,
      });
      if (!claimed) return json({ status: "duplicate" });
      return json({ status: "ignored", reason });
    }

    const after = event.after;
    const deleted = !after || ZERO_SHA.test(after);
    const branch = event.ref?.startsWith("refs/heads/")
      ? event.ref.slice("refs/heads/".length)
      : null;
    const matched = !deleted && branch ? verified.filter((p) => p.branch === branch) : [];

    if (matched.length === 0 || !after) {
      const reason = deleted ? "branch deletion" : "branch not tracked";
      const claimed = await claimDelivery({
        deliveryId,
        projectId: verified[0].id,
        event: eventName,
        status: "ignored",
        error: reason,
      });
      if (!claimed) return json({ status: "duplicate" });
      return json({ status: "ignored", reason });
    }

    const claimed = await claimDelivery({
      deliveryId,
      projectId: matched[0].id,
      event: eventName,
      status: "processed",
    });
    if (!claimed) return json({ status: "duplicate" });

    const jobs: Array<{ projectId: string; jobId: string }> = [];
    try {
      for (const project of matched) {
        jobs.push({ projectId: project.id, jobId: await enqueueForProject(project.id, deliveryId, after) });
      }
    } catch (err) {
      // The delivery is already claimed, so a GitHub redelivery would be
      // answered "duplicate" and the projects not yet enqueued would never
      // be indexed. Release the claim (best effort) so the retry re-runs
      // the loop; projects already enqueued dedupe via their queued job.
      if (deliveryId) {
        await prisma().webhookDelivery.deleteMany({
          where: { provider: "github", deliveryId },
        }).catch(() => undefined);
      }
      throw err;
    }
    return json({ status: "processed", jobs });
  })(request);
}

/**
 * Reads the request body enforcing MAX_BODY_BYTES *while streaming*: this
 * endpoint is unauthenticated, so an oversized chunked body must be refused
 * (and its reader cancelled) instead of being buffered whole first and
 * sized afterwards. The declared-length check above is only a fast path —
 * a lying or absent Content-Length is caught here.
 */
async function readBodyWithLimit(request: Request): Promise<Buffer> {
  const body = request.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw payloadTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function payloadTooLarge(): AppError {
  return new AppError(413, "payload_too_large", "Webhook payload exceeds the 5 MiB limit");
}

/**
 * Records a delivery exactly once. Returns false when the delivery id was
 * already recorded (a GitHub redelivery), so the caller can answer
 * "duplicate" without enqueueing anything again.
 */
async function claimDelivery(args: {
  deliveryId: string | null;
  projectId: string;
  event: string;
  status: string;
  error?: string;
}): Promise<boolean> {
  try {
    await prisma().webhookDelivery.create({
      data: {
        provider: "github",
        deliveryId: args.deliveryId,
        projectId: args.projectId,
        event: args.event,
        status: args.status,
        error: args.error,
      },
    });
    return true;
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") return false;
    throw err;
  }
}

/**
 * Enqueues an incremental index for a push, reusing a still-queued job.
 * Reusing a running job (what `enqueueJob` dedupe would do) would silently
 * drop commits pushed while it runs; the worker serializes jobs per
 * project, so queueing a follow-up job is safe and loses nothing.
 */
async function enqueueForProject(projectId: string, deliveryId: string | null, commit: string): Promise<string> {
  const queued = await prisma().job.findFirst({
    where: { projectId, type: "incremental_index", status: "queued" },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (queued) return queued.id;
  return enqueueJob(projectId, "incremental_index", {
    delayMs: 2000,
    metadata: { source: "webhook", deliveryId, commit },
  });
}
