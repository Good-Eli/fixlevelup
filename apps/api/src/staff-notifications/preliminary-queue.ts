import type { PoolClient } from 'pg';

// Match the derived `requests.preliminary.read` grant and its administrative city scope.
const CITY_QUEUE_MANAGERS = `
  SELECT s.id
    FROM foundation.staff_admin_city_assignments ca
    JOIN foundation.staff s ON s.id = ca.staff_id
    JOIN foundation.staff_role_assignments sa ON sa.staff_id = s.id AND sa.revoked_at IS NULL
    JOIN foundation.roles r ON r.id = sa.role_id AND r.status = 'ACTIVE'
   WHERE ca.city_id = $1 AND ca.revoked_at IS NULL
     AND s.employment_state = 'ACTIVE' AND s.role = 'MANAGER'
     AND (r.role_type = 'CUSTOM' OR (r.role_type = 'SYSTEM' AND r.code = 'MANAGER'))
     AND EXISTS (SELECT 1 FROM foundation.permissions p
                  WHERE p.code = 'requests.preliminary.read' AND p.active
                    AND NOT p.protected AND p.module = 'requests')`;

/** Enqueue on the draft-creation transaction only when STAFF-PWA-CORE is installed. */
export async function enqueuePreliminaryQueueNotification(
  client: PoolClient, cityId: string, preliminaryId: string,
): Promise<void> {
  const { rows: [schema] } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('foundation.staff_push_subscriptions') IS NOT NULL AS present",
  );
  if (schema?.present !== true) { return; }
  await client.query(
    `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
     SELECT gen_random_uuid(), gen_random_uuid(), 'STAFF_NOTIFICATION_DISPATCH',
            jsonb_build_object('recipientStaffId', managers.id,
                               'eventType', 'PRELIMINARY_CALL_QUEUE',
                               'entityRef', $2::uuid,
                               'targetPath', '/staff/manager/preliminary',
                               'mirrorToMessenger', true)
       FROM (${CITY_QUEUE_MANAGERS}) managers`,
    [cityId, preliminaryId],
  );
}

/** No notification is sent for a closed draft or after a recipient loses queue access. */
export async function canReceivePreliminaryQueueNotification(
  client: PoolClient, preliminaryId: string, staffId: string,
): Promise<boolean> {
  const { rows: [draft] } = await client.query<{ city_id: string }>(
    `SELECT p.city_id FROM foundation.intake_preliminary_requests p
      WHERE p.id = $1::uuid AND p.state = 'OPEN' AND p.purge_after > clock_timestamp()
        AND EXISTS (SELECT 1 FROM foundation.intake_call_codes c
                     WHERE c.preliminary_id = p.id AND c.state = 'ISSUED'
                       AND c.expires_at > clock_timestamp())`,
    [preliminaryId],
  );
  if (!draft) { return false; }
  const recipient = await client.query(`SELECT 1 FROM (${CITY_QUEUE_MANAGERS}) managers WHERE id = $2::uuid`,
    [draft.city_id, staffId]);
  return recipient.rowCount === 1;
}
