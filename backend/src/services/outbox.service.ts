import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import {
  BOOKING_CANCELLED_EVENT_TYPE,
  buildBookingCancelledIdempotencyKey,
} from '../utils/idempotency.js';

export interface BookingCancelledPayload {
  cancellationEventId: string;
  releasedSlotId: string;
  bookingId: string;
  cancellationVersion: number;
}

export interface OutboxEventRecord {
  id: string;
  eventType: string;
  aggregateId: string;
  idempotencyKey: string;
  payload: Prisma.JsonValue;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  retryCount: number;
  createdAt: Date;
  processedAt: Date | null;
  lockedAt: Date | null;
  lastError: string | null;
}

export interface OutboxTxClient {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  booking: {
    findUnique(args: { where: { id: string } }): Promise<{
      id: string;
      slotId: string;
      status: 'ACTIVE' | 'CANCELLED' | 'COMPLETED';
    } | null>;
    update(args: {
      where: { id: string };
      data: { status: 'CANCELLED' };
    }): Promise<{ id: string; slotId: string; status: 'ACTIVE' | 'CANCELLED' | 'COMPLETED' }>;
  };
  interviewSlot: {
    update(args: {
      where: { id: string };
      data: { status: 'AVAILABLE' };
    }): Promise<{ id: string; status: 'AVAILABLE' | 'CANCELLED' | 'COMPLETED' }>;
  };
  outboxEvent: {
    findUnique(args: { where: { idempotencyKey: string } }): Promise<OutboxEventRecord | null>;
    update(args: {
      where: { id: string };
      data: Partial<
        Pick<OutboxEventRecord, 'status' | 'lockedAt' | 'processedAt' | 'lastError' | 'retryCount'>
      >;
    }): Promise<OutboxEventRecord>;
  };
}

export interface TransactionRunner {
  $transaction<T>(fn: (tx: OutboxTxClient) => Promise<T>): Promise<T>;
}

export type WaitlistAllocationStatus =
  | 'allocated'
  | 'already_processed'
  | 'no_waitlist_candidate';

export interface WaitlistAllocationRequest {
  event_id: string;
  idempotency_key: string;
  released_slot_id: string;
  booking_id: string;
  cancellation_version: number;
}

export interface WaitlistAllocationResponse {
  status: WaitlistAllocationStatus;
  idempotency_key: string;
  slot_id: string;
  booking_id?: string | null;
  waitlist_entry_id?: string | null;
}

export interface WaitlistClient {
  processCancellation(request: WaitlistAllocationRequest): Promise<WaitlistAllocationResponse>;
}

const VALID_WAITLIST_STATUSES = new Set<string>([
  'allocated',
  'already_processed',
  'no_waitlist_candidate',
]);

export function createHttpWaitlistClient(options: {
  baseUrl: string;
  internalApiKey?: string;
  timeoutMs?: number;
}): WaitlistClient {
  const endpoint = `${options.baseUrl.replace(/\/$/, '')}/api/allocations/process-cancellation`;
  const timeoutMs = options.timeoutMs ?? 5000;

  return {
    async processCancellation(
      request: WaitlistAllocationRequest,
    ): Promise<WaitlistAllocationResponse> {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (options.internalApiKey) {
        headers['X-Internal-API-Key'] = options.internalApiKey;
      }

      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Waitlist service returned HTTP ${response.status}`);
      }

      const body = (await response.json()) as Partial<WaitlistAllocationResponse>;
      if (!body || typeof body.status !== 'string' || !VALID_WAITLIST_STATUSES.has(body.status)) {
        throw new Error('Waitlist service returned an invalid confirmation payload');
      }

      return {
        status: body.status as WaitlistAllocationStatus,
        idempotency_key: body.idempotency_key ?? request.idempotency_key,
        slot_id: body.slot_id ?? request.released_slot_id,
        booking_id: body.booking_id ?? null,
        waitlist_entry_id: body.waitlist_entry_id ?? null,
      };
    },
  };
}

/**
 * Inserts a BOOKING_CANCELLED outbox event inside the caller's PostgreSQL transaction
 * using INSERT ... ON CONFLICT DO NOTHING so duplicate keys never abort the transaction
 * (unlike catching Prisma P2002, which puts PostgreSQL into 25P02 aborted state).
 */
export async function createBookingCancelledOutboxEvent(
  tx: OutboxTxClient,
  params: {
    bookingId: string;
    releasedSlotId: string;
    cancellationVersion?: number;
  },
): Promise<{ event: OutboxEventRecord; created: boolean }> {
  const cancellationVersion = params.cancellationVersion ?? 1;
  const idempotencyKey = buildBookingCancelledIdempotencyKey(
    params.bookingId,
    cancellationVersion,
  );
  const eventId = randomUUID();
  const payload: BookingCancelledPayload = {
    cancellationEventId: eventId,
    releasedSlotId: params.releasedSlotId,
    bookingId: params.bookingId,
    cancellationVersion,
  };

  const insertedRows = await tx.$executeRaw`
    INSERT INTO "outbox_events" (
      "id",
      "event_type",
      "aggregate_id",
      "idempotency_key",
      "payload",
      "status"
    )
    VALUES (
      ${eventId}::uuid,
      ${BOOKING_CANCELLED_EVENT_TYPE},
      ${params.bookingId}::uuid,
      ${idempotencyKey},
      ${JSON.stringify(payload)}::jsonb,
      'PENDING'::"OutboxEventStatus"
    )
    ON CONFLICT ("idempotency_key") DO NOTHING
  `;

  const event = await tx.outboxEvent.findUnique({ where: { idempotencyKey } });
  if (!event) {
    throw new Error(`Failed to persist or retrieve outbox event for key: ${idempotencyKey}`);
  }

  return { event, created: insertedRows === 1 };
}

/**
 * Cancels a booking, marks its slot AVAILABLE, and persists the outbox event atomically
 * within a single PostgreSQL transaction.
 */
export async function cancelBookingWithOutboxEvent(
  db: TransactionRunner,
  params: {
    bookingId: string;
    cancellationVersion?: number;
  },
): Promise<{ bookingId: string; event: OutboxEventRecord; eventCreated: boolean }> {
  return db.$transaction(async (tx) => {
    const booking = await tx.booking.findUnique({ where: { id: params.bookingId } });
    if (!booking) {
      throw new Error(`Booking not found: ${params.bookingId}`);
    }

    if (booking.status === 'ACTIVE') {
      await tx.booking.update({
        where: { id: booking.id },
        data: { status: 'CANCELLED' },
      });
      await tx.interviewSlot.update({
        where: { id: booking.slotId },
        data: { status: 'AVAILABLE' },
      });
    }

    const { event, created } = await createBookingCancelledOutboxEvent(tx, {
      bookingId: booking.id,
      releasedSlotId: booking.slotId,
      cancellationVersion: params.cancellationVersion ?? 1,
    });

    return { bookingId: booking.id, event, eventCreated: created };
  });
}

export type DispatchResult =
  | { outcome: 'not_found' }
  | { outcome: 'already_completed'; eventId: string }
  | { outcome: 'completed'; eventId: string; waitlistResponse: WaitlistAllocationResponse }
  | { outcome: 'failed_retryable'; eventId: string; retryCount: number; error: string };

/**
 * Dispatches a BOOKING_CANCELLED outbox event to the Python waitlist service using
 * at-least-once delivery semantics:
 *  1. Marks the event PROCESSING in DB transaction 1 (releases DB lock before HTTP call).
 *  2. Calls the Python waitlist service over HTTP.
 *  3. Marks COMPLETED in DB transaction 2 ONLY after Python confirms 2xx success.
 *  4. On any error/timeout/invalid response, marks FAILED with incremented retryCount
 *     so the event remains durably retryable.
 */
export async function dispatchBookingCancelledOutboxEvent(
  db: TransactionRunner,
  idempotencyKey: string,
  waitlistClient: WaitlistClient,
): Promise<DispatchResult> {
  const claimed = await db.$transaction(async (tx) => {
    const event = await tx.outboxEvent.findUnique({ where: { idempotencyKey } });
    if (!event) {
      return { kind: 'not_found' as const };
    }
    if (event.status === 'COMPLETED') {
      return { kind: 'already_completed' as const, event };
    }

    const processing = await tx.outboxEvent.update({
      where: { id: event.id },
      data: {
        status: 'PROCESSING',
        lockedAt: new Date(),
        lastError: null,
      },
    });
    return { kind: 'claimed' as const, event: processing };
  });

  if (claimed.kind === 'not_found') {
    return { outcome: 'not_found' };
  }
  if (claimed.kind === 'already_completed') {
    return { outcome: 'already_completed', eventId: claimed.event.id };
  }

  const payload = claimed.event.payload as unknown as BookingCancelledPayload;
  const request: WaitlistAllocationRequest = {
    event_id: payload.cancellationEventId,
    idempotency_key: claimed.event.idempotencyKey,
    released_slot_id: payload.releasedSlotId,
    booking_id: payload.bookingId,
    cancellation_version: payload.cancellationVersion,
  };

  try {
    const waitlistResponse = await waitlistClient.processCancellation(request);

    await db.$transaction(async (tx) => {
      await tx.outboxEvent.update({
        where: { id: claimed.event.id },
        data: {
          status: 'COMPLETED',
          processedAt: new Date(),
          lockedAt: null,
          lastError: null,
        },
      });
    });

    return {
      outcome: 'completed',
      eventId: claimed.event.id,
      waitlistResponse,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const updated = await db.$transaction(async (tx) => {
      return tx.outboxEvent.update({
        where: { id: claimed.event.id },
        data: {
          status: 'FAILED',
          retryCount: claimed.event.retryCount + 1,
          lockedAt: null,
          lastError: errorMessage,
        },
      });
    });

    return {
      outcome: 'failed_retryable',
      eventId: updated.id,
      retryCount: updated.retryCount,
      error: errorMessage,
    };
  }
}
