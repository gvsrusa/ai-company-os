import { ProjectFolderGrantList, TaskFolderPinList, type TaskFolderPin } from '@aicos/contracts';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { api } from '@/server/api';
import { bytes } from './bytes';
import { FolderSourcePicker } from './picker';

const SOURCE: Record<TaskFolderPin['sourceState'], { status: string; text: string } | null> = {
  current: null,
  grant_revoked: { status: 'revoked', text: 'Grant revoked' },
  replaced: { status: 'revoked', text: 'Folder replaced' },
  installation_revoked: { status: 'revoked', text: 'Installation revoked' },
};

/**
 * ADR-0219 (Cowork 09): the private-folder revisions pinned to this task, and for writers of a
 * project with a folder grant: choose folder → preview one file → pin that exact revision. Shown
 * only when the project has a folder grant or the task has a pin.
 */
export async function FolderSourceSection({
  tenantId,
  taskId,
  projectId,
}: {
  tenantId: string;
  taskId: string;
  projectId: string;
}) {
  const [grants, pins] = await Promise.all([
    api(ProjectFolderGrantList, `/v1/projects/${encodeURIComponent(projectId)}/folder-grants`, {
      tenantId,
    }),
    api(TaskFolderPinList, `/v1/tasks/${encodeURIComponent(taskId)}/folder-pins`, { tenantId }),
  ]);
  if (!grants.ok || !pins.ok)
    return (
      <Section id="folder-source-h" title="Private folder sources" className="md:col-span-2">
        <p className="m-0 px-4 py-4" role="alert">
          Folder sources could not be loaded. Reload the page to try again.
        </p>
      </Section>
    );
  const active = grants.data.items.filter((g) => g.state === 'active');
  if (active.length === 0 && pins.data.items.length === 0) return null;
  return (
    <Section id="folder-source-h" title="Private folder sources" className="md:col-span-2">
      {pins.data.items.length > 0 ? (
        <ul className="m-0 list-none divide-y p-0">
          {pins.data.items.map((p) => {
            const s = SOURCE[p.sourceState];
            return (
              <li key={p.id} className="grid gap-1 px-4 py-3">
                <span className="font-medium break-all">{p.name}</span>
                <span className="text-muted-foreground">
                  {p.label ?? 'Folder no longer visible'} · {bytes(p.sizeBytes)} · pinned{' '}
                  <span className="tabular-nums">{when(p.createdAt)}</span>
                </span>
                <Mono>{p.digest}</Mono>
                {s && <StatusBadge status={s.status} text={s.text} />}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="m-0 px-4 py-3 text-muted-foreground">No folder revision is pinned yet.</p>
      )}
      <div className="border-t px-4 py-3">
        {!grants.data.pinPermitted ? (
          <p className="m-0 text-muted-foreground">
            Read-only: members, admins and owners pin folder revisions to tasks.
          </p>
        ) : grants.data.previewDelivery === 'unavailable' ? (
          <p className="m-0 text-muted-foreground">
            Previews are unavailable: this deployment has no approved private path for file
            contents, so no revision can be reviewed or pinned. Nothing is requested from the
            installation.
          </p>
        ) : active.length === 0 ? (
          <p className="m-0 text-muted-foreground">
            The project has no active folder grant; an owner or admin grants one on Worker pools.
          </p>
        ) : (
          <FolderSourcePicker
            tenantId={tenantId}
            taskId={taskId}
            projectId={projectId}
            folders={active.map((g) => ({
              rootHandle: g.rootHandle,
              label: g.label,
              online: g.online,
            }))}
          />
        )}
      </div>
      <p className="m-0 border-t px-4 py-3 text-muted-foreground">
        A pin records the file’s name, size and digest for this task’s life; the bytes stay on the
        worker, which keeps the reviewed revision. Previews pass through only to you and are never
        stored.
      </p>
    </Section>
  );
}
