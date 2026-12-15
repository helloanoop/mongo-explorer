import { useState } from 'react';
import type { Reference } from '../lib/api';
import { describe, type Json, preview } from '../lib/ejson';
import { Icon } from './Icon';

const LONG_TEXT = 600;
const MANY_ENTRIES = 100;

/** Opens the document a reference points at: the target collection and the `_id` as Extended JSON text. */
export type FollowReference = (collection: string, idText: string) => void;
/** Inferred references of a document, keyed by field path (`items.product`). */
export type ReferenceMap = ReadonlyMap<string, Reference>;

/** An ObjectId known to point at another collection, drawn as a link to the document it names. */
function ReferenceValue({ value, reference, onFollow }: { value: Json; reference: Reference; onFollow: FollowReference }) {
  return (
    <button
      type="button"
      className="tree-ref"
      title={`Open the matching document in ${reference.collection} · ${Math.round(reference.confidence * 100)}% of sampled values resolve`}
      onClick={() => onFollow(reference.collection, JSON.stringify(value))}
    >
      <span className="value value-objectId tree-ref-id">{describe(value).text}</span>
      <span className="tree-ref-target">→ {reference.collection}</span>
    </button>
  );
}

/** A scalar as it reads in a document: colored by type, tagged where the text alone is ambiguous. */
export function Value({ value }: { value: Json }) {
  const described = describe(value);
  const [expanded, setExpanded] = useState(false);
  const isLong = described.text.length > LONG_TEXT;
  const text = isLong && !expanded ? `${described.text.slice(0, LONG_TEXT)}…` : described.text;

  return (
    <>
      <span className={`value value-${described.kind}`} title={described.type}>
        {text}
      </span>
      {described.tag && <span className="value-tag">{described.tag}</span>}
      {isLong && (
        <button type="button" className="link-button" onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show less' : `Show all ${described.text.length.toLocaleString('en-US')} characters`}
        </button>
      )}
    </>
  );
}

/** A value squeezed onto one line for a table cell. */
export function CellValue({ value }: { value: Json | undefined }) {
  if (value === undefined) return null;
  const described = describe(value);
  const text = preview(value);
  const hint = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  return (
    <span className={`value value-${described.kind}`} title={`${hint}\n${described.type}`}>
      {text}
    </span>
  );
}

interface NodeProps {
  /** Field name, array index, or null for the root. */
  label: string | null;
  inArray: boolean;
  value: Json;
  depth: number;
  expandDepth: number;
  /** Path to this value with array indexes collapsed, so it matches an inferred reference. */
  path: string;
  references?: ReferenceMap;
  onFollow?: FollowReference;
}

function TreeNode({ label, inArray, value, depth, expandDepth, path, references, onFollow }: NodeProps) {
  const described = describe(value);
  const isContainer = described.kind === 'array' || described.kind === 'object';
  const [open, setOpen] = useState(depth < expandDepth);
  const [showAll, setShowAll] = useState(false);

  const labelNode = label !== null && (
    <span className={inArray ? 'tree-index' : 'tree-key'}>
      {label}
      <span className="tree-colon">:</span>
    </span>
  );

  if (!isContainer) {
    const reference = references?.get(path);
    return (
      <div className="tree-row">
        <span className="tree-toggle-spacer" />
        {labelNode}
        <span className="tree-value">
          {reference && onFollow && described.kind === 'objectId' ? (
            <ReferenceValue value={value} reference={reference} onFollow={onFollow} />
          ) : (
            <Value value={value} />
          )}
        </span>
      </div>
    );
  }

  const isArray = Array.isArray(value);
  const entries: Array<[string, Json]> = isArray
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value as Record<string, Json>);
  const visible = showAll ? entries : entries.slice(0, MANY_ENTRIES);

  return (
    <div className="tree-branch">
      <div className="tree-row">
        <button
          type="button"
          className="tree-toggle"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-label={open ? 'Collapse' : 'Expand'}
        >
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        </button>
        {labelNode}
        <button type="button" className="tree-summary" onClick={() => setOpen(!open)}>
          {open ? `${isArray ? 'Array' : 'Object'} · ${described.text}` : preview(value, 60)}
        </button>
      </div>
      {open && (
        <div className="tree-children">
          {visible.map(([key, item]) => (
            <TreeNode
              key={key}
              label={key}
              inArray={isArray}
              value={item}
              depth={depth + 1}
              expandDepth={expandDepth}
              // Array items keep their parent's path; object fields extend it.
              path={isArray ? path : path ? `${path}.${key}` : key}
              references={references}
              onFollow={onFollow}
            />
          ))}
          {visible.length < entries.length && (
            <button type="button" className="link-button tree-more" onClick={() => setShowAll(true)}>
              Show all {entries.length.toLocaleString('en-US')} {isArray ? 'items' : 'fields'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface JsonTreeProps {
  value: Json;
  expandDepth?: number;
  /** Inferred references, keyed by field path; when given, matching ObjectIds become links. */
  references?: ReferenceMap;
  onFollow?: FollowReference;
}

/**
 * A document as a collapsible tree. The fields of the root are always shown;
 * nested objects and arrays start expanded down to `expandDepth`.
 */
export function JsonTree({ value, expandDepth = 1, references, onFollow }: JsonTreeProps) {
  const described = describe(value);
  if (described.kind !== 'object' && described.kind !== 'array') {
    return (
      <div className="tree">
        <TreeNode label={null} inArray={false} value={value} depth={0} expandDepth={expandDepth} path="" />
      </div>
    );
  }
  const isArray = Array.isArray(value);
  const entries: Array<[string, Json]> = isArray
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value as Record<string, Json>);
  return (
    <div className="tree">
      {entries.map(([key, item]) => (
        <TreeNode
          key={key}
          label={key}
          inArray={isArray}
          value={item}
          depth={1}
          expandDepth={expandDepth + 1}
          path={isArray ? '' : key}
          references={references}
          onFollow={onFollow}
        />
      ))}
    </div>
  );
}
