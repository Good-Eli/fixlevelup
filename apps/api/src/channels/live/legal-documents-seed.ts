/**
 * P07-MAX-LIVE · Идемпотентный сидинг `REQUEST_PROCESSING` и `CROSS_CHANNEL_IDENTITY`
 * (`kind: 'CONSENT_FORM'`) в `foundation.legal_documents` / `foundation.legal_document_versions`
 * с обязательным `SYSTEM ADMIN` staff UUID в `reviewed_by` и 64-hex SHA-256 `checksum`
 * (docs/P07-MAX-LIVE-CONTRACT.md §1.1, §2.1, LIVE-02, LIVE-P1-2).
 */
import type { Pool, PoolClient } from 'pg';
import type { LegalPurpose } from '../../settings/legal/legal-contract.js';
import {
  createLegalDocument,
  findLegalDocument,
  publishLegalDocumentVersion,
  readCurrentLegalDocument,
} from '../../settings/legal/legal-documents.js';
import { sha256Hex } from '../../settings/legal/legal-hash.js';
import { beginLegalTransaction } from '../../settings/legal/legal-tx.js';

export interface LegalDocumentSeedSpec {
  readonly purpose: Extract<LegalPurpose, 'REQUEST_PROCESSING' | 'CROSS_CHANNEL_IDENTITY'>;
  readonly kind: 'CONSENT_FORM';
  readonly title: string;
  readonly body: string;
  readonly legalBasis: string;
  readonly sourceRef: string;
}

export const DEFAULT_LIVE_LEGAL_DOCUMENTS: readonly LegalDocumentSeedSpec[] = Object.freeze([
  {
    purpose: 'REQUEST_PROCESSING',
    kind: 'CONSENT_FORM',
    title: 'Согласие на обработку персональных данных для оформления и сопровождения заявки',
    body:
      'Я подтверждаю согласие на обработку моих персональных данных (контактный номер телефона, '
      + 'имя профиля и адрес оказания услуги) в соответствии с Федеральным законом от 27.07.2006 № 152-ФЗ '
      + 'исключительно для оформления, согласования времени визита мастера и информирования о статусе заявки.',
    legalBasis: '152-ФЗ ст. 6 ч. 1 п. 1 и п. 5 (исполнение заявки клиента)',
    sourceRef: 'legal/consent-request-processing/v1',
  },
  {
    purpose: 'CROSS_CHANNEL_IDENTITY',
    kind: 'CONSENT_FORM',
    title: 'Согласие на объединение истории заявок между каналами связи',
    body:
      'Я выражаю отдельное информированное согласие на связывание моей подтверждённой учётной записи '
      + 'в мессенджере MAX с ранее оформленными заявками по моему номеру телефона, чтобы просматривать '
      + 'историю обращений и получать уведомления по моим заявкам в одном окне. Я уведомлён(а), что могу '
      + 'отозвать это согласие в любой момент без прекращения работы с новыми заявками.',
    legalBasis: '152-ФЗ ст. 9 (отдельное информированное согласие субъекта ПД, D19/D24)',
    sourceRef: 'legal/consent-cross-channel-identity/v1',
  },
]);

export type LegalSeedErrorCode = 'SYSTEM_ADMIN_NOT_FOUND';

export class LegalSeedError extends Error {
  constructor(readonly code: LegalSeedErrorCode) {
    super(`Legal documents seed failed: ${code}`);
    this.name = 'LegalSeedError';
  }
}

export interface SeededLegalDocumentEntry {
  readonly purpose: LegalDocumentSeedSpec['purpose'];
  readonly kind: 'CONSENT_FORM';
  readonly documentId: string;
  readonly versionId: string;
  readonly sequence: number;
  readonly checksum: string;
  readonly reviewedBy: string;
  readonly action: 'UNCHANGED' | 'PUBLISHED';
}

/**
 * Находит активного сотрудника с системной ролью `SYSTEM ADMIN`.
 */
export async function resolveSystemAdminStaffId(client: Pick<PoolClient, 'query'>): Promise<string> {
  const { rows: [row] } = await client.query<{ id: string }>(
    `SELECT s.id
       FROM foundation.staff s
       JOIN foundation.staff_role_assignments a ON a.staff_id = s.id AND a.revoked_at IS NULL
       JOIN foundation.roles r ON r.id = a.role_id AND r.role_type = 'SYSTEM' AND r.code = 'ADMIN'
      WHERE s.employment_state = 'ACTIVE'
      ORDER BY a.assigned_at ASC, s.id ASC
      LIMIT 1`,
  );
  if (!row) {
    throw new LegalSeedError('SYSTEM_ADMIN_NOT_FOUND');
  }
  return row.id;
}

/**
 * Идемпотентно создаёт/обновляет `REQUEST_PROCESSING` и `CROSS_CHANNEL_IDENTITY` (`CONSENT_FORM`)
 * внутриcaller-owned или отдельной транзакции `READ COMMITTED`.
 */
export async function seedLiveLegalDocuments(
  pool: Pick<Pool, 'connect'>,
  options?: {
    readonly reviewedBy?: string | undefined;
    readonly documents?: readonly LegalDocumentSeedSpec[] | undefined;
  },
): Promise<readonly SeededLegalDocumentEntry[]> {
  const specs = options?.documents ?? DEFAULT_LIVE_LEGAL_DOCUMENTS;
  const client = await pool.connect();
  try {
    await beginLegalTransaction(client);
    const reviewedBy = options?.reviewedBy ?? (await resolveSystemAdminStaffId(client));
    const results: SeededLegalDocumentEntry[] = [];

    for (const spec of specs) {
      let doc = await findLegalDocument(client, spec.purpose, spec.kind);
      if (!doc) {
        await createLegalDocument(client, { purpose: spec.purpose, kind: spec.kind });
        doc = await findLegalDocument(client, spec.purpose, spec.kind);
        if (!doc) {
          throw new Error(`Failed to load created legal document ${spec.purpose}:${spec.kind}`);
        }
      }

      const expectedChecksum = sha256Hex(spec.body);
      const current = await readCurrentLegalDocument(client, spec.purpose, spec.kind);
      if (
        current
        && current.checksum === expectedChecksum
        && current.title === spec.title
        && current.legalBasis === spec.legalBasis
        && current.sourceRef === spec.sourceRef
      ) {
        results.push({
          purpose: spec.purpose,
          kind: spec.kind,
          documentId: doc.id,
          versionId: current.id,
          sequence: current.sequence,
          checksum: current.checksum,
          reviewedBy: current.reviewedBy,
          action: 'UNCHANGED',
        });
        continue;
      }

      const receipt = await publishLegalDocumentVersion(client, {
        documentId: doc.id,
        expectedVersion: doc.version,
        title: spec.title,
        body: spec.body,
        legalBasis: spec.legalBasis,
        sourceRef: spec.sourceRef,
        reviewedBy,
      });

      results.push({
        purpose: spec.purpose,
        kind: spec.kind,
        documentId: receipt.documentId,
        versionId: receipt.versionId,
        sequence: receipt.sequence,
        checksum: receipt.checksum,
        reviewedBy,
        action: 'PUBLISHED',
      });
    }

    await client.query('COMMIT');
    return Object.freeze(results);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Читает активные версии `REQUEST_PROCESSING` и `CROSS_CHANNEL_IDENTITY` (`CONSENT_FORM`)
 * из БД для проверки дайджеста `Q18-2`.
 */
export async function loadLiveLegalDocumentsForDigest(
  client: Pick<PoolClient, 'query'>,
): Promise<readonly { readonly purpose: string; readonly kind: string; readonly checksum: string }[]> {
  const out: { purpose: string; kind: string; checksum: string }[] = [];
  for (const purpose of ['REQUEST_PROCESSING', 'CROSS_CHANNEL_IDENTITY'] as const) {
    const current = await readCurrentLegalDocument(client, purpose, 'CONSENT_FORM');
    if (current) {
      out.push({ purpose: current.purpose, kind: current.kind, checksum: current.checksum });
    }
  }
  return Object.freeze(out);
}
