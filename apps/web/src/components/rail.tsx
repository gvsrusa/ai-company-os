'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function RailLinks({
  tenantId,
  companies,
}: {
  tenantId: string;
  companies: { id: string; name: string }[];
}) {
  const path = usePathname();
  return (
    <ul>
      {companies.map((c) => {
        const href = `/t/${tenantId}/c/${c.id}`;
        return (
          <li key={c.id}>
            <Link href={href} aria-current={path === href ? 'page' : undefined}>
              {c.name}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
