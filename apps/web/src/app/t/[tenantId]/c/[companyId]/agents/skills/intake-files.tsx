'use client';

import { useId, useState } from 'react';

/**
 * Cowork 06b: the file pickers of the intake form (inside `ActionForm`). A folder keeps each
 * file's path relative to the picked folder in the hidden `paths` field, in file order, because
 * a submitted file carries only its name. Nothing is read or run here; the server verifies.
 */
export function IntakeFiles() {
  const id = useId();
  const [paths, setPaths] = useState<string[]>([]);
  return (
    <div className="grid gap-3">
      <div className="grid gap-1">
        <label htmlFor={`${id}-folder`} className="text-[13px] font-medium">
          Folder
        </label>
        <input
          id={`${id}-folder`}
          type="file"
          name="folder"
          multiple
          // Folder selection: supported by current Chromium, Firefox and Safari.
          {...{ webkitdirectory: '', directory: '' }}
          aria-describedby={`${id}-folder-help`}
          onChange={(e) =>
            setPaths(Array.from(e.currentTarget.files ?? []).map((f) => f.webkitRelativePath))
          }
          className="text-[13px]"
        />
        <p id={`${id}-folder-help`} className="m-0 text-[12.5px] text-muted-foreground">
          For “One package folder” or “A folder of several packages”.{' '}
          {paths.length > 0 && `${paths.length} file${paths.length === 1 ? '' : 's'} chosen.`}
        </p>
        <input type="hidden" name="paths" value={JSON.stringify(paths)} />
      </div>
      <div className="grid gap-1">
        <label htmlFor={`${id}-file`} className="text-[13px] font-medium">
          File
        </label>
        <input
          id={`${id}-file`}
          type="file"
          name="file"
          accept=".zip,.md,application/zip,text/markdown"
          aria-describedby={`${id}-file-help`}
          className="text-[13px]"
        />
        <p id={`${id}-file-help`} className="m-0 text-[12.5px] text-muted-foreground">
          For “A ZIP archive” or “One SKILL.md file”.
        </p>
      </div>
    </div>
  );
}
