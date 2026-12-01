/**
 * P07-01a · client status vocabulary (D6).
 *
 * The client sees six coarse values and never an internal status name. Two
 * properties are proved here: the map is COMPLETE against the workflow's own
 * status list (so a new status cannot silently become `UNKNOWN` in production),
 * and an unknown value is projected to `UNKNOWN` instead of being echoed.
 */
import { describe, expect, it } from 'vitest';
import { ALL_STATUSES } from '../src/requests/workflow/registry.js';
import { CLIENT_STATUS_MAP, CLIENT_STATUS_SOURCES, clientStatusOf } from '../src/requests/history/status.js';

describe('P07 client status map', () => {
  it('maps every workflow status exactly once', () => {
    expect(Object.keys(CLIENT_STATUS_MAP).sort()).toEqual([...ALL_STATUSES].sort());
    expect([...CLIENT_STATUS_SOURCES].sort()).toEqual([...ALL_STATUSES].sort());
  });

  it('projects the statuses the first slice can show', () => {
    expect(clientStatusOf('NEW')).toBe('ACCEPTED');
    expect(clientStatusOf('MANAGER_REVIEW')).toBe('UNDER_REVIEW');
    expect(clientStatusOf('CLOSED')).toBe('CLOSED');
    expect(clientStatusOf('CANCELLED')).toBe('CANCELLED');
    for (const status of ['ASSIGNED', 'ON_THE_WAY', 'DIAGNOSTICS', 'WAITING_PARTS', 'PAUSED'] as const) {
      expect(clientStatusOf(status), status).toBe('IN_PROGRESS');
    }
    for (const status of ['CALLBACK_REQUIRED', 'WAITING_TELEGRAM_LINK', 'WAITING_CHANNEL_LINK'] as const) {
      expect(clientStatusOf(status), status).toBe('ACCEPTED');
    }
  });

  it('never echoes an internal or unknown status', () => {
    for (const value of ['SOMETHING_NEW', '', 'new', 'NEW ', '__proto__', 'constructor', 'toString']) {
      expect(clientStatusOf(value), value).toBe('UNKNOWN');
    }
  });

  it('projects only the six closed client values', () => {
    // `IN_PROGRESS` is both an internal status and a client value (D6): the client
    // vocabulary is a closed set, not "anything that is not internal".
    const allowed = new Set(['ACCEPTED', 'UNDER_REVIEW', 'IN_PROGRESS', 'CLOSED', 'CANCELLED']);
    for (const projected of Object.values(CLIENT_STATUS_MAP)) {
      expect(allowed.has(projected), projected).toBe(true);
    }
  });
});
