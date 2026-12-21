import { useRef } from 'preact/hooks';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, type DraftAttachment } from '../hub.ts';
import { formatSize } from './common.tsx';
import { useActions, useHub } from './context.ts';
import { Icon } from './icons.tsx';

/** Adds picked, pasted or dropped files to a message box, within the per-message limits. */
export function useAttachmentPicker(files: DraftAttachment[], setFiles: (f: (old: DraftAttachment[]) => DraftAttachment[]) => void) {
  const hub = useHub();
  const actions = useActions();
  const input = useRef<HTMLInputElement>(null);
  const current = useRef(files);
  current.current = files;

  const add = async (list: File[]) => {
    for (const f of list) {
      const now = current.current;
      if (now.length >= MAX_ATTACHMENTS) {
        actions.tell(`Attach at most ${MAX_ATTACHMENTS} files to one message`);
        break;
      }
      const budget = MAX_ATTACHMENT_BYTES - now.reduce((n, a) => n + a.size, 0);
      if (f.size > budget) {
        actions.tell(`${f.name} is too large: a message can carry ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB of files`);
        continue;
      }
      try {
        const a = hub.addFile(f.name || 'pasted', f.type, new Uint8Array(await f.arrayBuffer()));
        current.current = [...current.current, a];
        setFiles((old) => [...old, a]);
      } catch (e) {
        actions.tell(`Couldn't attach the file: ${(e as Error).message}`);
      }
    }
  };

  return {
    pick: () => input.current?.click(),
    add,
    /** Takes pasted files and leaves text alone. */
    onPaste: (e: ClipboardEvent) => {
      const list = [...(e.clipboardData?.files ?? [])];
      if (!list.length) return;
      e.preventDefault();
      void add(list);
    },
    onDrop: (e: DragEvent) => {
      const list = [...(e.dataTransfer?.files ?? [])];
      if (!list.length) return;
      e.preventDefault();
      void add(list);
    },
    fileInput: (
      <input
        ref={input}
        type="file"
        multiple
        hidden
        data-testid="file-input"
        onChange={(e) => {
          const list = [...(e.currentTarget.files ?? [])];
          e.currentTarget.value = '';
          void add(list);
        }}
      />
    ),
  };
}

export function FileIcon({ mimeType }: { mimeType: string }) {
  return <Icon name={mimeType.startsWith('image/') ? 'image' : 'file'} size={18} />;
}

/** The files waiting to go with the message, each with a button to take it off. */
export function DraftAttachmentRow({ files, onRemove }: { files: DraftAttachment[]; onRemove: (f: DraftAttachment) => void }) {
  if (!files.length) return null;
  return (
    <div class="chips">
      {files.map((f) => (
        <span class="chip" data-testid="draft-attachment" key={f.id}>
          <FileIcon mimeType={f.mimeType} />
          <span class="chip-text">
            {f.name} · {formatSize(f.size)}
          </span>
          <button type="button" class="chip-remove" aria-label={`Remove ${f.name}`} onClick={() => onRemove(f)}>
            <Icon name="close" size={16} />
          </button>
        </span>
      ))}
    </div>
  );
}
