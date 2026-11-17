import Link from 'next/link';
import { Company, Project } from '@aicos/contracts';
import { VersionStamp, label, when } from '@/components/chrome';
import { api } from '@/server/api';
import { must } from '@/server/data';

export const dynamic = 'force-dynamic';

export default async function ProjectRecord({
  params,
}: {
  params: Promise<{ tenantId: string; projectId: string }>;
}) {
  const { tenantId, projectId } = await params;
  const project = must(
    await api(Project, `/v1/projects/${encodeURIComponent(projectId)}`, { tenantId }),
  );
  const company = must(
    await api(Company, `/v1/companies/${encodeURIComponent(project.companyId)}`, { tenantId }),
  );
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/c/${company.id}`}>{company.name}</Link>
      </p>
      <div className="record-head">
        <div>
          <h1>{project.name}</h1>
          <p className="record-meta">
            URL name <strong>{project.slug}</strong>, status{' '}
            <strong>{label(project.status)}</strong>, created {when(project.createdAt)}
          </p>
        </div>
        <VersionStamp version={project.version} />
      </div>
      <section className="section" aria-labelledby="about-h">
        <h2 id="about-h">Description</h2>
        {project.description ? (
          <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{project.description}</p>
        ) : (
          <p className="empty">No description.</p>
        )}
      </section>
    </>
  );
}
