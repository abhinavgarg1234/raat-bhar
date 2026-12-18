import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import {
  counterField,
  docClient,
  holdsTable,
  logError,
  logEvent,
  queryHoldsByStatus,
  sheltersTable,
  type HoldRecord,
} from "../../shared/core";

/**
 * EventBridge invokes this every minute. DynamoDB TTL never releases beds;
 * this sweeper is the only expiry path. Each release is one transaction:
 * the hold moves ACTIVE -> EXPIRED only if still active and past expiry,
 * and its beds move held -> avail only if held still covers them. That makes
 * the sweep idempotent and race-safe against staff check-in and cancel.
 */

async function releaseExpiredHold(hold: HoldRecord, nowMs: number): Promise<boolean> {
  const heldField = counterField(hold.section, "Held");
  const availField = counterField(hold.section, "Avail");
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: holdsTable(),
              Key: { holdId: hold.holdId },
              UpdateExpression: "SET #status = :expired",
              ConditionExpression: "#status = :active AND expiresAtMs <= :nowMs",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: {
                ":expired": "EXPIRED",
                ":active": "ACTIVE",
                ":nowMs": nowMs,
              },
            },
          },
          {
            Update: {
              TableName: sheltersTable(),
              Key: { shelterId: hold.shelterId },
              UpdateExpression: "ADD #held :negativeBeds, #avail :beds",
              ConditionExpression: "attribute_exists(shelterId) AND #held >= :beds",
              ExpressionAttributeNames: { "#held": heldField, "#avail": availField },
              ExpressionAttributeValues: {
                ":beds": hold.beds,
                ":negativeBeds": -hold.beds,
              },
            },
          },
        ],
      }),
    );
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    if (name === "TransactionCanceledException") {
      // Another actor won the race (check-in, cancel, or a parallel sweep),
      // or the counters no longer cover the hold. Either way this sweep must
      // not release the beds a second time.
      logEvent("HOLD_EXPIRE_SKIPPED", {
        code: `RB-${hold.code}`,
        shelterId: hold.shelterId,
        section: hold.section,
        beds: hold.beds,
      });
      return false;
    }
    throw error;
  }
  logEvent("HOLD_EXPIRED", {
    code: `RB-${hold.code}`,
    shelterId: hold.shelterId,
    section: hold.section,
    beds: hold.beds,
    expiresAtMs: hold.expiresAtMs,
  });
  return true;
}

export async function handler(): Promise<{ checked: number; released: number; failed: number }> {
  const nowMs = Date.now();
  const expired = await queryHoldsByStatus("ACTIVE", nowMs);
  let released = 0;
  let failed = 0;
  for (const hold of expired) {
    try {
      if (await releaseExpiredHold(hold, nowMs)) released += 1;
    } catch (error) {
      failed += 1;
      logError("HOLD_EXPIRE_FAILED", error, {
        code: `RB-${hold.code}`,
        shelterId: hold.shelterId,
        section: hold.section,
        beds: hold.beds,
      });
    }
  }
  logEvent("SWEEP_COMPLETED", { checked: expired.length, released, failed, nowMs });
  return { checked: expired.length, released, failed };
}
