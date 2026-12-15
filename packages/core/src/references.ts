import type { DbLike } from './database.js';
import { isPlainObject, touchesRedactedPath } from './redact.js';

/**
 * An inferred link between collections. MongoDB records no foreign keys, so
 * these are discovered from the data: a field whose values are ObjectIds that
 * turn up as the `_id` of another collection is almost certainly a reference.
 */
export interface Reference {
  /** Dot path of the field, with array indexes collapsed: `items.product`. */
  field: string;
  /** Collection whose documents its values point at. */
  collection: string;
  /** Share of the sampled values that resolve to an `_id` there, 0 to 1. */
  confidence: number;
  /** True when the field holds an array of references rather than a single one. */
  array: boolean;
}

/** Documents read to infer one collection's references. Enough to be representative, few enough to stay cheap. */
const SAMPLE_SIZE = 200;
/** Distinct values kept per field: the existence check needs a sample, not every id. */
const MAX_VALUES_PER_FIELD = 60;
/** A field is a reference only when at least this share of its values resolve. */
const MIN_CONFIDENCE = 0.6;

const isObjectId = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && (value as { _bsontype?: unknown })._bsontype === 'ObjectId';

interface Candidate {
  /** Deduplicated by hex string; the value is the ObjectId itself, for the `$in` lookup. */
  values: Map<string, unknown>;
  array: boolean;
}

/** Walks one document, recording every field path whose value is an ObjectId (or an array of them). */
function collect(node: unknown, path: string, inArray: boolean, found: Map<string, Candidate>, redactPaths: readonly string[]): void {
  if (Array.isArray(node)) {
    // The elements share the field's path: `tags.0` and `tags.1` are both just `tags`.
    for (const item of node) collect(item, path, true, found, redactPaths);
    return;
  }
  if (isObjectId(node)) {
    // A document's own _id is not a reference, and a redacted field must never be probed.
    if (path === '' || path === '_id' || touchesRedactedPath(path, redactPaths)) return;
    let candidate = found.get(path);
    if (!candidate) found.set(path, (candidate = { values: new Map(), array: false }));
    if (inArray) candidate.array = true;
    if (candidate.values.size < MAX_VALUES_PER_FIELD) candidate.values.set(String(node), node);
    return;
  }
  // An object nested in an array still holds single-valued fields, so its keys start fresh.
  if (isPlainObject(node)) {
    for (const [key, value] of Object.entries(node)) {
      collect(value, path ? `${path}.${key}` : key, false, found, redactPaths);
    }
  }
}

/** Collection names a field might point at, judged by its name alone, most likely first. */
function namedGuesses(path: string, collections: readonly string[]): string[] {
  const field = (path.split('.').pop() ?? '').toLowerCase();
  const base = field.replace(/(_id|id|ref|_ref)$/i, '').replace(/_$/, '');
  // `customer`/`customerId` → customer, customers; `category` → category, categories.
  const stems = new Set([field, base, `${base}s`, `${base}es`, base.replace(/y$/, 'ies'), base.replace(/s$/, '')].filter(Boolean));
  return collections.filter((name) => stems.has(name.toLowerCase()));
}

/** How many of `values` exist as an `_id` in `collection`, as a share of the values tried. */
async function resolveRate(db: DbLike, collection: string, values: unknown[], maxTimeMS: number): Promise<number> {
  const found = await db
    .collection(collection)
    .find({ _id: { $in: values } }, { projection: { _id: 1 }, limit: values.length, maxTimeMS, promoteValues: false })
    .toArray();
  const distinct = new Set(found.map((document) => String(document._id)));
  return values.length === 0 ? 0 : distinct.size / values.length;
}

/** The collection a field most likely points at, or null when nothing resolves well enough. */
async function bestTarget(
  db: DbLike,
  path: string,
  values: unknown[],
  collections: readonly string[],
  maxTimeMS: number,
): Promise<{ collection: string; confidence: number } | null> {
  // Named guesses first; a well-named field usually resolves without probing the rest.
  const named = namedGuesses(path, collections);
  const order = [...named, ...collections.filter((name) => !named.includes(name))];

  let bestName = '';
  let bestConfidence = 0;
  for (let index = 0; index < order.length; index++) {
    // The full probe past the named guesses is only worth its cost when none of them resolved.
    if (index === named.length && bestConfidence >= MIN_CONFIDENCE) break;
    let confidence: number;
    try {
      confidence = await resolveRate(db, order[index]!, values, maxTimeMS);
    } catch {
      // A target that cannot be queried (an odd view, a permission) simply loses the vote.
      continue;
    }
    if (confidence > bestConfidence) {
      bestConfidence = confidence;
      bestName = order[index]!;
    }
  }

  return bestConfidence >= MIN_CONFIDENCE ? { collection: bestName, confidence: bestConfidence } : null;
}

/**
 * Infers the references out of `collection` by sampling its documents and
 * checking whether the ObjectIds they hold exist in other collections. Purely
 * read: a capped sample and `_id` lookups, which every collection indexes.
 * Best-effort, so a collection that cannot be sampled yields no references
 * rather than an error.
 */
export async function inferReferences(
  db: DbLike,
  collection: string,
  targets: readonly string[],
  redactPaths: readonly string[],
  maxTimeMS: number,
): Promise<Reference[]> {
  let sample: any[];
  try {
    sample = await db
      .collection(collection)
      .find({}, { limit: SAMPLE_SIZE, maxTimeMS, promoteValues: false })
      .toArray();
  } catch {
    return [];
  }

  const candidates = new Map<string, Candidate>();
  for (const document of sample) collect(document, '', false, candidates, redactPaths);

  const references: Reference[] = [];
  for (const [field, candidate] of candidates) {
    const values = [...candidate.values.values()];
    const target = await bestTarget(db, field, values, targets, maxTimeMS);
    if (target) references.push({ field, collection: target.collection, confidence: target.confidence, array: candidate.array });
  }
  return references.sort((a, b) => a.field.localeCompare(b.field));
}
