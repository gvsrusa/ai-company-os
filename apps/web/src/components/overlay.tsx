'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';

const CloseContext = createContext<(() => void) | null>(null);
/** Inside a FormOverlay: closes it (a form calls this once it has saved). Null elsewhere. */
export const useCloseOverlay = () => useContext(CloseContext);
/** Lets an inline panel act as an overlay for the forms inside it (Cancel and success close it). */
export const CloseProvider = CloseContext.Provider;

/**
 * A button that opens a form in a modal dialog (short, focused) or a right-hand drawer (longer
 * edits that keep the list in view). The form is
 * mounted only while open, so reopening starts clean. Base UI traps focus, closes on Escape and
 * returns focus to the button. With `openOnHash`, it also opens when the page's URL fragment is
 * that id (a work-queue link landing on the action, ADR-0112).
 */
export function FormOverlay({
  kind = 'dialog',
  trigger,
  variant = 'outline',
  size = 'lg',
  title,
  description,
  children,
  openOnHash,
}: {
  kind?: 'dialog' | 'sheet';
  trigger: ReactNode;
  variant?: 'default' | 'outline' | 'ghost' | 'link' | 'destructive';
  size?: 'sm' | 'default' | 'lg';
  title: string;
  description?: ReactNode;
  children: ReactNode;
  openOnHash?: string;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!openOnHash) return;
    const check = () => {
      if (window.location.hash === `#${openOnHash}`) setOpen(true);
    };
    check();
    window.addEventListener('hashchange', check);
    return () => window.removeEventListener('hashchange', check);
  }, [openOnHash]);
  const body = <CloseContext.Provider value={close}>{children}</CloseContext.Provider>;
  const button = <Button variant={variant} size={size} />;
  if (kind === 'sheet')
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger render={button}>{trigger}</SheetTrigger>
        <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[480px]">
          <SheetHeader className="border-b pr-12">
            <SheetTitle>{title}</SheetTitle>
            {description && <SheetDescription>{description}</SheetDescription>}
          </SheetHeader>
          <div className="flex-1 overflow-y-auto p-4">{body}</div>
        </SheetContent>
      </Sheet>
    );
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={button}>{trigger}</DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader className="pr-8">
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}
