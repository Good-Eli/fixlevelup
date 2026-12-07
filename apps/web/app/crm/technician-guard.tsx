'use client';

import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';

/**
 * Auxiliary UI guard redirecting TECHNICIAN sessions from `/crm/*` to `/staff/master`.
 * Server RBAC remains the authoritative security boundary (D119).
 */
export default function CrmTechnicianGuard({ children }: { readonly children: ReactNode }) {
  const isAccessDesk = usePathname().replace(/\/$/, '') === '/crm/access';
  useEffect(() => {
    // AccessDesk already reads access after proving its session.
    if (isAccessDesk) {
      return;
    }
    const controller = new AbortController();
    void fetch('/api/v1/access', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-Auth-Request': '1' },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) { return; }
        const body = (await res.json()) as { data?: { surface?: unknown; role?: { code?: unknown } } };
        if (body.data?.surface === 'STAFF_MASTER' || body.data?.role?.code === 'TECHNICIAN') {
          window.location.replace('/staff/master');
        }
      })
      .catch(() => undefined);
    return () => { controller.abort(); };
  }, [isAccessDesk]);

  return children;
}
