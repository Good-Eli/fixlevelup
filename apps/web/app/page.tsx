import Link from 'next/link';
import './landing.css';

/**
 * Заглушка главной страницы.
 *
 * Анимация логотипа — точная реплика фирменной запускающей иконки
 * `info/vk-icons/launch-icon-96x96.json` (Lottie, 96×96, 60 fps, 144 кадра = 2.4 с):
 * те же пути, цвета и покадровые значения, переведённые в CSS-анимацию.
 *
 * Почему не lottie-web: библиотека добавила бы зависимость в frozen lockfile и
 * клиентский JS ради одного логотипа. Здесь тот же результат даёт инлайновый SVG
 * плюс CSS — без сети, без гидрации и с корректным SSR.
 *
 * Что именно взято из Lottie (кадр → проценты при op=144):
 *  · Master — «посадка» логотипа: позиция 48→50.6→44.8→48.7→47.8→46.4→48,
 *    squash/stretch 104.5/94.5 → 95.5/105.5, поворот −2.2°→2.4°→−0.7°→0.9°→0°;
 *  · F_Bar — горизонтальный squash средней перекладины 94%→105%→99%→100%;
 *  · Arrow — собственное покачивание поверх Master, поворот −4.2°→3.2°→−0.8°;
 *  · SpeedTrail — штрих 2.2 px #FFB038 поверх стрелки;
 *  · PulseRing — эллипс 76×76 (r=38), масштаб 62%→112%, прозрачность 0→28%→0;
 *  · Spark1..3 — четырёхлучевые звёзды r=4.2/3.1/2.7, вспышка 0→115%→0
 *    со смещением к наконечнику и поворотом до 65°.
 *
 * Ограничения S0-контракта (`packages/browser-tooling/tests/technical.spec.ts:66-79`):
 * ровно один `<main>`, один `<h1>` «Техническая проверка web», ровно одна ссылка и
 * НОЛЬ `button/input/textarea/select/[role=button]`. Поэтому сцена — `aria-hidden`
 * и не интерактивна, а маркер сборки сохранён как `<output data-testid>`.
 */

/** `F_Main` из Lottie: белая буква F (в файле плоский #F2F2F2). */
const F_MAIN =
  'M -18.4 -17.1 C -18.4 -17.1 23 -17.1 23 -17.1 C 23 -17.1 14.4 -7.8 14.4 -7.8 '
  + 'C 14.4 -7.8 -12.7 -7.8 -12.7 -7.8 C -12.7 -7.8 -20.8 13.1 -20.8 13.1 '
  + 'C -24 13.3 -29 12.4 -31.8 11.1 C -31.8 11.1 -22.8 -13.2 -22.8 -13.2 '
  + 'C -21.8 -15.7 -20.8 -17.1 -18.4 -17.1 Z';

/** `F_Bar` из Lottie: средняя перекладина, сжимается отдельно от буквы. */
const F_BAR =
  'M -10.4 -1.8 C -10.4 -1.8 11.6 -1.8 11.6 -1.8 C 11.6 -1.8 7.4 3.6 7.4 3.6 '
  + 'C 7.4 3.6 4.4 6.4 4.4 6.4 C 4.4 6.4 -13.5 6.4 -13.5 6.4 '
  + 'C -13.5 6.4 -10.4 -1.8 -10.4 -1.8 Z';

/** `Arrow` из Lottie: оранжевая стрелка с наконечником, одним контуром. */
const ARROW =
  'M -31.4 -1.6 C -36.9 3.6 -40.8 7.4 -39.2 12.2 C -37.4 17.6 -31 19.9 -22.5 20.4 '
  + 'C -8 21.2 3 15.7 13.5 9.5 C 21.5 4.3 28 -2.6 31.5 -5.8 C 31.5 -5.8 37.6 -2.2 37.6 -2.2 '
  + 'C 37.6 -2.2 39.3 -20.8 39.3 -20.8 C 39.3 -20.8 22.5 -11.8 22.5 -11.8 '
  + 'C 22.5 -11.8 26.2 -8.8 26.2 -8.8 C 22.7 -5.6 15.5 0.5 7 5.5 '
  + 'C -3.5 11.5 -12 16.1 -23.5 15.6 C -31 15.2 -35.2 13 -35.8 8.8 '
  + 'C -36.2 4.8 -31.4 -1.6 -31.4 -1.6 Z';

/** `SpeedTrail` из Lottie: светлый штрих скорости поверх стрелки. */
const SPEED_TRAIL =
  'M -32.8 0 C -37.8 4.8 -40 8.3 -38.5 12.5 C -36.7 17.5 -30.2 19.4 -22 19.8 '
  + 'C -8 20.6 2.5 14.8 12.5 8.8 C 21 3.6 30.7 -11.7 35.5 -16.2';

/** Четырёхлучевая звезда радиуса `r` — `Spark1..3` из Lottie. */
function sparkPath(r: number): string {
  const w = Number((r * 0.281).toFixed(2));
  // Явные строки: `@typescript-eslint/restrict-template-expressions` запрещает
  // подставлять `number` в шаблон, а путь строится из восьми точек.
  const n = (value: number): string => String(value);
  const points = [
    `0 ${n(-r)}`,
    `${n(w)} ${n(-w)}`,
    `${n(r)} 0`,
    `${n(w)} ${n(w)}`,
    `0 ${n(r)}`,
    `${n(-w)} ${n(w)}`,
    `${n(-r)} 0`,
    `${n(-w)} ${n(-w)}`,
  ];
  return `M ${points.join(' L ')} Z`;
}

export default function TechnicalPage() {
  return (
    <main className="landing">
      <div className="stage">
        <svg
          className="logo"
          viewBox="0 0 96 96"
          role="presentation"
          aria-hidden="true"
          focusable="false"
        >
          <defs>
            {/* Металл буквы F: в Lottie плоский #F2F2F2, здесь мягкий блик вокруг него. */}
            <linearGradient id="fMetal" x1="0.1" y1="0" x2="0.6" y2="1">
              <stop offset="0%" stopColor="#ffffff" />
              <stop offset="42%" stopColor="#f2f2f2" />
              <stop offset="100%" stopColor="#c8d1d6" />
            </linearGradient>
          </defs>

          {/* Master: центр кадра (48,48), вокруг него и происходит покачивание. */}
          <g transform="translate(48 48)">
            <g className="master">
              <circle className="pulse" r="38" />

              <g className="f-main">
                <path d={F_MAIN} fill="url(#fMetal)" />
              </g>

              <g className="f-bar">
                <path d={F_BAR} fill="url(#fMetal)" />
              </g>

              <g className="arrow">
                <path className="arrow-body" d={ARROW} />
                <path className="arrow-trail" d={SPEED_TRAIL} />
              </g>
            </g>
          </g>

          {/* Искры живут в координатах кадра, вне Master. */}
          <g className="spark spark-1">
            <path d={sparkPath(4.2)} />
          </g>
          <g className="spark spark-2">
            <path d={sparkPath(3.1)} />
          </g>
          <g className="spark spark-3">
            <path d={sparkPath(2.7)} />
          </g>
        </svg>
      </div>

      <div className="copy">
        {/* Брендовая строка намеренно НЕ `<p>`: S0-контракт
            (`packages/browser-tooling/tests/technical.spec.ts:105`) требует ровно
            один `main p` с текстом сборочного стенда, а `toHaveText` в strict-режиме
            падает при нескольких совпадениях. */}
        <div className="brand">
          <span className="brand-fix">Fix</span>
          <span className="brand-levelup">Levelup</span>
        </div>
        <div className="brand-sub">Service</div>

        <h1>Техническая проверка web</h1>
        <p className="lead">
          Сборочный стенд P01-01.3. Для работы с сотрудниками требуется вход в закрытую CRM.
        </p>

        <Link className="crm-link" href="/crm/access" prefetch={false}>
          Сотрудники и доступ — вход в CRM
          <span className="chev" aria-hidden="true">→</span>
        </Link>

        <output data-testid="web-foundation">web-foundation-ok</output>
      </div>
    </main>
  );
}
