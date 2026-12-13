"use client";

import { useRef, useState } from "react";
import { api, errorCode, type WikiVaultImport } from "@multica/core/api";
import { useImportWikiObsidianVault } from "@multica/core/projects/mutations";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@multica/ui/components/ui/tabs";
import { Download, FileArchive, LoaderCircle, Upload } from "@multica/ui/icons";
import { toast } from "sonner";
import { useT } from "../../i18n";
import { downloadBlob } from "../../editor/utils/mermaid-export";

type ObsidianIoProps = {
  workspaceId: string;
  projectId: string;
  onDismiss: () => void;
};

export default function WikiObsidianIo({ workspaceId, projectId, onDismiss }: ObsidianIoProps) {
  const { t } = useT("engineering");
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(true);
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<WikiVaultImport>();
  const [failure, setFailure] = useState("");
  const [downloading, setDownloading] = useState(false);
  const mutation = useImportWikiObsidianVault();
  const busy = mutation.isPending || downloading;

  async function runImport(archive: File, dryRun: boolean) {
    setFailure("");
    try {
      const result = await mutation.mutateAsync({ projectId, file: archive, dryRun });
      setPreview(result);
      if (!dryRun && result.ok) {
        toast.success(t(($) => $.wiki.obsidian.imported));
        setOpen(false);
      }
    } catch (error) {
      setPreview(undefined);
      setFailure(errorCode(error) === "baseline_changed"
        ? t(($) => $.wiki.obsidian.changed)
        : t(($) => $.wiki.obsidian.failed));
    }
  }

  function select(archive: File | undefined) {
    if (!archive || busy) return;
    setFile(archive);
    setPreview(undefined);
    setFailure("");
    if (!archive.name.toLowerCase().endsWith(".zip") || archive.size > 128 * 1024 * 1024) {
      setFailure(t(($) => $.wiki.obsidian.invalidFile));
      return;
    }
    void runImport(archive, true);
  }

  async function exportVault() {
    setFailure("");
    setDownloading(true);
    try {
      const { blob, filename } = await api.exportProjectWikiObsidianZip(workspaceId, projectId);
      downloadBlob(blob, filename);
    } catch {
      setFailure(t(($) => $.wiki.obsidian.failed));
    } finally {
      setDownloading(false);
    }
  }

  const summary = preview?.summary;
  const changedPages = preview?.changes.filter((change) => change.action !== "unchanged");
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }} onOpenChangeComplete={(next) => { if (!next) onDismiss(); }}>
      <DialogContent className="max-h-[min(90vh,640px)] overflow-y-auto sm:max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{t(($) => $.wiki.obsidian.title)}</DialogTitle>
          <DialogDescription>{t(($) => $.wiki.obsidian.description)}</DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="import" onValueChange={() => setFailure("")}>
          <TabsList>
            <TabsTrigger value="import" disabled={busy}>{t(($) => $.wiki.obsidian.import)}</TabsTrigger>
            <TabsTrigger value="export" disabled={busy}>{t(($) => $.wiki.obsidian.export)}</TabsTrigger>
          </TabsList>
          <TabsContent value="import" className="mt-3 space-y-3">
            <input className="hidden" ref={input} type="file" accept=".zip,application/zip" onChange={(event) => {
              select(event.currentTarget.files?.[0]);
              event.currentTarget.value = "";
            }} />
            <Button
              type="button" variant="outline" disabled={busy}
              className="h-auto min-h-20 w-full flex-col gap-2 border-dashed px-3 py-4"
              onClick={() => input.current?.click()}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                select(event.dataTransfer.files[0]);
              }}
            >
              {mutation.isPending ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Upload className="size-4" aria-hidden="true" />}
              <span>{mutation.isPending ? t(($) => $.wiki.obsidian.working) : t(($) => $.wiki.obsidian.choose)}</span>
            </Button>
            {file && <p className="truncate text-caption text-muted-foreground" title={file.name}>{file.name}</p>}
            {preview && summary && (
              <>
                <div aria-live="polite" className="rounded-md border bg-muted/40 p-3">
                  <p className="text-body font-medium">{t(($) => $.wiki.obsidian.preview)}</p>
                  <p className="mt-1 text-caption text-muted-foreground">
                    {t(($) => $.wiki.obsidian.pageCounts, { added: summary.create_count, updated: summary.update_count, restored: summary.restore_count })}
                  </p>
                  <p className="text-caption text-muted-foreground">
                    {t(($) => $.wiki.obsidian.attachmentCounts, { added: summary.attachment_upload_count, reused: summary.attachment_reuse_count })}
                  </p>
                </div>
                {!!changedPages?.length && (
                  <ul className="max-h-32 divide-y overflow-y-auto rounded-md border px-3">
                    {changedPages.map((change) => (
                      <li key={change.vault_path} className="flex min-w-0 items-center justify-between gap-3 py-2 text-caption">
                        <span className="truncate" title={change.vault_path}>{change.vault_path}</span>
                        <span className="shrink-0 text-muted-foreground">
                          {change.action === "create" ? t(($) => $.wiki.obsidian.create)
                            : change.action === "restore" ? t(($) => $.wiki.obsidian.restore)
                              : t(($) => $.wiki.obsidian.update)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {!!(preview.errors.length || preview.warnings.length) && (
                  <ul className="max-h-24 space-y-1 overflow-y-auto text-caption">
                    {preview.errors.map((issue, index) => <li key={index} className="break-words text-destructive">{issue.path} {issue.message}</li>)}
                    {preview.warnings.map((issue, index) => <li key={index} className="break-words text-muted-foreground">{issue.path} {issue.message}</li>)}
                  </ul>
                )}
                <div className="flex justify-end">
                  <Button type="button" disabled={busy || !preview.ok || !file} onClick={() => { if (file) void runImport(file, false); }}>
                    {t(($) => $.wiki.obsidian.confirm)}
                  </Button>
                </div>
              </>
            )}
          </TabsContent>
          <TabsContent value="export" className="mt-3 space-y-3">
            <div className="flex items-start gap-3 rounded-md border bg-muted/40 p-3">
              <FileArchive className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <p className="text-caption text-muted-foreground">{t(($) => $.wiki.obsidian.exportHint)}</p>
            </div>
            <div className="flex justify-end">
              <Button type="button" onClick={() => void exportVault()} disabled={busy}>
                {downloading ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Download className="size-4" aria-hidden="true" />}
                {t(($) => $.wiki.obsidian.download)}
              </Button>
            </div>
          </TabsContent>
        </Tabs>
        {failure && <p role="alert" className="text-caption text-destructive">{failure}</p>}
      </DialogContent>
    </Dialog>
  );
}
