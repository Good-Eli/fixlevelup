import type { P07ChannelForm } from '@fixlevelup/p03-contracts/p07';

export const VERIFY_PHONE_PATH = '/client/verify-phone';
const VERIFY_STORAGE_KEY = 'fixlevelup_preliminary_verify_v1';
const PRELIMINARY_PATH = '/api/v1/public/preliminary-intakes';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VOICE_CODE_RE = /^[A-HJ-NP-Z][0-9]{3}$/;
const E164_PHONE_RE = /^\+[1-9][0-9]{7,14}$/;
let currentSnapshot: VerifySessionSnapshot | null = null;

export type PreliminaryStatusState = 'OPEN' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED';

export interface VerifySessionSnapshot {
  readonly preliminaryId: string;
  readonly code: string;
  readonly expiresAt: string;
  readonly serviceNumber: string;
  readonly formSessionId: string;
}

interface SubmitPreliminaryInput {
  readonly formSessionId: string;
  readonly csrfToken: string;
  readonly idempotencyKey: string;
  readonly draft: Omit<P07ChannelForm, 'consent'> & {
    readonly consent: { readonly documentVersionId: string; readonly evidenceId: string };
  };
  readonly publicationIds?: readonly string[];
}

export class PreliminaryPhoneError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${String(status)}`);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PreliminaryPhoneError(500);
  }
  return value as Record<string, unknown>;
}

function snapshot(value: unknown): VerifySessionSnapshot {
  const { preliminaryId, code, expiresAt, serviceNumber, formSessionId } = record(value);
  if (typeof preliminaryId !== 'string' || !UUID_RE.test(preliminaryId)
    || typeof code !== 'string' || !VOICE_CODE_RE.test(code)
    || typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))
    || typeof serviceNumber !== 'string' || !E164_PHONE_RE.test(serviceNumber)
    || typeof formSessionId !== 'string' || !UUID_RE.test(formSessionId)) {
    throw new PreliminaryPhoneError(500);
  }
  return { preliminaryId, code, expiresAt, serviceNumber, formSessionId };
}

export function readVerifySession(): VerifySessionSnapshot | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(VERIFY_STORAGE_KEY);
    return raw === null ? currentSnapshot : snapshot(JSON.parse(raw));
  } catch {
    return currentSnapshot;
  }
}

async function request(path: string, init: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  });
  if (!response.ok) {
    throw new PreliminaryPhoneError(response.status);
  }
  return record(record(await response.json())['data']);
}

/** Use an existing form session and reuse the operation key when retrying the same draft. */
export async function submitPreliminaryForPhoneVerification(input: SubmitPreliminaryInput, signal?: AbortSignal): Promise<VerifySessionSnapshot | null> {
  const { formSessionId, idempotencyKey, csrfToken, draft, publicationIds } = input;
  const receipt = await request(PRELIMINARY_PATH, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-Form-Session-Id': formSessionId,
      'X-CSRF-Token': csrfToken,
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ draft, publicationIds }),
    ...(signal ? { signal } : {}),
  });
  if (receipt['replayed'] === true && receipt['code'] === '') {
    const previous = readVerifySession();
    return previous && previous.preliminaryId === receipt['preliminaryId'] && previous.formSessionId === formSessionId
      ? previous : null;
  }
  const issued = snapshot({ ...receipt, formSessionId });
  currentSnapshot = issued;
  try {
    window.sessionStorage.setItem(VERIFY_STORAGE_KEY, JSON.stringify(issued));
  } catch {
    // Keep the receipt available for client-side navigation in this tab.
  }
  return issued;
}

export async function readPreliminaryStatus(current: VerifySessionSnapshot, signal?: AbortSignal): Promise<{
  readonly state: PreliminaryStatusState;
  readonly expiresAt: string;
}> {
  const result = await request(`${PRELIMINARY_PATH}/${encodeURIComponent(current.preliminaryId)}/status`, {
    headers: { Accept: 'application/json', 'X-Form-Session-Id': current.formSessionId },
    ...(signal ? { signal } : {}),
  });
  const { state, preliminaryId, expiresAt } = result;
  if (preliminaryId !== current.preliminaryId
    || (state !== 'OPEN' && state !== 'CONSUMED' && state !== 'EXPIRED' && state !== 'CANCELLED')
    || typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
    throw new PreliminaryPhoneError(500);
  }
  return { state, expiresAt };
}
