import { Fragment, useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { describe, type JsonObject, toClipboardJson } from '../lib/ejson';
import { useAsync } from '../lib/useAsync';
import { CopyButton } from './CopyButton';
import { Icon } from './Icon';
import { ErrorNotice, Notice } from './Notice';
import { JsonTree } from './Value';

interface DocumentDrawerProps {
  collection: string;
  /** `_id` as Extended JSON text; null for a document without one, which cannot be linked to. */
  id: string | null;
  /** The document when the current page already holds it. */
  loaded: JsonObject | undefined;
  onClose: () => void;
}

/** One step of the walk: a document addressed by its collection and `_id`. */
interface Frame {
  collection: string;
  id: string | null;
}

/** One document in full, beside the result list. Following a reference walks to the next, with a trail back. */
export function DocumentDrawer({ collection, id, loaded, onClose }: DocumentDrawerProps) {
  // The walk starts at the document the list opened; a new entry point resets it.
  const [stack, setStack] = useState<Frame[]>([{ collection, id }]);
  useEffect(() => setStack([{ collection, id }]), [collection, id]);

  const depth = stack.length - 1;
  const frame = stack[depth]!;
  const atRoot = depth === 0;

  // Only the entry document may already be on the page; every document walked to is fetched.
  const useLoaded = atRoot && (loaded !== undefined || frame.id === null);
  const fetched = useAsync(
    async (signal) => (useLoaded || frame.id === null ? undefined : (await api.document(frame.collection, frame.id, signal)).document),
    useLoaded ? 'loaded' : `${depth}:${frame.collection}:${frame.id}`,
  );
  const document = atRoot ? (loaded ?? fetched.data) : fetched.data;

  // References of the collection this frame shows; links are a bonus, so a failure just omits them.
  const references = useAsync(async (signal) => (await api.references(frame.collection, signal)).references, `references:${frame.collection}`);
  const referenceMap = new Map((references.data ?? []).map((reference) => [reference.field, reference]));

  const follow = useCallback((targetCollection: string, idText: string) => {
    setStack((current) => [...current, { collection: targetCollection, id: idText }]);
  }, []);
  const popTo = useCallback((index: number) => setStack((current) => current.slice(0, index + 1)), []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Escape steps back along the trail, and closes the drawer at its start.
      setStack((current) => {
        if (current.length > 1) return current.slice(0, -1);
        onClose();
        return current;
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const idText = document && '_id' in document ? describe(document._id!).compact : null;

  return (
    <aside className="drawer" role="dialog" aria-label="Document">
      <header className="drawer-header">
        <div className="drawer-title">
          {atRoot ? (
            <span className="drawer-eyebrow">Document</span>
          ) : (
            <nav className="drawer-trail" aria-label="Reference path">
              {stack.map((step, index) => (
                <Fragment key={index}>
                  {index > 0 && <span className="drawer-trail-sep" aria-hidden="true">›</span>}
                  {index === depth ? (
                    <span className="drawer-trail-current">{step.collection}</span>
                  ) : (
                    <button type="button" className="drawer-trail-link" onClick={() => popTo(index)}>
                      {step.collection}
                    </button>
                  )}
                </Fragment>
              ))}
            </nav>
          )}
          {idText && <span className="drawer-id">{idText}</span>}
        </div>
        <button type="button" className="icon-button" onClick={onClose} title="Close (Esc)" aria-label="Close">
          <Icon name="close" />
        </button>
      </header>

      {document && (
        <div className="drawer-actions">
          <CopyButton label="Copy JSON" text={() => toClipboardJson(document)} />
          {atRoot && id !== null && <CopyButton label="Copy link" icon="link" text={() => window.location.href} />}
        </div>
      )}

      <div className="drawer-body">
        {document ? (
          <JsonTree value={document} expandDepth={2} references={referenceMap} onFollow={follow} />
        ) : fetched.error ? (
          <ErrorNotice error={fetched.error} onRetry={fetched.reload} />
        ) : (
          <Notice title="Loading document…" />
        )}
      </div>
    </aside>
  );
}
