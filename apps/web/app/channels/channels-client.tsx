'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  browserChannelsFetch,
  channelsView,
  loadCustomerChannels,
  type ChannelsState,
} from './channels';

export interface ChannelsPageProps {
  /** Инъекция загрузчика: SSR-рендер в тестах не ходит в сеть. */
  readonly load?: () => Promise<ChannelsState>;
  /** Начальное состояние для статического рендера (иначе — спокойная загрузка). */
  readonly initialState?: ChannelsState;
  /** Путь опубликованной формы ремонта. */
  readonly repairFormHref?: string;
}

const LOADING: ChannelsState = { kind: 'LOADING' };

export function ChannelsPage({ load, initialState, repairFormHref }: ChannelsPageProps) {
  const [state, setState] = useState<ChannelsState>(initialState ?? LOADING);

  useEffect(() => {
    if (initialState !== undefined) { return; }
    let active = true;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const request = load ?? (() => loadCustomerChannels(browserChannelsFetch(fetch), signal));
    void request().then((next) => {
      if (active) { setState(next); }
    }).catch(() => {
      if (active) { setState({ kind: 'FALLBACK' }); }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [initialState, load]);

  const view = channelsView(state, repairFormHref);

  return (
    <main className="channels">
      <header>
        <p className="eyebrow">FixLevelUp · ремонт бытовой техники</p>
        <h1>{view.heading}</h1>
        <p className="intro">{view.intro}</p>
      </header>

      {view.notice === null ? null : (
        <p className="notice" data-testid="channels-notice" role="status">{view.notice}</p>
      )}

      {view.cards.length === 0 ? null : (
        <section aria-label="Опубликованные мессенджеры" className="cards">
          <h2>Мессенджеры</h2>
          <ul>
            {view.cards.map(item => (
              <li key={item.id} className="card" data-testid="channels-card">
                <h3>{item.title}</h3>
                <p className="label">{item.label}</p>
                <p className="hint">{item.hint}</p>
                {item.actions.length === 0 ? null : (
                  <p className="actions">В чате: {item.actions.join(' · ')}</p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-label="Оформление заявки на сайте" className="panel">
        <h2>{view.form.label}</h2>
        <p>{view.form.hint}</p>
        {view.form.href === null ? null : <Link href={view.form.href} prefetch={false} className="cta">{view.form.label}</Link>}
      </section>

      <section aria-label="Телефон диспетчерской" className="panel">
        <h2>{view.phone.title}</h2>
        <p>{view.phone.text}</p>
      </section>
    </main>
  );
}
