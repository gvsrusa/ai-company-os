import Link from 'next/link';
import { queueLinkPath, type MemberSuspensionImpact } from '@aicos/contracts';
import type { z } from 'zod';
import { Section } from '@/components/bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type Plans = z.infer<typeof MemberSuspensionImpact>['readyPlans'];

/**
 * ADR-0145: the ready plans whose decision waits for a member (the latest handoff names them, or
 * they drafted a plan never handed off), shown before a suspension or reinstatement is confirmed.
 * Read-only: each row opens the exact draft on its objective.
 */
export function HeldPlans({
  tenantId,
  name,
  plans,
  truncated,
  title,
  intro,
}: {
  tenantId: string;
  name: string;
  plans: Plans;
  truncated: boolean;
  title: string;
  intro: string;
}) {
  return (
    <Section id="plans-h" title={title} count={plans.length}>
      {plans.length === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          No ready plan waits for {name} to decide it.
        </p>
      ) : (
        <>
          <p className="m-0 border-b px-4 py-3 text-muted-foreground">
            {intro}
            {truncated && ' Only the 100 oldest are listed.'}
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Plan</TableHead>
                <TableHead className="max-sm:hidden">Company</TableHead>
                <TableHead className="pr-4">Waits for them as</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {plans.map((p) => (
                <TableRow key={p.draftId}>
                  <TableCell className="pl-4 whitespace-normal">
                    <Link
                      href={queueLinkPath(
                        tenantId,
                        {
                          resource: 'objective',
                          id: p.objectiveId,
                          tab: null,
                          anchor: 'plan',
                          draftId: p.draftId,
                        },
                        p.draftId,
                      )}
                    >
                      {p.title}
                    </Link>
                    <span className="block text-[13px] text-muted-foreground">
                      {p.projectName}
                      <span className="sm:hidden"> · {p.companyName}</span>
                    </span>
                  </TableCell>
                  <TableCell className="max-sm:hidden">{p.companyName}</TableCell>
                  <TableCell className="pr-4">
                    {p.heldAs === 'assignee' ? 'Handed to them' : 'Drafted it'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </Section>
  );
}
