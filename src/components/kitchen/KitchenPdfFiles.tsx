import { createElement, useEffect, useRef, useState } from "react";
import { Platform, View } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { Text } from "@/src/components/AppText";
import { kitchenProjectsApi, type KitchenAttachment, type KitchenOwnFileTransfer, type KitchenProject } from "@/src/api/kitchenProjects";
import { ErrorNotice, displayDate } from "./shared";
import { KitchenDateField, KitchenOption } from "./KitchenFilters";
import { useKitchenDraft, useKitchenProject } from "./KitchenProjectState";
import { downloadKitchenFile, uploadKitchenFile, KITCHEN_MAX_PDF_BYTES, KITCHEN_MAX_FILE_BYTES } from "./KitchenFileTransport";
import { KitchenButton as Button, KitchenFileFeedback, kitchenType as type } from "./KitchenPrimitives";
import { kitchenApprovalDate } from "./KitchenVersions";
import { useBp } from "@/src/design/responsive";
import { colors, spacing } from "@/src/theme/tokens";
import { KitchenFileDrop } from "./KitchenFileDrop";
import { subscribeApiCacheInvalidation } from "@/src/api/client";

export function KitchenPdfRecordDate({ project, file, testID }: { project: KitchenProject; file: KitchenAttachment; testID: string }) {
  const { command, submission, documentSubmission, deletionReview, reload } = useKitchenProject();
  const savedDate = file.upload_date === undefined ? kitchenApprovalDate(file.uploaded_at) || "" : file.upload_date || "";
  const [date, setDate] = useKitchenDraft(`documents.attachment.${file.id}.date`, savedDate);
  const saving = useRef(false);
  return <View style={{ gap: spacing.sm }}>
    <KitchenDateField label="PDF upload date" value={date} onChange={setDate} defaultToToday={false} disabled={deletionReview} testID={`${testID}-date`} />
    <Button label="Save PDF date" variant="secondary" disabled={deletionReview || submission.busy || documentSubmission.busy || date === savedDate} onPress={async () => {
      if (saving.current) return;
      saving.current = true;
      try { await command("attachment_date", { attachment_id: file.id, upload_date: date || null }); }
      finally { saving.current = false; }
    }} testID={`${testID}-date-save`} />
    <ErrorNotice error={submission.error} stale={submission.stale} onReload={reload} />
  </View>;
}

export function KitchenPdfFile({ project, file, selected, onSelect, disabled, testID, photo = false, bordered = false, editableDate = true }: { editableDate?: boolean; bordered?: boolean; photo?: boolean; project: KitchenProject; file: KitchenAttachment; selected?: boolean; onSelect?: () => void; disabled?: boolean; testID: string }) {
  const { isPhone } = useBp();
  const [busy, setBusy] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const [dragUrl, setDragUrl] = useState<string | null>(null);
  const dragUrlRef = useRef<string | null>(null);
  const dragFileRef = useRef<File | null>(null);
  const dragGeneration = useRef(0);
  useEffect(() => {
    setDragUrl(null);
    const clear = () => { dragGeneration.current += 1; if (dragUrlRef.current) URL.revokeObjectURL(dragUrlRef.current); dragUrlRef.current = null; dragFileRef.current = null; setDragUrl(null); };
    const unsubscribe = subscribeApiCacheInvalidation(scope => { if (scope === "identity") clear(); });
    return () => { unsubscribe(); dragGeneration.current += 1; if (dragUrlRef.current) URL.revokeObjectURL(dragUrlRef.current); dragUrlRef.current = null; dragFileRef.current = null; };
  }, [project.id, file.id, project.permissions?.can_download_pdf, project.permissions?.restricted]);
  const download = async (open: boolean) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError(null); setDownloadProgress(0);
    // Reserve the preview during the tap so browsers can open it after verification.
    const preview = open && Platform.OS === "web" ? window.open("about:blank", "_blank") : undefined;
    if (preview) preview.opener = null;
    try {
      if (open && Platform.OS === "web" && !preview) throw new Error(`Allow this browser to open a ${photo ? "photo" : "PDF"} preview, then try again.`);
      await downloadKitchenFile(project.id, file, setDownloadProgress, preview || undefined, open ? "open" : "download");
    } catch (failure) {
      preview?.close();
      setError(failure instanceof Error ? failure.message : `The ${photo ? "photo" : "PDF"} could not be opened. Try again.`);
    } finally { pending.current = false; setBusy(false); setDownloadProgress(null); }
  };
  const restricted = !photo && project.permissions?.restricted;
  const canOpen = !restricted || project.permissions?.can_open_pdf === true;
  const canDownload = !restricted || project.permissions?.can_download_pdf === true;
  const prepareDrag = async () => {
    if (pending.current) return;
    const generation = dragGeneration.current;
    pending.current = true; setBusy(true); setError(null);
    try {
      await downloadKitchenFile(project.id, file, () => {}, undefined, "download", blob => {
        if (generation !== dragGeneration.current) return;
        if (dragUrlRef.current) URL.revokeObjectURL(dragUrlRef.current);
        dragFileRef.current = new File([blob], file.filename, { type: "application/pdf" });
        dragUrlRef.current = URL.createObjectURL(blob); setDragUrl(dragUrlRef.current);
      });
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not prepare the PDF. Try again."); }
    finally { pending.current = false; setBusy(false); }
  };
  const uploadDate = file.upload_date === undefined ? kitchenApprovalDate(file.uploaded_at) || "" : file.upload_date || "";
  const canEditDate = editableDate && !photo && (file.can_edit_date ?? (project.permissions?.can_update !== false && !project.lifecycle_status
    && (!file.stage || file.stage === project.stage) && (!restricted || !["design", "quotation"].includes(project.stage) || project.permissions?.can_choose_pdf === true)));
  if (restricted && !canOpen && !canDownload) return canEditDate ? <KitchenPdfRecordDate project={project} file={file} testID={testID} /> : null;
  return <View style={[{ gap: spacing.sm }, bordered && { borderWidth: 1, borderColor: colors.borderStrong, borderRadius: 6, padding: spacing.s12, backgroundColor: colors.surfaceSecondary }]} testID={testID}>
    <Text style={type.bodyStrong}>{file.filename}{selected ? " · Finalize PDF" : ""}</Text>
    {canEditDate ? <KitchenPdfRecordDate project={project} file={file} testID={testID} /> : !photo ? <Text style={type.caption}>PDF upload date: {uploadDate ? displayDate(uploadDate) : "Not recorded"}</Text> : null}
    <Text style={type.caption}>Uploaded: {file.uploaded_at ? displayDate(file.uploaded_at) : "Historical date not recorded"}</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
      {onSelect ? <KitchenOption label={selected ? "Finalize PDF · Selected" : "Finalize PDF"} accessibilityLabel={`Finalize PDF: ${file.filename}`} active={selected} disabled={disabled} onPress={onSelect} testID={`${testID}-final`} /> : null}
      {canOpen ? <Button label={photo ? "Open photo" : "Open PDF"} variant="secondary" disabled={busy} onPress={() => void download(true)} testID={`${testID}-open`} /> : null}
      {canDownload ? <Button label={photo ? "Download photo" : "Download PDF"} variant="secondary" disabled={busy} onPress={() => void download(false)} testID={`${testID}-download`} /> : null}
      {Platform.OS === "web" && !photo && canDownload ? dragUrl ? createElement("a", { href: dragUrl, download: file.filename, draggable: true, "data-testid": `${testID}-drag`, onDragStart: (event: React.DragEvent<HTMLAnchorElement>) => { event.dataTransfer.effectAllowed = "copy"; if (dragFileRef.current) event.dataTransfer.items.add(dragFileRef.current); event.dataTransfer.setData("DownloadURL", `application/pdf:${file.filename.replace(/[:/\\]/g, "_")}:${dragUrl}`); }, style: { padding: 12, border: "1px solid #888", borderRadius: 6, color: "inherit" } }, "Drag PDF or save") : <Button label="Prepare PDF to drag" variant="secondary" disabled={busy} onPress={() => void prepareDrag()} testID={`${testID}-prepare-drag`} /> : null}
    </View>
    {isPhone && downloadProgress != null ? <KitchenFileFeedback progress={downloadProgress ? `Reading file · ${downloadProgress}%` : "Opening secure file…"} testID={`${testID}-download-progress`} /> : null}
    {error ? <Text accessibilityRole="alert" style={type.bodyMuted}>{error}</Text> : null}
  </View>;
}

type PdfTransfer = Pick<KitchenOwnFileTransfer, "project_id" | "transfer_id" | "filename" | "state">;

/** Uploads attach private files; the parent explicitly saves its PDF selection. */
export function KitchenPdfFiles({ project, attachmentIds, finalId, onAdd, onSelect, disabled, selectionDisabled = false, label, testID, draftKey, fileKind = "pdf", finalProduction = false }: { finalProduction?: boolean; fileKind?: "pdf" | "photo"; project: KitchenProject; attachmentIds: string[]; finalId: string; onAdd: (id: string) => void | boolean | Promise<void | boolean>; onSelect?: (id: string) => void; disabled: boolean; selectionDisabled?: boolean; label?: string; testID: string; draftKey: string }) {
  const { policy, documentSubmission: submission, updateProject, reload, command, resetDraftValue, deletionReview } = useKitchenProject();
  const photo = fileKind === "photo";
  const restricted = !photo && project.permissions?.restricted;
  const canChoose = !restricted || !finalProduction && project.permissions?.can_choose_pdf === true;
  const quotationSection = !photo && (label === "GI" || label === "SS" || label === "Mix");
  const noun = photo ? "photo" : "PDF";
  const [picked, setPicked] = useKitchenDraft<DocumentPicker.DocumentPickerAsset | null>(`${draftKey}.picked`, null);
  const [photoQueue, setPhotoQueue] = useKitchenDraft<DocumentPicker.DocumentPickerAsset[]>(`${draftKey}.photoQueue`, []);
  const [uploadedFile, setUploadedFile] = useKitchenDraft<{ id: string; fingerprint: string } | null>(`${draftKey}.uploaded`, null);
  const previousFile = project.attachments?.find(file => file.id === project.production?.final_attachment_id);
  const initialDate = finalProduction && previousFile ? previousFile.upload_date === undefined ? kitchenApprovalDate(previousFile.uploaded_at) : previousFile.upload_date || "" : undefined;
  const [recordDate, setRecordDate] = useKitchenDraft<string | undefined>(`${draftKey}.recordDate`, initialDate);
  const currentRecordDate = useRef(recordDate);
  currentRecordDate.current = recordDate;
  const [progress, setProgress] = useState(0);
  const [receipt, setReceipt] = useState<{ scope: string; filename: string } | null>(null);
  const scopeKey = `${project.id}:${draftKey}`;
  const scope = useRef({ key: scopeKey, live: true });
  if (scope.current.key !== scopeKey) scope.current = { key: scopeKey, live: true };
  const pending = useRef(false);
  const transferRevision = useRef(0);
  const [operation, setOperation] = useState<{ scope: string; kind: "upload" | "discard" } | null>(null);
  const uploading = operation?.scope === scopeKey && operation.kind === "upload";
  const discarding = operation?.scope === scopeKey && operation.kind === "discard";
  const [transferState, setTransferState] = useState<{ scope: string; transfer: PdfTransfer } | null>(null);
  const unfinished = transferState?.scope === scopeKey ? transferState.transfer : null;
  const setUnfinished = (transfer: PdfTransfer | null) => {
    transferRevision.current += 1;
    setTransferState(transfer ? { scope: scopeKey, transfer } : null);
  };
  useEffect(() => {
    const currentScope = scope.current;
    currentScope.live = true;
    const revision = transferRevision.current;
    const controller = new AbortController();
    kitchenProjectsApi.ownTransfer(project.id, controller.signal).then(value => {
      // A status read started before begin/discard cannot restore obsolete state.
      if (currentScope.live && scope.current === currentScope && transferRevision.current === revision) {
        setTransferState(value.transfer ? { scope: currentScope.key, transfer: value.transfer } : null);
      }
    }).catch(() => { /* Starting an upload still validates the transfer state on the server. */ });
    return () => { currentScope.live = false; controller.abort(); };
  }, [project.id, scopeKey]);
  const files = (project.attachments || []).filter(file => photo ? ["image/jpeg", "image/png"].includes(file.content_type) : file.content_type === "application/pdf");
  const included = files.filter(file => attachmentIds.includes(file.id) && (!restricted || file.id === finalId));
  const pick = async () => {
    if (pending.current || submission.busy || disabled) return;
    const currentScope = scope.current;
    try {
      const result = await DocumentPicker.getDocumentAsync({ type: photo ? ["image/jpeg", "image/png"] : "application/pdf", copyToCacheDirectory: true, multiple: photo });
      if (!result.canceled && currentScope.live && scope.current === currentScope) { submission.clearFeedback(); setReceipt(null); setPicked(result.assets[0]); setPhotoQueue(photo ? result.assets.slice(1) : []); setUploadedFile(null); }
    } catch { if (currentScope.live && scope.current === currentScope) submission.setError(`The ${noun} picker could not open. Try again.`); }
  };
  const upload = async () => {
    if (!picked || !policy?.files || pending.current || submission.busy || disabled) return;
    if (!(photo ? /\.(jpe?g|png)$/i : /\.pdf$/i).test(picked.name) || !picked.size || !finalProduction && picked.size > Math.min(policy.files.max_bytes, photo ? KITCHEN_MAX_FILE_BYTES : KITCHEN_MAX_PDF_BYTES)) { submission.setError(photo ? "Choose a nonempty JPG or PNG photo up to 25 MB. The server validates its content." : (finalProduction ? "Choose a nonempty PDF. The server validates its content." : "Choose a nonempty PDF up to 10 MB (10,000,000 bytes). The server validates its content.")); return; }
    const currentScope = scope.current;
    const active = () => currentScope.live && scope.current === currentScope;
    const input = { id: project.id, uri: picked.uri, name: picked.name, size: picked.size };
    const fingerprint = JSON.stringify(input);
    let addedFileId = uploadedFile?.fingerprint === fingerprint ? uploadedFile.id : undefined;
    pending.current = true; setReceipt(null); setOperation({ scope: scopeKey, kind: "upload" }); setProgress(addedFileId ? 100 : 0);
    try {
      submission.clearFeedback();
      if (!addedFileId) {
        const uploaded = await submission.submit(input, key => uploadKitchenFile(project, picked, key,
          percent => { if (active()) setProgress(percent); },
          (transfer_id, transfer) => { if (active()) setUnfinished({ project_id: project.id, transfer_id, filename: picked.name, state: transfer?.state || "open" }); }, finalProduction), value => {
          if (!active()) return;
          const uploadedEvent = [...(value.activity || [])].reverse().find(row => row.type === "attachment.added" && row.payload?.filename === picked.name && value.attachments?.some(file => file.id === row.payload?.attachment_id));
          const file = value.attachments?.find(row => row.id === uploadedEvent?.payload?.attachment_id)
            || value.attachments?.find(row => !project.attachments?.some(previous => previous.id === row.id) && row.filename === picked.name)
            || value.attachments?.filter(row => row.filename === picked.name && row.size_bytes === picked.size).at(-1);
          updateProject(value);
          setUnfinished(null);
          addedFileId = file?.id;
          if (!file) { submission.setError(`The ${noun} uploaded, but its saved file could not be identified. Reload Kitchen and choose it again to retry.`); return; }
          setUploadedFile({ id: file.id, fingerprint });
        });
        if (!uploaded || !addedFileId || !active()) return;
      }
      setProgress(100);
      const submittedDate = currentRecordDate.current;
      if (!photo && submittedDate !== undefined) {
        const dated = await command("attachment_date", { attachment_id: addedFileId, upload_date: submittedDate || null });
        if (!dated || !active()) return;
      }
      const accepted = await onAdd(addedFileId);
      if (!active()) return;
      if (accepted === false) {
        submission.setError(`The ${noun} uploaded. Its stage entry is waiting to be saved. Retry to finish; the saved file will be reused.`);
        return;
      }
      setReceipt({ scope: scopeKey, filename: picked.name });
      setPicked(photo ? photoQueue[0] || null : null); setPhotoQueue(photoQueue.slice(1)); setUploadedFile(null); setProgress(0);
      if (!photo && currentRecordDate.current === submittedDate) resetDraftValue(`${draftKey}.recordDate`);
    } catch (failure) {
      if (active()) submission.setError(`${failure instanceof Error ? failure.message : `The ${noun} entry could not be saved.`} Your file selection has been kept.`);
    } finally { pending.current = false; if (active()) setOperation(null); }
  };
  const discard = async () => {
    if (!unfinished || pending.current || submission.busy) return;
    const currentScope = scope.current;
    const transfer = unfinished;
    pending.current = true; setOperation({ scope: scopeKey, kind: "discard" });
    try {
      await submission.submit({ project_id: transfer.project_id, transfer_id: transfer.transfer_id, discard: true },
        () => kitchenProjectsApi.cancelTransfer(transfer.project_id, transfer.transfer_id), () => {
          if (currentScope.live && scope.current === currentScope) { setUnfinished(null); submission.clearFeedback(); }
        });
    } finally { pending.current = false; if (currentScope.live && scope.current === currentScope) setOperation(null); }
  };
  const busy = submission.busy || uploading || discarding;
  const progressLabel = discarding ? `Discarding unfinished ${noun} upload…` : progress === 0 ? `Preparing ${noun}…` : progress < 95 ? `Uploading ${noun} · ${progress}%` : progress < 100 ? `Verifying and saving ${noun}…` : `Saving ${noun} entry…`;
  return <View style={[{ gap: spacing.md }, quotationSection && { borderWidth: 1, borderColor: colors.borderStrong, borderRadius: 8, padding: spacing.s16, backgroundColor: colors.surfaceSubtle }]} testID={testID}>
    {label ? <Text style={type.bodyStrong}>{label}</Text> : null}
    {!disabled && canChoose ? <Text style={type.caption}>{photo ? "JPG or PNG · Up to 25 MB per photo. Select multiple photos or add more at any time." : finalProduction ? "PDF" : "PDF · Up to 10 MB (10,000,000 bytes) per file."}</Text> : null}
    {included.map(file => <KitchenPdfFile key={file.id} project={project} file={file} photo={photo} bordered={quotationSection} editableDate selected={!photo && file.id === finalId} onSelect={photo || !onSelect ? undefined : () => onSelect(file.id)} disabled={disabled || selectionDisabled || busy} testID={`${testID}-${file.id}`} />)}
    {!photo && canChoose && project.permissions?.can_update !== false && !project.lifecycle_status ? <KitchenDateField label="PDF upload date" value={recordDate || ""} onChange={setRecordDate} defaultToToday={false} disabled={deletionReview} testID={`${testID}-upload-date`} /> : null}
    {!disabled && canChoose ? <>
      {!photo ? <KitchenFileDrop pdfOnly disabled={busy || !policy?.files} onChoose={() => void pick()} onFile={file => { submission.clearFeedback(); setReceipt(null); setPicked(file); setPhotoQueue([]); setUploadedFile(null); }} onError={submission.setError} /> : null}
      <Button label={photo ? "Choose photo" : label ? `Choose ${label} PDF` : "Choose PDF"} variant="secondary" disabled={busy || !policy?.files} onPress={pick} testID={`${testID}-pick`} />
      {picked ? <><Text style={type.body}>{picked.name}{photo && photoQueue.length ? ` · ${photoQueue.length} more selected` : ""}</Text><Button label={uploading ? progressLabel : uploadedFile ? `Retry saving ${noun} entry` : photo ? "Upload photo" : "Upload PDF"} disabled={busy || !policy?.files} loading={uploading} onPress={upload} testID={`${testID}-upload`} /></> : null}
      {!policy?.files ? <Text style={type.bodyMuted}>{photo ? "Photo" : "PDF"} upload settings are unavailable. Reload Kitchen setup before uploading.</Text> : null}
      {unfinished && (!submission.busy || discarding) ? <>
        <Text style={type.caption}>{unfinished.project_id !== project.id ? "An unfinished upload belongs to another project." : `An unfinished ${noun} upload is waiting.`}{unfinished.filename ? ` ${unfinished.filename}` : ""}</Text>
        {unfinished.state === "open" ? <Button label={discarding ? `Discarding ${noun} upload…` : unfinished.project_id !== project.id ? `Discard other project’s unfinished ${noun} upload` : `Discard unfinished ${noun} upload`} variant="secondary" disabled={busy} loading={discarding} onPress={discard} testID={`${testID}-discard`} /> : <Text style={type.caption}>{unfinished.project_id !== project.id ? "Verification has started. Open that project to retry its upload." : "Verification has started. Retry this upload to check its saved result."}</Text>}
      </> : null}
    </> : null}
    <KitchenFileFeedback progress={uploading || discarding ? progressLabel : undefined} savedFilename={!submission.error && receipt?.scope === scopeKey ? receipt.filename : undefined} testID={`${testID}-progress`} />
    <ErrorNotice error={submission.error} stale={submission.stale} onReload={reload} />
  </View>;
}
