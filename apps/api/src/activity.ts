import { activityEvents, type Db } from "@instatickit/db";

export type ActivityInput = {
  workspaceId: string;
  actorUserId: string | null;
  eventType: string;
  summary: string;
  metadata?: Record<string, unknown>;
};

/** Accepts a transaction too, so an event commits atomically with its change. */
export async function recordActivity(db: Pick<Db, "insert">, input: ActivityInput): Promise<void> {
  await db.insert(activityEvents).values({
    workspaceId: input.workspaceId,
    actorUserId: input.actorUserId,
    eventType: input.eventType,
    summary: input.summary,
    metadataJson: input.metadata ?? {},
  });
}
