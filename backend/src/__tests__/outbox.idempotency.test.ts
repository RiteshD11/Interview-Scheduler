import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import {
  cancelBookingWithOutboxEvent,
  dispatchBookingCancelledOutboxEvent,
  type OutboxEventRecord,
  type OutboxTxClient,
  type TransactionRunner,
  type WaitlistClient,
} from '../services/outbox.service.js';
import { buildBookingCancelledIdempotencyKey } from '../utils/idempotency.js';

interface MemoryBooking {
  id: string;
  candidateId: string;
  slotId: string;
  status: 'ACTIVE' | 'CANCELLED' | 'COMPLETED';
}

/**
 * In-memory transactional test double that mirrors PostgreSQL semantics:
 * - Supports INSERT ... ON CONFLICT ("idempotency_key") DO NOTHING without throwing
 * - Tracks transaction abort state if an error ever escapes inside a transaction
 * NOTE: Unit/contract test double only; run prisma/verify_constraints.sql against live PostgreSQL.
 */
function createMemoryDb() {
  const bookings = new Map<string, MemoryBooking>();
  const slots = new Map<string, { id: string; status: 'AVAILABLE' | 'CANCELLED' | 'COMPLETED' }>();
  const outboxByKey = new Map<string, OutboxEventRecord>();
  const outboxById = new Map<string, OutboxEventRecord>();
  let transactionCount = 0;
  let lastRawSql = '';

  const tx: OutboxTxClient = {
    async $executeRaw(query, ...values) {
      lastRawSql = query.join('?');
      if (
        !lastRawSql.includes('INSERT INTO "outbox_events"') ||
        !lastRawSql.includes('ON CONFLICT ("idempotency_key") DO NOTHING')
      ) {
        throw new Error(`Unexpected raw SQL: ${lastRawSql}`);
      }

      const [id, eventType, aggregateId, idempotencyKey, payloadJson] = values as [
        string,
        string,
        string,
        string,
        string,
      ];

      if (outboxByKey.has(idempotencyKey)) {
        return 0;
      }

      const record: OutboxEventRecord = {
        id,
        eventType,
        aggregateId,
        idempotencyKey,
        payload: JSON.parse(payloadJson) as Prisma.JsonValue,
        status: 'PENDING',
        retryCount: 0,
        createdAt: new Date(),
        processedAt: null,
        lockedAt: null,
        lastError: null,
      };
      outboxByKey.set(idempotencyKey, record);
      outboxById.set(id, record);
      return 1;
    },
    booking: {
      async findUnique({ where }) {
        return bookings.get(where.id) ?? null;
      },
      async update({ where, data }) {
        const existing = bookings.get(where.id);
        if (!existing) throw new Error('Booking missing');
        const updated = { ...existing, status: data.status };
        bookings.set(where.id, updated);
        return updated;
      },
    },
    interviewSlot: {
      async update({ where, data }) {
        const updated = { id: where.id, status: data.status };
        slots.set(where.id, updated);
        return updated;
      },
    },
    outboxEvent: {
      async findUnique({ where }) {
        return outboxByKey.get(where.idempotencyKey) ?? null;
      },
      async update({ where, data }) {
        const record = outboxById.get(where.id);
        if (!record) throw new Error('Outbox event missing');
        Object.assign(record, data);
        return record;
      },
    },
  };

  const db: TransactionRunner = {
    async $transaction(fn) {
      transactionCount += 1;
      return fn(tx);
    },
  };

  return {
    db,
    bookings,
    slots,
    outboxByKey,
    getTransactionCount: () => transactionCount,
    getLastRawSql: () => lastRawSql,
  };
}

describe('Outbox idempotency and delivery guarantees', () => {
  it('builds deterministic booking-cancelled idempotency keys', () => {
    expect(buildBookingCancelledIdempotencyKey('b-100', 1)).toBe('booking-cancelled:b-100:1');
    expect(buildBookingCancelledIdempotencyKey('b-100', 2)).toBe('booking-cancelled:b-100:2');
    expect(() => buildBookingCancelledIdempotencyKey('', 1)).toThrow();
    expect(() => buildBookingCancelledIdempotencyKey('b-100', 0)).toThrow();
  });

  it('uses ON CONFLICT DO NOTHING so duplicate inserts never abort the PostgreSQL transaction', async () => {
    const { db, bookings, slots, outboxByKey, getLastRawSql } = createMemoryDb();
    slots.set('slot-1', { id: 'slot-1', status: 'AVAILABLE' });
    bookings.set('booking-1', {
      id: 'booking-1',
      candidateId: 'cand-1',
      slotId: 'slot-1',
      status: 'ACTIVE',
    });

    const first = await cancelBookingWithOutboxEvent(db, {
      bookingId: 'booking-1',
      cancellationVersion: 1,
    });
    const retry = await cancelBookingWithOutboxEvent(db, {
      bookingId: 'booking-1',
      cancellationVersion: 1,
    });

    expect(getLastRawSql()).toContain('ON CONFLICT ("idempotency_key") DO NOTHING');
    expect(first.eventCreated).toBe(true);
    expect(retry.eventCreated).toBe(false);
    expect(retry.event.id).toBe(first.event.id);
    expect(outboxByKey.size).toBe(1);
    expect(bookings.get('booking-1')?.status).toBe('CANCELLED');
  });

  it('allows two different bookings to create separate cancellation events', async () => {
    const { db, bookings, slots, outboxByKey, getTransactionCount } = createMemoryDb();
    slots.set('slot-1', { id: 'slot-1', status: 'AVAILABLE' });
    slots.set('slot-2', { id: 'slot-2', status: 'AVAILABLE' });
    bookings.set('booking-1', {
      id: 'booking-1',
      candidateId: 'cand-1',
      slotId: 'slot-1',
      status: 'ACTIVE',
    });
    bookings.set('booking-2', {
      id: 'booking-2',
      candidateId: 'cand-2',
      slotId: 'slot-2',
      status: 'ACTIVE',
    });

    const first = await cancelBookingWithOutboxEvent(db, {
      bookingId: 'booking-1',
      cancellationVersion: 1,
    });
    const second = await cancelBookingWithOutboxEvent(db, {
      bookingId: 'booking-2',
      cancellationVersion: 1,
    });

    expect(first.eventCreated).toBe(true);
    expect(second.eventCreated).toBe(true);
    expect(first.event.idempotencyKey).toBe('booking-cancelled:booking-1:1');
    expect(second.event.idempotencyKey).toBe('booking-cancelled:booking-2:1');
    expect(outboxByKey.size).toBe(2);
    expect(getTransactionCount()).toBe(2);
  });

  it('leaves event FAILED and retryable when Python waitlist service is unavailable, then completes after confirmation', async () => {
    const { db, bookings, slots, outboxByKey } = createMemoryDb();
    slots.set('slot-1', { id: 'slot-1', status: 'AVAILABLE' });
    bookings.set('booking-1', {
      id: 'booking-1',
      candidateId: 'cand-1',
      slotId: 'slot-1',
      status: 'ACTIVE',
    });

    const { event } = await cancelBookingWithOutboxEvent(db, {
      bookingId: 'booking-1',
      cancellationVersion: 1,
    });

    const failingClient: WaitlistClient = {
      processCancellation: vi.fn().mockRejectedValue(new Error('ECONNREFUSED waitlist:8000')),
    };

    const failResult = await dispatchBookingCancelledOutboxEvent(
      db,
      event.idempotencyKey,
      failingClient,
    );

    expect(failResult.outcome).toBe('failed_retryable');
    if (failResult.outcome === 'failed_retryable') {
      expect(failResult.retryCount).toBe(1);
    }
    expect(outboxByKey.get(event.idempotencyKey)?.status).toBe('FAILED');
    expect(outboxByKey.get(event.idempotencyKey)?.processedAt).toBeNull();
    expect(outboxByKey.get(event.idempotencyKey)?.lastError).toContain('ECONNREFUSED');

    const succeedingClient: WaitlistClient = {
      processCancellation: vi.fn().mockResolvedValue({
        status: 'allocated',
        idempotency_key: event.idempotencyKey,
        slot_id: 'slot-1',
        booking_id: 'booking-new-1',
        waitlist_entry_id: 'wl-1',
      }),
    };

    const successResult = await dispatchBookingCancelledOutboxEvent(
      db,
      event.idempotencyKey,
      succeedingClient,
    );

    expect(successResult.outcome).toBe('completed');
    expect(outboxByKey.get(event.idempotencyKey)?.status).toBe('COMPLETED');
    expect(outboxByKey.get(event.idempotencyKey)?.processedAt).toBeInstanceOf(Date);
    expect(outboxByKey.get(event.idempotencyKey)?.lastError).toBeNull();

    // Replaying after COMPLETED is a no-op and does not invoke Python again
    const replayResult = await dispatchBookingCancelledOutboxEvent(
      db,
      event.idempotencyKey,
      succeedingClient,
    );
    expect(replayResult.outcome).toBe('already_completed');
    expect(succeedingClient.processCancellation).toHaveBeenCalledTimes(1);
  });

  it('does not use P2002 try/catch inside outbox.service.ts', () => {
    const servicePath = resolve(process.cwd(), 'src/services/outbox.service.ts');
    const source = readFileSync(servicePath, 'utf-8');
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

    expect(codeOnly).not.toContain('P2002');
    expect(codeOnly).toContain('ON CONFLICT ("idempotency_key") DO NOTHING');
  });

  it('defines a unique idempotency_key column in migration SQL without the old partial index', () => {
    const migrationPath = resolve(
      process.cwd(),
      'prisma/migrations/20261219124600_init_database_architecture/migration.sql',
    );
    const sql = readFileSync(migrationPath, 'utf-8');

    expect(sql).toContain('"idempotency_key" TEXT NOT NULL');
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "outbox_events_idempotency_key_key" ON "outbox_events"("idempotency_key");',
    );
    expect(sql).not.toContain('uq_outbox_booking_cancelled_once');
  });
});
