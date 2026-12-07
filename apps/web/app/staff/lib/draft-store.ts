export const STAFF_DRAFTS_DB_NAME = 'fixlevelup_staff_drafts_v1';
export const STAFF_DRAFTS_STORE_NAME = 'drafts';
export const STAFF_DRAFTS_DB_VERSION = 1;
const ACTIVE_STAFF_STORAGE_KEY = 'fixlevelup_active_staff_id';

export interface StaffDraftKey {
  readonly staffId: string;
  readonly kind: string;
  readonly entityId: string;
}

export interface StaffDraftRecord<T = unknown> extends StaffDraftKey {
  readonly payload: T;
  readonly updatedAt: string;
}

export interface DraftStore {
  saveDraft<T>(input: StaffDraftKey & { readonly payload: T }): Promise<StaffDraftRecord<T>>;
  loadDraft<T = unknown>(staffId: string, kind: string, entityId: string): Promise<StaffDraftRecord<T> | null>;
  deleteDraft(staffId: string, kind: string, entityId: string): Promise<void>;
  listDrafts(staffId: string, kind?: string): Promise<StaffDraftRecord[]>;
  purgeAllDrafts(): Promise<void>;
  syncActiveStaff(staffId: string | null): Promise<boolean>;
  getActiveStaffId(): string | null;
}

export interface CreateDraftStoreOptions {
  readonly indexedDB?: IDBFactory | null;
  readonly sessionStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}

function serializeKey(staffId: string, kind: string, entityId: string): string {
  return JSON.stringify([staffId, kind, entityId]);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertValidKey(key: StaffDraftKey): void {
  if (!isNonEmptyString(key.staffId) || !isNonEmptyString(key.kind) || !isNonEmptyString(key.entityId)) {
    throw new Error('Некорректный ключ локального черновика.');
  }
}

function resolveDefaultIndexedDb(): IDBFactory | null {
  if (typeof globalThis === 'undefined') {
    return null;
  }
  const candidate = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  return candidate ?? null;
}

function resolveDefaultSessionStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function openDraftDatabase(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = idb.open(STAFF_DRAFTS_DB_NAME, STAFF_DRAFTS_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STAFF_DRAFTS_STORE_NAME)) {
        const store = db.createObjectStore(STAFF_DRAFTS_STORE_NAME, {
          keyPath: ['staffId', 'kind', 'entityId'],
        });
        store.createIndex('by_staff', 'staffId', { unique: false });
      }
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error('Не удалось открыть хранилище черновиков IndexedDB.'));
    };
  });
}

function runIdbTransaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STAFF_DRAFTS_STORE_NAME, mode);
    const store = tx.objectStore(STAFF_DRAFTS_STORE_NAME);
    const req = run(store);
    let resultValue: T;
    let hasResult = false;
    req.onsuccess = () => {
      resultValue = req.result;
      hasResult = true;
    };
    req.onerror = () => {
      reject(req.error ?? new Error('Ошибка операции IndexedDB.'));
    };
    tx.oncomplete = () => {
      resolve(hasResult ? resultValue : (undefined as T));
    };
    tx.onabort = () => {
      reject(tx.error ?? new Error('Транзакция IndexedDB прервана.'));
    };
    tx.onerror = () => {
      reject(tx.error ?? new Error('Ошибка транзакции IndexedDB.'));
    };
  });
}

export function createDraftStore(options: CreateDraftStoreOptions = {}): DraftStore {
  const idb = options.indexedDB === undefined ? resolveDefaultIndexedDb() : options.indexedDB;
  const storage = options.sessionStorage === undefined ? resolveDefaultSessionStorage() : options.sessionStorage;
  const memoryStore = new Map<string, StaffDraftRecord>();
  let activeStaffId: string | null = storage?.getItem(ACTIVE_STAFF_STORAGE_KEY) ?? null;

  function rememberDraftOwner(nextStaffId: string | null): void {
    if (!storage) {
      return;
    }
    try {
      if (nextStaffId === null) {
        storage.removeItem(ACTIVE_STAFF_STORAGE_KEY);
      } else {
        storage.setItem(ACTIVE_STAFF_STORAGE_KEY, nextStaffId);
      }
    } catch {
      // Ignore storage quota or private mode restrictions.
    }
  }

  async function withDb<T>(
    idbAction: (db: IDBDatabase) => Promise<T>,
    fallbackAction: () => T,
  ): Promise<T> {
    if (!idb) {
      return fallbackAction();
    }
    let db: IDBDatabase | null = null;
    try {
      db = await openDraftDatabase(idb);
      return await idbAction(db);
    } finally {
      db?.close();
    }
  }

  async function saveDraft<T>(input: StaffDraftKey & { readonly payload: T }): Promise<StaffDraftRecord<T>> {
    assertValidKey(input);
    const record: StaffDraftRecord<T> = {
      staffId: input.staffId,
      kind: input.kind,
      entityId: input.entityId,
      payload: input.payload,
      updatedAt: new Date().toISOString(),
    };
    await withDb(
      async (db) => {
        await runIdbTransaction(db, 'readwrite', (store) => store.put(record));
      },
      () => {
        memoryStore.set(serializeKey(record.staffId, record.kind, record.entityId), record);
        return undefined;
      },
    );
    rememberDraftOwner(record.staffId);
    return record;
  }

  async function loadDraft<T = unknown>(
    staffId: string,
    kind: string,
    entityId: string,
  ): Promise<StaffDraftRecord<T> | null> {
    assertValidKey({ staffId, kind, entityId });
    return withDb<StaffDraftRecord<T> | null>(
      async (db) => {
        const found = await runIdbTransaction<StaffDraftRecord<T> | undefined>(
          db,
          'readonly',
          (store) => store.get([staffId, kind, entityId]) as IDBRequest<StaffDraftRecord<T> | undefined>,
        );
        return found ?? null;
      },
      () => {
        const found = memoryStore.get(serializeKey(staffId, kind, entityId));
        return (found as StaffDraftRecord<T> | undefined) ?? null;
      },
    );
  }

  async function deleteDraft(staffId: string, kind: string, entityId: string): Promise<void> {
    assertValidKey({ staffId, kind, entityId });
    await withDb(
      (db) => runIdbTransaction(db, 'readwrite', (store) => store.delete([staffId, kind, entityId])),
      () => {
        memoryStore.delete(serializeKey(staffId, kind, entityId));
      },
    );
  }

  async function listDrafts(staffId: string, kind?: string): Promise<StaffDraftRecord[]> {
    if (!isNonEmptyString(staffId)) {
      throw new Error('Некорректный идентификатор сотрудника.');
    }
    const items = await withDb<StaffDraftRecord[]>(
      async (db) => {
        const all = await runIdbTransaction<StaffDraftRecord[]>(
          db,
          'readonly',
          (store) => store.getAll() as IDBRequest<StaffDraftRecord[]>,
        );
        return Array.isArray(all) ? all.filter((item) => item.staffId === staffId) : [];
      },
      () => [...memoryStore.values()].filter((item) => item.staffId === staffId),
    );
    return kind ? items.filter((item) => item.kind === kind) : items;
  }

  async function purgeAllDrafts(): Promise<void> {
    memoryStore.clear();
    activeStaffId = null;
    rememberDraftOwner(null);
    if (!idb) {
      return;
    }
    let db: IDBDatabase | null = null;
    try {
      db = await openDraftDatabase(idb);
      await runIdbTransaction(db, 'readwrite', (store) => store.clear());
    } finally {
      db?.close();
    }
  }

  async function syncActiveStaff(staffId: string | null): Promise<boolean> {
    if (staffId === null) {
      await purgeAllDrafts();
      return true;
    }
    if (!isNonEmptyString(staffId)) {
      throw new Error('Некорректный идентификатор сотрудника.');
    }
    const current = activeStaffId ?? storage?.getItem(ACTIVE_STAFF_STORAGE_KEY) ?? null;
    if (current !== null && current !== staffId) {
      await purgeAllDrafts();
      activeStaffId = staffId;
      return true;
    }
    activeStaffId = staffId;
    return false;
  }

  return {
    saveDraft,
    loadDraft,
    deleteDraft,
    listDrafts,
    purgeAllDrafts,
    syncActiveStaff,
    getActiveStaffId: () => activeStaffId ?? storage?.getItem(ACTIVE_STAFF_STORAGE_KEY) ?? null,
  };
}

export const defaultDraftStore: DraftStore = createDraftStore();

export const saveDraft: DraftStore['saveDraft'] = (input) => defaultDraftStore.saveDraft(input);
export const loadDraft: DraftStore['loadDraft'] = (staffId, kind, entityId) =>
  defaultDraftStore.loadDraft(staffId, kind, entityId);
export const deleteDraft: DraftStore['deleteDraft'] = (staffId, kind, entityId) =>
  defaultDraftStore.deleteDraft(staffId, kind, entityId);
export const listDrafts: DraftStore['listDrafts'] = (staffId, kind) =>
  defaultDraftStore.listDrafts(staffId, kind);
export const purgeAllDrafts: DraftStore['purgeAllDrafts'] = () => defaultDraftStore.purgeAllDrafts();
export const syncActiveStaff: DraftStore['syncActiveStaff'] = (staffId) =>
  defaultDraftStore.syncActiveStaff(staffId);
