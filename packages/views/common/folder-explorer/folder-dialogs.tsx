"use client";

import { useState, type ReactNode } from "react";
import { Folder, Inbox, Loader2 } from "@multica/ui/icons";
import { toast } from "sonner";
import { Button } from "@multica/ui/components/ui/button";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@multica/ui/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import { cn } from "@multica/ui/lib/utils";
import { isImeComposing } from "@multica/core/utils";
import { folderPathLabel, type FolderExplorerFolder } from "./model";

export interface FolderErrorCopy {
  nameConflict: string;
  folderCycle: string;
  invalidName: string;
  forbidden: string;
  notFound: string;
}

export function folderErrorMessage(
  code: string | undefined,
  copy: FolderErrorCopy,
  fallback: string,
  domainMessage?: (code: string | undefined) => string | undefined,
): string {
  const domain = domainMessage?.(code);
  if (domain) return domain;
  switch (code) {
    case "name_conflict":
      return copy.nameConflict;
    case "folder_cycle":
      return copy.folderCycle;
    case "invalid_name":
      return copy.invalidName;
    case "forbidden":
      return copy.forbidden;
    case "not_found":
      return copy.notFound;
    default:
      return fallback;
  }
}

export type FolderFormState<F extends { id: string; name: string } = FolderExplorerFolder> =
  | { mode: "create"; parentId: string | null }
  | { mode: "rename"; folder: F };

export interface FolderFormCopy {
  createTitle: string;
  renameTitle: string;
  nameLabel: string;
  namePlaceholder: string;
  cancel: string;
  saving: string;
  create: string;
  save: string;
  unconfirmed: string;
}

export function FolderFormDialog<F extends { id: string; name: string }>({
  state,
  inputId,
  copy,
  validateName,
  onSave,
  onSettled,
  errorMessage,
  onCreated,
  onClose,
}: {
  state: FolderFormState<F>;
  inputId: string;
  copy: FolderFormCopy;
  validateName?: (name: string) => string | null;
  /** Null means the response was unreadable and the write is unconfirmed. */
  onSave: (name: string) => Promise<unknown>;
  onSettled: () => void | Promise<void>;
  errorMessage: (error: unknown) => string;
  onCreated?: (parentId: string | null) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(state.mode === "rename" ? state.folder.name : "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    const validationError = validateName?.(trimmed);
    if (validationError) {
      setError(validationError);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const saved = await onSave(trimmed);
      if (saved === null) {
        setError(copy.unconfirmed);
        return;
      }
      if (state.mode === "create") onCreated?.(state.parentId);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      try {
        await onSettled();
      } finally {
        setSaving(false);
      }
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {state.mode === "create" ? copy.createTitle : copy.renameTitle}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor={inputId} className="text-caption text-muted-foreground">
            {copy.nameLabel}
          </Label>
          <Input
            id={inputId}
            autoFocus
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setError("");
            }}
            placeholder={copy.namePlaceholder}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === "Enter") void submit();
            }}
          />
          {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            {copy.cancel}
          </Button>
          <Button
            type="button"
            onClick={() => void submit()}
            disabled={!name.trim() || saving}
            aria-busy={saving}
          >
            {saving ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                {copy.saving}
              </>
            ) : state.mode === "create" ? (
              copy.create
            ) : (
              copy.save
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FolderDestinationList<F extends FolderExplorerFolder>({
  folders,
  destinations,
  target,
  destinationLabel,
  onSelect,
}: {
  folders: readonly F[];
  destinations: readonly F[];
  target: string | null;
  destinationLabel?: (folder: F) => string;
  onSelect: (folderId: string) => void;
}) {
  return (
    <>
      {destinations.map((destination) => (
        <button
          key={destination.id}
          type="button"
          aria-pressed={target === destination.id}
          onClick={() => onSelect(destination.id)}
          className={cn(
            "flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-body transition-colors",
            target === destination.id ? "bg-accent" : "hover:bg-accent/50",
          )}
        >
          <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">
            {destinationLabel?.(destination) ?? folderPathLabel(folders, destination.id)}
          </span>
        </button>
      ))}
    </>
  );
}

export interface FolderMoveCopy {
  title: string;
  description: string;
  rootOption: string;
  cancel: string;
  moving: string;
  confirm: string;
  unconfirmed: string;
}

export function FolderMoveDialog<F extends FolderExplorerFolder>({
  folders,
  destinations,
  copy,
  rootIcon,
  destinationLabel,
  onMove,
  onSettled,
  errorMessage,
  onClose,
}: {
  folders: readonly F[];
  destinations: readonly F[];
  copy: FolderMoveCopy;
  rootIcon?: ReactNode;
  destinationLabel?: (folder: F) => string;
  onMove: (target: string) => Promise<unknown>;
  onSettled: () => void | Promise<void>;
  errorMessage: (error: unknown) => string;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    if (moving) return;
    setMoving(true);
    setError("");
    try {
      const moved = await onMove(target ?? "");
      if (moved === null) {
        setError(copy.unconfirmed);
        return;
      }
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      try {
        await onSettled();
      } finally {
        setMoving(false);
      }
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !moving) onClose();
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <div className="max-h-64 space-y-0.5 overflow-y-auto rounded-lg border bg-card p-1.5">
          <button
            type="button"
            aria-pressed={target === null}
            onClick={() => setTarget(null)}
            className={cn(
              "flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-body transition-colors",
              target === null ? "bg-accent" : "hover:bg-accent/50",
            )}
          >
            {rootIcon ?? <Inbox className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
            {copy.rootOption}
          </button>
          <FolderDestinationList
            folders={folders}
            destinations={destinations}
            target={target}
            destinationLabel={destinationLabel}
            onSelect={setTarget}
          />
        </div>
        {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={moving}>
            {copy.cancel}
          </Button>
          <Button type="button" onClick={() => void submit()} disabled={moving} aria-busy={moving}>
            {moving ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                {copy.moving}
              </>
            ) : (
              copy.confirm
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface FolderDeleteCopy {
  title: string;
  description: string;
  cancel: string;
  deleting: string;
  confirm: string;
  unconfirmed: string;
}

export function FolderDeleteDialog({
  copy,
  onDelete,
  onSettled,
  errorMessage,
  onDeleted,
  onClose,
}: {
  copy: FolderDeleteCopy;
  onDelete: () => Promise<unknown>;
  onSettled: () => void | Promise<void>;
  errorMessage: (error: unknown) => string;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    if (deleting) return;
    setDeleting(true);
    setError("");
    try {
      const result = await onDelete();
      if (result === null) {
        setError(copy.unconfirmed);
        return;
      }
      onDeleted();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      try {
        await onSettled();
      } finally {
        setDeleting(false);
      }
    }
  };

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !deleting) onClose();
      }}
    >
      <AlertDialogContent className="sm:max-w-sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>{copy.description}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
        <AlertDialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={deleting}>
            {copy.cancel}
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={() => void submit()}
            disabled={deleting}
            aria-busy={deleting}
          >
            {deleting ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                {copy.deleting}
              </>
            ) : (
              copy.confirm
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export interface MoveEntitiesCopy {
  title: string;
  destination: string;
  rootOption: string;
  cancel: string;
  moving: string;
  confirm: string;
}

export interface MoveEntitiesMessages {
  success: (count: number) => string;
  unconfirmed: (result: { done: number; total: number; count: number }) => string;
  partial: (result: { done: number; total: number }) => string;
  failed: () => string;
}

export function MoveEntitiesDialog<E, F extends FolderExplorerFolder>({
  entities,
  folders,
  destinations,
  copy,
  messages,
  rootIcon,
  destinationLabel,
  note,
  open,
  onOpenChange,
  onMoveEntity,
  onSettled,
  onMoved,
}: {
  entities: readonly E[];
  folders: readonly F[];
  destinations: readonly F[];
  copy: MoveEntitiesCopy;
  messages: MoveEntitiesMessages;
  rootIcon?: ReactNode;
  destinationLabel?: (folder: F) => string;
  note?: (target: string | null) => ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMoveEntity: (entity: E, target: string) => Promise<unknown>;
  onSettled: () => void | Promise<void>;
  onMoved?: () => void;
}) {
  const [target, setTarget] = useState<string | null | undefined>(undefined);
  const [moving, setMoving] = useState(false);

  const handleOpenChange = (value: boolean) => {
    if (moving) return;
    if (!value) setTarget(undefined);
    onOpenChange(value);
  };

  const handleConfirm = async () => {
    if (target === undefined || moving) return;
    setMoving(true);
    let done = 0;
    let failed = 0;
    let unconfirmed = 0;
    try {
      for (const entity of entities) {
        try {
          const result = await onMoveEntity(entity, target ?? "");
          if (result === null) unconfirmed++;
          else done++;
        } catch {
          failed++;
        }
      }
      await onSettled();
      if (failed === 0 && unconfirmed === 0) {
        toast.success(messages.success(done));
        handleOpenChange(false);
        onMoved?.();
      } else if (failed === 0) {
        toast.error(messages.unconfirmed({ done, total: entities.length, count: unconfirmed }));
        handleOpenChange(false);
      } else {
        toast.error(
          done > 0
            ? messages.partial({ done, total: entities.length })
            : messages.failed(),
        );
        handleOpenChange(false);
      }
    } finally {
      setMoving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-1.5">
          <div className="text-caption text-muted-foreground">{copy.destination}</div>
          <div className="max-h-64 space-y-0.5 overflow-y-auto rounded-lg border bg-card p-1.5">
            <button
              type="button"
              aria-pressed={target === null}
              onClick={() => setTarget(null)}
              className={cn(
                "flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-body transition-colors",
                target === null ? "bg-accent" : "hover:bg-accent/50",
              )}
            >
              {rootIcon ?? <Inbox className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
              {copy.rootOption}
            </button>
            <FolderDestinationList
              folders={folders}
              destinations={destinations}
              target={target ?? null}
              destinationLabel={destinationLabel}
              onSelect={setTarget}
            />
          </div>
          {note && target !== undefined && (
            <p className="text-caption text-muted-foreground">{note(target)}</p>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => handleOpenChange(false)}
            disabled={moving}
          >
            {copy.cancel}
          </Button>
          <Button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={target === undefined || moving || entities.length === 0}
            aria-busy={moving}
          >
            {moving ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                {copy.moving}
              </>
            ) : (
              copy.confirm
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
