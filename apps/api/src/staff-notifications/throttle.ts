import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { problemHttpException } from '../runtime/problem.filter.js';

export type StaffNotificationThrottleBucketType = 'PUSH_TEST' | 'ALERT_LINK_TOKEN';

/**
 * Atomically increments a monotonic throttle bucket in `foundation.staff_notification_throttle_buckets`
 * and rejects with `429 RATE_LIMITED` once `limit` is exceeded within the current window.
 */
export async function consumeStaffNotificationThrottle(
  client: PoolClient,
  params: {
    readonly bucketType: StaffNotificationThrottleBucketType;
    readonly staffId: string;
    readonly scopeKey: string;
    readonly windowSeconds: 300 | 900;
    readonly limit: number;
  },
): Promise<void> {
  const bucketKey = createHash('sha256')
    .update(`${params.bucketType}:${params.staffId}:${params.scopeKey}`, 'utf8')
    .digest('hex');
  const { rows: [row] } = await client.query<{ counter: number }>(
    `INSERT INTO foundation.staff_notification_throttle_buckets
       (bucket_type, bucket_key, window_start, window_seconds, counter)
     VALUES (
       $1::varchar,
       $2::char(64),
       to_timestamp(floor(extract(epoch FROM clock_timestamp()) / $3::integer) * $3::integer),
       $3::integer,
       1
     )
     ON CONFLICT (bucket_type, bucket_key, window_start)
     DO UPDATE SET counter = foundation.staff_notification_throttle_buckets.counter + 1
     RETURNING counter`,
    [params.bucketType, bucketKey, params.windowSeconds],
  );
  if ((row?.counter ?? 0) > params.limit) {
    throw problemHttpException(429, 'RATE_LIMITED');
  }
}
