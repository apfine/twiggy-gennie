import { and, eq } from "drizzle-orm";
import { AppError, type ErrorCode } from "@twiggy/contracts";
import type { Database } from "@twiggy/db";
import { mutationReceipts } from "@twiggy/db";

/**
 * Reserves (actor_id, operation, request_id) inside the caller's transaction.
 *
 * - New key: runs `execute`, stores the result JSON, and returns it.
 * - Existing key + same request digest: returns the recorded result.
 * - Existing key + different digest: REQUEST_ID_REUSED.
 * - Existing key with no result yet: REQUEST_IN_PROGRESS (safe to retry).
 */
export async function withIdempotency<T>(
  tx: Database,
  params: {
    actorId: string;
    operation: string;
    requestId: string;
    digest: string;
    execute: () => Promise<T>;
  },
): Promise<{ replayed: boolean; result: T }> {
  const inserted = await tx
    .insert(mutationReceipts)
    .values({
      actorId: params.actorId,
      operation: params.operation,
      requestId: params.requestId,
      requestDigest: params.digest,
    })
    .onConflictDoNothing()
    .returning({ id: mutationReceipts.id });

  if (inserted.length === 0) {
    const [existing] = await tx
      .select()
      .from(mutationReceipts)
      .where(
        and(
          eq(mutationReceipts.actorId, params.actorId),
          eq(mutationReceipts.operation, params.operation),
          eq(mutationReceipts.requestId, params.requestId),
        ),
      )
      .limit(1);
    if (!existing) {
      throw new AppError(
        "REQUEST_IN_PROGRESS" as ErrorCode,
        "A request with this request_id is still being processed; retry shortly",
      );
    }
    if (existing.requestDigest !== params.digest) {
      throw new AppError(
        "REQUEST_ID_REUSED",
        "request_id was already used with a different input",
      );
    }
    if (existing.resultJson === null) {
      throw new AppError(
        "REQUEST_IN_PROGRESS",
        "A request with this request_id is still being processed; retry shortly",
      );
    }
    return { replayed: true, result: existing.resultJson as unknown as T };
  }

  const result = await params.execute();
  await tx
    .update(mutationReceipts)
    .set({ resultJson: result as unknown as Record<string, unknown> })
    .where(eq(mutationReceipts.id, inserted[0].id));
  return { replayed: false, result };
}
