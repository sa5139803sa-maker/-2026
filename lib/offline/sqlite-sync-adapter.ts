import type { IncomingSyncEvent, OfflineSyncStorage } from "@/lib/offline/sync-engine";
import {
  claimOfflineOutboxBatch,
  decryptOfflineOutboxPayload,
  getOfflineSyncCursor,
  markOfflineEventConflict,
  markOfflineEventForRetry,
  markOfflineEventSynced,
  markOfflineEventTerminal,
  storeOfflineSyncCursor,
} from "@/lib/offline/sqlite-store";
import { androidOfflinePayloadCipher } from "@/lib/offline/secure-payload-cipher";

type IncomingEventHandler = (event: IncomingSyncEvent) => Promise<void>;

/**
 * Bind the sync engine to the encrypted SQLite Outbox.
 *
 * The incoming handler must apply one event transactionally and idempotently
 * in the domain's local repository. It must not advance the sync cursor itself.
 */
export function createSQLiteOfflineSyncStorage(
  applyIncomingEvent: IncomingEventHandler,
): OfflineSyncStorage {
  if (typeof applyIncomingEvent !== "function") {
    throw new TypeError("An idempotent incoming-event handler is required.");
  }

  return {
    claimOutboxBatch: claimOfflineOutboxBatch,
    decryptPayload: decryptOfflineOutboxPayload,
    markSynced: markOfflineEventSynced,
    markRetry: markOfflineEventForRetry,
    markTerminal: markOfflineEventTerminal,
    async markConflict(event, serverPayload, serverVersion, createdAt) {
      const serialized = JSON.stringify(serverPayload);
      if (serialized === undefined) {
        throw new TypeError("Server conflict payload must be JSON-serializable.");
      }
      const serverPayloadCiphertext = await androidOfflinePayloadCipher.encrypt(serialized);
      const conflictId = [
        "conflict",
        event.eventId,
        serverVersion ?? createdAt,
      ].join(":");
      return markOfflineEventConflict({
        eventId: event.eventId,
        conflictId,
        serverPayloadCiphertext,
        serverVersion,
        createdAt,
      });
    },
    getCursor: getOfflineSyncCursor,
    applyIncomingEvent,
    storeCursor: storeOfflineSyncCursor,
  };
}
