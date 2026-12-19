export const BOOKING_CANCELLED_EVENT_TYPE = 'BOOKING_CANCELLED' as const;

export function buildBookingCancelledIdempotencyKey(
  bookingId: string,
  cancellationVersion = 1,
): string {
  const trimmedId = bookingId.trim();
  if (!trimmedId) {
    throw new Error('bookingId is required to build an idempotency key');
  }
  if (!Number.isInteger(cancellationVersion) || cancellationVersion < 1) {
    throw new Error('cancellationVersion must be a positive integer');
  }
  return `booking-cancelled:${trimmedId}:${cancellationVersion}`;
}
