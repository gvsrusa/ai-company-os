import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Company, ProjectPage } from '@aicos/contracts';
import { VersionStamp, label, when } from '@/components/chrome';
import { CompanyNav } from '@/components/catalog-bits';
import { CreateProjectForm, EditCompanyForm } from '@/components/forms';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadTenant, must } from '@/server/data';

export const dynamic = 'force-dynamic';

export default async function CompanyRecord({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const [tenant, company, projects] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, { tenantId }).then(must),
    api(ProjectPage, `/v1/companies/${encodeURIComponent(companyId)}/projects?limit=100`, {
      tenantId,
    }).then(must),
  ]);
  return (
    <>
      <CompanyNav tenantId={tenantId} companyId={companyId} current="record" />
      <div className="record-head">
        <div>
          <h1>{company.name}</h1>
          <p className="record-meta">
            URL name <strong>{company.slug}</strong>, status{' '}
            <strong>{label(company.status)}</strong>, last changed {when(company.updatedAt)}
          </p>
        </div>
        <VersionStamp version={company.version} />
      </div>

      <section className="section" aria-labelledby="projects-h">
        <h2 id="projects-h">Projects</h2>
        {projects.items.length === 0 ? (
          <p className="empty">No projects in this company yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">URL name</th>
                  <th scope="col">Status</th>
                  <th scope="col">Created</th>
                </tr>
              </thead>
              <tbody>
                {projects.items.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link href={`/t/${tenantId}/p/${p.id}`}>{p.name}</Link>
                    </td>
                    <td className="slug">{p.slug}</td>
                    <td>{label(p.status)}</td>
                    <td>{when(p.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {canCreateProjects(tenant.role) && (
        <section className="section" aria-labelledby="new-project-h">
          <h2 id="new-project-h">New project</h2>
          <CreateProjectForm
            tenantId={tenantId}
            companyId={companyId}
            idempotencyKey={randomUUID()}
          />
        </section>
      )}

      {canManageCompanies(tenant.role) && (
        <section className="section" aria-labelledby="edit-h">
          <h2 id="edit-h">Edit company</h2>
          <p className="hint">
            You are editing version {company.version}. If someone saves first, you will see their
            changes before anything is overwritten.
          </p>
          <EditCompanyForm
            tenantId={tenantId}
            companyId={companyId}
            name={company.name}
            status={company.status}
            version={company.version}
          />
        </section>
      )}
    </>
  );
}
