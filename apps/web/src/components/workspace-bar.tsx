'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { PanelLeft, Search } from 'lucide-react';
import { paletteItems, type PaletteItem } from '@/app/palette-actions';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';

const COOKIE = 'aicos_rail';

/**
 * The strip at the top of the content: the sidebar toggle (1024 px and wider; remembered in a
 * cookie so the server renders the same state) and "Search or jump to…", a command palette
 * opened with ⌘K / Ctrl+K (docs/design/enterprise-ui.md, Ledger mockups).
 */
export function WorkspaceBar({ tenantId, collapsed }: { tenantId: string; collapsed: boolean }) {
  const router = useRouter();
  const [railHidden, setRailHidden] = useState(collapsed);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<PaletteItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    let current = true;
    paletteItems(tenantId).then(
      (result) => {
        if (current) setItems(result);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [open, tenantId]);

  const toggleRail = () => {
    const next = !railHidden;
    setRailHidden(next);
    document.querySelector('.workbench')?.toggleAttribute('data-rail-collapsed', next);
    document.cookie = `${COOKIE}=${next ? 'collapsed' : 'open'}; path=/; max-age=31536000; samesite=lax`;
  };

  const openPalette = () => {
    setItems(null);
    setFailed(false);
    setOpen(true);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (!open && !e.repeat) openPalette();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <div className="workspace-bar">
      <Button
        variant="ghost"
        size="icon"
        className="rail-switch hidden lg:inline-flex"
        aria-label={railHidden ? 'Show sidebar' : 'Hide sidebar'}
        aria-expanded={!railHidden}
        aria-controls="workspace-navigation"
        onClick={toggleRail}
      >
        <PanelLeft aria-hidden="true" />
      </Button>
      <Button
        variant="outline"
        ref={buttonRef}
        className="palette-open"
        aria-keyshortcuts="Meta+K Control+K"
        onClick={openPalette}
      >
        <Search aria-hidden="true" />
        <span className="palette-label">Search or jump to…</span>
        <kbd className="palette-kbd" aria-hidden="true" />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="gap-0 p-0 sm:max-w-lg" finalFocus={buttonRef}>
          <DialogTitle className="sr-only">Search or jump to</DialogTitle>
          <Combobox.Root
            items={items ?? []}
            inline
            open={open}
            onOpenChange={setOpen}
            autoHighlight
            itemToStringLabel={(i: PaletteItem) => i.label}
            onValueChange={(i: PaletteItem | null) => {
              if (!i) return;
              setOpen(false);
              router.push(i.href);
            }}
          >
            <div className="flex items-center gap-2 border-b pr-14 pl-3">
              <Search aria-hidden="true" className="size-4 text-muted-foreground" />
              <Combobox.Input
                data-slot="palette-input"
                aria-label="Search or jump to…"
                placeholder="Companies, sections, projects, approvals…"
                className="h-12 w-full bg-transparent outline-none placeholder:text-muted-foreground"
              />
            </div>
            <div className="max-h-[min(60dvh,24rem)] overflow-y-auto p-1">
              {failed ? (
                <p className="m-0 px-3 py-6 text-center text-muted-foreground" role="alert">
                  Search is unavailable. Close search and try again.
                </p>
              ) : !items ? (
                <p className="m-0 px-3 py-6 text-center text-muted-foreground" role="status">
                  Loading…
                </p>
              ) : (
                <>
                  <Combobox.Empty className="px-3 py-6 text-center text-muted-foreground empty:hidden">
                    Nothing matches.
                  </Combobox.Empty>
                  <Combobox.List>
                    {(i: PaletteItem) => (
                      <Combobox.Item
                        key={i.href}
                        value={i}
                        className="flex min-h-10 cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 data-highlighted:bg-muted"
                      >
                        <span className="truncate">{i.label}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">{i.hint}</span>
                      </Combobox.Item>
                    )}
                  </Combobox.List>
                </>
              )}
            </div>
          </Combobox.Root>
        </DialogContent>
      </Dialog>
    </div>
  );
}
