import type { JsonObject } from './ejson';

export interface Meta {
  database: string;
  readOnly: boolean;
  limits: { maxPageSize: number; defaultPageSize: number };
}

export interface CollectionSize {
  data: number;
  allocated: number;
  indexes: number;
  total: number;
}

export interface StorageReport {
  collections: { name: string; size: CollectionSize | null }[];
}

export interface CollectionSummary {
  size?: CollectionSize | null;
  name: string;
  type: 'collection' | 'view' | 'timeseries' | (string & {});
  /** Estimated; null when the server cannot tell cheaply. */
  count: number | null;
}

export interface DocumentsPage {
  documents: JsonObject[];
  /** Null when counting the matches ran out of time. */
  total: number | null;
  skip: number;
  limit: number;
}

export interface IndexInfo {
  name: string;
  key: Record<string, number | string>;
  unique?: boolean;
  sparse?: boolean;
  hidden?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: JsonObject;
  [option: string]: unknown;
}

export interface CollectionInfo {
  name: string;
  type: string;
  stats: { count: number; size: number; avgObjSize: number; storageSize: number; totalIndexSize: number } | null;
  indexes: IndexInfo[];
}

/** An inferred link from a field to the collection its ObjectIds resolve in. */
export interface Reference {
  /** Dot path of the field, array indexes collapsed: `items.product`. */
  field: string;
  collection: string;
  /** Share of sampled values that resolve, 0 to 1. */
  confidence: number;
  array: boolean;
}

export interface DocumentsQuery {
  /** Extended JSON text. */
  filter?: string;
  /** JSON text. */
  sort?: string;
  skip: number;
  limit: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// Resolved against the page address, so the UI works below any mount path.
const apiUrl = (path: string) => new URL(`api/${path}`, document.baseURI);

async function get<T>(path: string, params: Record<string, string | undefined>, signal?: AbortSignal): Promise<T> {
  const url = apiUrl(path);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }

  let response: Response;
  try {
    response = await fetch(url, { signal, headers: { Accept: 'application/json' } });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiError(0, 'network', 'Could not reach the server.');
  }

  const body = (await response.json().catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined;
  if (!response.ok) {
    throw new ApiError(
      response.status,
      body?.error?.code ?? 'error',
      body?.error?.message ?? `The server answered with status ${response.status}.`,
    );
  }
  return body as T;
}

const collectionPath = (name: string, action: string) => `collections/${encodeURIComponent(name)}/${action}`;

export const api = {
  storage: (signal?: AbortSignal) => get<StorageReport>('storage', {}, signal),

  meta: (signal?: AbortSignal) => get<Meta>('meta', {}, signal),

  collections: (signal?: AbortSignal) => get<{ collections: CollectionSummary[] }>('collections', {}, signal),

  documents: (collection: string, query: DocumentsQuery, signal?: AbortSignal) =>
    get<DocumentsPage>(
      collectionPath(collection, 'documents'),
      { filter: query.filter, sort: query.sort, skip: String(query.skip), limit: String(query.limit) },
      signal,
    ),

  document: (collection: string, id: string, signal?: AbortSignal) =>
    get<{ document: JsonObject }>(collectionPath(collection, 'document'), { id }, signal),

  info: (collection: string, signal?: AbortSignal) => get<CollectionInfo>(collectionPath(collection, 'info'), {}, signal),

  references: (collection: string, signal?: AbortSignal) =>
    get<{ references: Reference[] }>(collectionPath(collection, 'references'), {}, signal),
};
