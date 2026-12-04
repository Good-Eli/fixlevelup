import Link from 'next/link';
import type { readCompactRequestItem, readRegistryItem } from './client';
import { date, providers, requestTypes, statuses } from './format';

type Row = ReturnType<typeof readCompactRequestItem> | ReturnType<typeof readRegistryItem>;

export default function RequestTable({ items, showSource = false }: { items: Row[]; showSource?: boolean }) {
  return <div className="registry-table"><table>
    <thead><tr>
      <th scope="col">Номер</th><th scope="col">Создана (UTC)</th><th scope="col">Тип</th><th scope="col">Статус</th>
      {showSource && <th scope="col">Источник</th>}
    </tr></thead>
    <tbody>{items.map(row => <tr key={row.id}><td><Link href={`/crm/requests/${row.id}`}>{row.publicNumber}</Link></td>
      <td><time dateTime={row.createdAt}>{date.format(new Date(row.createdAt))}</time></td>
      <td>{requestTypes[row.type]}</td><td>{statuses[row.status]}</td>
      {showSource && <td>{'source' in row ? (row.source.provider ? `${row.source.code} (${providers[row.source.provider]})` : row.source.code) : '—'}</td>}
    </tr>)}</tbody>
  </table></div>;
}
