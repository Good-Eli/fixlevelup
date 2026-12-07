'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import InstallBanner from '../../install-banner';

const WARRANTY_TOKEN_RE = /^[A-Za-z0-9_-]{43,64}$/;

type WarrantyViewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'not_ready' }
  | { readonly kind: 'unavailable' }
  | {
      readonly kind: 'ready';
      readonly publicNumber: string;
      readonly warrantyExpiresAt: string;
      readonly works: readonly string[];
    };

function extractTokenFromPathname(pathname: string): string | null {
  const match = /^\/client\/warranty\/([^/]+)\/?$/.exec(pathname);
  return match?.[1] ?? null;
}

export default function ClientWarrantyCardPage({
  params,
}: {
  readonly params?: Promise<{ readonly token: string }>;
}) {
  const [state, setState] = useState<WarrantyViewState>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();

    async function loadWarrantyCard() {
      let token: string | null = null;
      if (params) {
        try {
          const resolved = await params;
          token = resolved.token;
        } catch {
          token = null;
        }
      }
      if (!token && typeof window !== 'undefined') {
        token = extractTokenFromPathname(window.location.pathname);
      }

      if (!token || !WARRANTY_TOKEN_RE.test(token)) {
        if (!controller.signal.aborted) {
          setState({ kind: 'invalid' });
        }
        return;
      }

      try {
        const response = await fetch(`/api/v1/public/warranty-cards/${encodeURIComponent(token)}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
          mode: 'same-origin',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          return;
        }

        if (response.status === 503) {
          setState({ kind: 'not_ready' });
          return;
        }

        if (response.status === 400 || response.status === 404) {
          setState({ kind: 'invalid' });
          return;
        }

        if (!response.ok) {
          setState({ kind: 'unavailable' });
          return;
        }

        const parsed: unknown = await response.json();
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setState({ kind: 'unavailable' });
          return;
        }
        const data = (parsed as Record<string, unknown>)['data'];
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          setState({ kind: 'unavailable' });
          return;
        }
        const rec = data as Record<string, unknown>;
        const publicNumber = rec['publicNumber'];
        const warrantyExpiresAt = rec['warrantyExpiresAt'];
        const rawWorks = rec['works'];
        if (
          typeof publicNumber !== 'string' ||
          typeof warrantyExpiresAt !== 'string' ||
          !Array.isArray(rawWorks) ||
          rawWorks.some((item) => typeof item !== 'string')
        ) {
          setState({ kind: 'unavailable' });
          return;
        }
        setState({
          kind: 'ready',
          publicNumber,
          warrantyExpiresAt,
          works: rawWorks as string[],
        });
      } catch {
        if (!controller.signal.aborted) {
          setState({ kind: 'unavailable' });
        }
      }
    }

    void loadWarrantyCard();

    return () => {
      controller.abort();
    };
  }, [params]);

  return (
    <main className="desk">
      <header>
        <p className="eyebrow">FixLevelUp · Сервисная книжка</p>
        <h1>Электронный гарантийный талон</h1>
      </header>

      <section className="panel" aria-label="Состояние гарантийного талона">
        {state.kind === 'loading' && (
          <p role="status">Проверка защищённой ссылки гарантийного талона…</p>
        )}

        {state.kind === 'invalid' && (
          <div role="alert">
            <h2>Ссылка недействительна</h2>
            <p>
              Некорректный формат ссылки или талон недоступен. Проверьте ссылку из сообщения или откройте личный кабинет клиента.
            </p>
          </div>
        )}

        {state.kind === 'not_ready' && (
          <div role="status">
            <h2>Выпуск электронных гарантийных талонов готовится</h2>
            <p>
              Сервис электронных гарантийных талонов подключается на следующем этапе (P13). Для обращения по гарантии свяжитесь с сервисным центром через Сервисную книжку.
            </p>
          </div>
        )}

        {state.kind === 'unavailable' && (
          <div role="alert">
            <h2>Не удалось загрузить талон</h2>
            <p>Повторите попытку позже или перейдите в личный кабинет клиента.</p>
          </div>
        )}

        {state.kind === 'ready' && (
          <div>
            <h2>Талон по заявке № {state.publicNumber}</h2>
            <p>Гарантия действует до: {state.warrantyExpiresAt}</p>
            {state.works.length > 0 && (
              <ul>
                {state.works.map((work, index) => (
                  <li key={`${String(index)}-${work}`}>{work}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      <InstallBanner />

      <nav aria-label="Навигация клиента">
        <Link href="/client" prefetch={false}>
          Открыть Сервисную книжку
        </Link>
      </nav>
    </main>
  );
}
