-- Run against PostgreSQL after applying migrations:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/prisma/verify_constraints.sql
-- Everything executes inside a single transaction and is rolled back at the end.

BEGIN;

DO $$
DECLARE
  v_candidate_1 UUID := '11111111-1111-4111-8111-111111111111';
  v_candidate_2 UUID := '22222222-2222-4222-8222-222222222222';
  v_interviewer UUID := '33333333-3333-4333-8333-333333333333';
  v_slot_1      UUID := '44444444-4444-4444-8444-444444444444';
  v_slot_2      UUID := '55555555-5555-4555-8555-555555555555';
  v_booking_1   UUID := '66666666-6666-4666-8666-666666666666';
  v_booking_2   UUID := '66666666-6666-4666-8666-666666666667';
  v_event_1     UUID := '77777777-7777-4777-8777-777777777777';
  v_event_2     UUID := '77777777-7777-4777-8777-777777777778';
BEGIN
  -- Seed minimal isolated test rows
  INSERT INTO "users" ("id", "name", "email", "password_hash", "role", "updated_at")
  VALUES
    (v_candidate_1, 'Test Candidate 1', 'c1.verify@example.test', 'hash-placeholder', 'CANDIDATE', NOW()),
    (v_candidate_2, 'Test Candidate 2', 'c2.verify@example.test', 'hash-placeholder', 'CANDIDATE', NOW());

  INSERT INTO "interviewers" ("id", "name", "email")
  VALUES (v_interviewer, 'Test Interviewer', 'i1.verify@example.test');

  -- Valid non-overlapping back-to-back slots: [10:00, 11:00) and [11:00, 12:00)
  INSERT INTO "interview_slots" ("id", "interviewer_id", "start_time", "end_time", "status", "updated_at")
  VALUES
    (v_slot_1, v_interviewer, '2026-12-20T10:00:00Z', '2026-12-20T11:00:00Z', 'AVAILABLE', NOW()),
    (v_slot_2, v_interviewer, '2026-12-20T11:00:00Z', '2026-12-20T12:00:00Z', 'AVAILABLE', NOW());

  -- [G] Reject invalid time range (end_time <= start_time)
  BEGIN
    INSERT INTO "interview_slots" ("id", "interviewer_id", "start_time", "end_time", "status", "updated_at")
    VALUES ('88888888-8888-4888-8888-888888888881', v_interviewer, '2026-12-20T15:00:00Z', '2026-12-20T14:00:00Z', 'AVAILABLE', NOW());
    RAISE EXCEPTION 'FAIL [G]: invalid time range was allowed';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'PASS [G]: rejected end_time <= start_time';
  END;

  -- [C] Reject overlapping slot for same interviewer
  BEGIN
    INSERT INTO "interview_slots" ("id", "interviewer_id", "start_time", "end_time", "status", "updated_at")
    VALUES ('88888888-8888-4888-8888-888888888882', v_interviewer, '2026-12-20T10:30:00Z', '2026-12-20T11:30:00Z', 'AVAILABLE', NOW());
    RAISE EXCEPTION 'FAIL [C]: overlapping interviewer slot was allowed';
  EXCEPTION WHEN exclusion_violation THEN
    RAISE NOTICE 'PASS [C]: rejected overlapping slot for same interviewer';
  END;

  -- [C] Allow overlapping CANCELLED slot for same interviewer
  INSERT INTO "interview_slots" ("id", "interviewer_id", "start_time", "end_time", "status", "updated_at")
  VALUES ('88888888-8888-4888-8888-888888888883', v_interviewer, '2026-12-20T10:00:00Z', '2026-12-20T11:00:00Z', 'CANCELLED', NOW());
  RAISE NOTICE 'PASS [C]: allowed cancelled slot overlap';

  -- Insert valid active booking for candidate 1 on slot 1
  INSERT INTO "bookings" ("id", "candidate_id", "slot_id", "status", "updated_at")
  VALUES (v_booking_1, v_candidate_1, v_slot_1, 'ACTIVE', NOW());

  -- [A] Reject second ACTIVE booking for same candidate on another slot
  BEGIN
    INSERT INTO "bookings" ("id", "candidate_id", "slot_id", "status", "updated_at")
    VALUES ('88888888-8888-4888-8888-888888888884', v_candidate_1, v_slot_2, 'ACTIVE', NOW());
    RAISE EXCEPTION 'FAIL [A]: candidate allowed multiple ACTIVE bookings';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'PASS [A]: rejected second ACTIVE booking for candidate';
  END;

  -- [B] Reject second ACTIVE booking for same slot by another candidate
  BEGIN
    INSERT INTO "bookings" ("id", "candidate_id", "slot_id", "status", "updated_at")
    VALUES ('88888888-8888-4888-8888-888888888885', v_candidate_2, v_slot_1, 'ACTIVE', NOW());
    RAISE EXCEPTION 'FAIL [B]: slot allowed multiple ACTIVE bookings';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'PASS [B]: rejected second ACTIVE booking for slot';
  END;

  -- Allow re-booking after previous booking is CANCELLED
  UPDATE "bookings" SET "status" = 'CANCELLED', "updated_at" = NOW() WHERE "id" = v_booking_1;
  INSERT INTO "bookings" ("id", "candidate_id", "slot_id", "status", "updated_at")
  VALUES (v_booking_2, v_candidate_2, v_slot_1, 'ACTIVE', NOW());
  RAISE NOTICE 'PASS [A/B]: allowed new ACTIVE booking after cancellation';

  -- [D] Reject duplicate WAITING waitlist entry for same candidate and slot
  INSERT INTO "waitlist_entries" ("id", "candidate_id", "slot_id", "status")
  VALUES ('88888888-8888-4888-8888-888888888887', v_candidate_1, v_slot_1, 'WAITING');
  BEGIN
    INSERT INTO "waitlist_entries" ("id", "candidate_id", "slot_id", "status")
    VALUES ('88888888-8888-4888-8888-888888888888', v_candidate_1, v_slot_1, 'WAITING');
    RAISE EXCEPTION 'FAIL [D]: duplicate WAITING waitlist entry allowed';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'PASS [D]: rejected duplicate WAITING waitlist entry';
  END;

  -- Allow new WAITING entry after previous entry is EXPIRED
  UPDATE "waitlist_entries" SET "status" = 'EXPIRED' WHERE "id" = '88888888-8888-4888-8888-888888888887';
  INSERT INTO "waitlist_entries" ("id", "candidate_id", "slot_id", "status")
  VALUES ('88888888-8888-4888-8888-888888888889', v_candidate_1, v_slot_1, 'WAITING');
  RAISE NOTICE 'PASS [D]: allowed new WAITING entry after previous entry expired';

  -- [Outbox] Allow BOOKING_CANCELLED events for two DIFFERENT bookings
  INSERT INTO "outbox_events" ("id", "event_type", "aggregate_id", "idempotency_key", "payload", "status")
  VALUES (
    v_event_1,
    'BOOKING_CANCELLED',
    v_booking_1,
    'booking-cancelled:' || v_booking_1::text || ':1',
    jsonb_build_object('cancellationEventId', v_event_1, 'releasedSlotId', v_slot_1, 'bookingId', v_booking_1, 'cancellationVersion', 1),
    'PENDING'
  );
  INSERT INTO "outbox_events" ("id", "event_type", "aggregate_id", "idempotency_key", "payload", "status")
  VALUES (
    v_event_2,
    'BOOKING_CANCELLED',
    v_booking_2,
    'booking-cancelled:' || v_booking_2::text || ':1',
    jsonb_build_object('cancellationEventId', v_event_2, 'releasedSlotId', v_slot_1, 'bookingId', v_booking_2, 'cancellationVersion', 1),
    'PENDING'
  );
  RAISE NOTICE 'PASS [Outbox]: allowed separate BOOKING_CANCELLED events for different bookings';

  -- [Outbox] Reject duplicate idempotency_key for same cancellation retry
  BEGIN
    INSERT INTO "outbox_events" ("id", "event_type", "aggregate_id", "idempotency_key", "payload", "status")
    VALUES (
      '88888888-8888-4888-8888-888888888890',
      'BOOKING_CANCELLED',
      v_booking_1,
      'booking-cancelled:' || v_booking_1::text || ':1',
      jsonb_build_object('releasedSlotId', v_slot_1),
      'PENDING'
    );
    RAISE EXCEPTION 'FAIL [Outbox]: duplicate idempotency_key allowed';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'PASS [Outbox]: rejected duplicate idempotency_key for same cancellation';
  END;

  -- [Outbox] Reject negative retry_count
  BEGIN
    INSERT INTO "outbox_events" ("id", "event_type", "aggregate_id", "idempotency_key", "payload", "status", "retry_count")
    VALUES ('88888888-8888-4888-8888-888888888891', 'TEST', v_booking_1, 'test:' || v_booking_1::text || ':1', '{}'::jsonb, 'PENDING', -1);
    RAISE EXCEPTION 'FAIL [Outbox]: negative retry_count allowed';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'PASS [Outbox]: rejected negative retry_count';
  END;
END $$;

ROLLBACK;
