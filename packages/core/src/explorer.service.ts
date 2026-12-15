import type { CollectionLike, DatabaseResolver, DbLike } from './database.js';
import { badRequest, isTimeoutError, notFound } from './errors.js';
import { DEFAULT_PAGE_SIZE } from './defaults.js';
import { type BsonLike, parseFilter, parsePage, parseSort } from './query.js';
import { redactDocument } from './redact.js';
import { inferReferences, type Reference } from './references.js';

export interface ExplorerSettings {
  includeCollections: ReadonlyArray<string | RegExp>;
  excludeCollections: ReadonlyArray<string | RegExp>;
  redactPaths: readonly string[];
  maxPageSize: number;
  queryTimeoutMs: number;
}

export interface CollectionSummary {
  name: string;
  /** `collection`, `view` or `timeseries`. */
  type: string;
  /** Estimated number of documents; null when the server cannot tell cheaply (views). */
  count: number | null;
}

export interface DocumentQuery {
  filter?: string | null;
  sort?: string | null;
  skip?: string | null;
  limit?: string | null;
}

export interface StorageStats {
  count: number;
  /** Uncompressed size of all documents, in bytes. */
  size: number;
  avgObjSize: number;
  storageSize: number;
  totalIndexSize: number;
}

function matches(matcher: string | RegExp, name: string): boolean {
  if (typeof matcher === 'string') return matcher === name;
  // A global or sticky RegExp remembers where its last match ended.
  matcher.lastIndex = 0;
  return matcher.test(name);
}

/**
 * Everything the explorer does against MongoDB, all of it read-only.
 */
export class ExplorerService {
  /** Inferred references per collection; the inference is the same for the life of the connection. */
  private readonly referenceCache = new Map<string, Promise<{ references: Reference[] }>>();

  constructor(
    private readonly database: DatabaseResolver,
    private readonly settings: ExplorerSettings,
  ) {}

  async meta() {
    const { db } = await this.database();
    return {
      database: db.databaseName,
      readOnly: true,
      limits: {
        maxPageSize: this.settings.maxPageSize,
        defaultPageSize: Math.min(DEFAULT_PAGE_SIZE, this.settings.maxPageSize),
      },
    };
  }

  private async visibleCollections(db: DbLike): Promise<{ name: string; type: string }[]> {
    const entries = await db.listCollections({}, { nameOnly: true, maxTimeMS: this.settings.queryTimeoutMs }).toArray();

    return entries
      .filter((entry) => this.isVisible(entry.name))
      .map(({ name, type }) => ({ name, type: type ?? 'collection' }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async storage() {
    const { db } = await this.database();
    const entries = await this.visibleCollections(db);
    const stored = entries.filter(({ type }) => type !== 'view');
    const collections = [];
    // Limit concurrent $collStats requests on databases with many collections.
    const batchSize = 8;
    for (let i = 0; i < stored.length; i += batchSize) {
      const batch = await Promise.all(
        stored.slice(i, i + batchSize).map(async ({ name }) => {
          const stats = await this.storageStats(db.collection(name));
          if (!stats) return { name, size: null };
          const { size, storageSize, totalIndexSize } = stats;
          return {
            name,
            size: { data: size, allocated: storageSize, indexes: totalIndexSize, total: storageSize + totalIndexSize },
          };
        }),
      );
      collections.push(...batch);
    }
    return { collections };
  }

  async listCollections(): Promise<{ collections: CollectionSummary[] }> {
    const { db } = await this.database();
    const visible = await this.visibleCollections(db);
    const collections = await Promise.all(
      visible.map(async ({ name, type }) => ({
        name,
        type,
        count: type === 'view' ? null : await this.estimateCount(db, name),
      })),
    );
    return { collections };
  }

  async findDocuments(name: string, query: DocumentQuery) {
    const { db, bson } = await this.database();
    this.assertVisible(name);

    const { redactPaths, maxPageSize, queryTimeoutMs } = this.settings;
    const filter = parseFilter(query.filter, bson, redactPaths);
    const sort = parseSort(query.sort, redactPaths);
    const { skip, limit } = parsePage(query.skip, query.limit, maxPageSize);

    const collection = db.collection(name);
    const [documents, total] = await Promise.all([
      collection
        // promoteValues: false keeps Int32, Double and Long apart instead of folding them into JS numbers.
        .find(filter, { sort, skip, limit, maxTimeMS: queryTimeoutMs, promoteValues: false })
        .toArray(),
      this.countMatching(collection, filter),
    ]);

    return {
      documents: documents.map((document) => this.present(document, bson)),
      total,
      skip,
      limit,
    };
  }

  async getDocument(name: string, idText: string | null | undefined) {
    const { db, bson } = await this.database();
    this.assertVisible(name);
    if (!idText) throw badRequest('"id" is required.');

    let id: unknown;
    try {
      id = bson.EJSON.parse(idText, { relaxed: false });
    } catch {
      throw badRequest('"id" must be the document _id as Extended JSON.');
    }

    const document = await db
      .collection(name)
      // $eq makes sure an object-valued id is compared literally and never read as operators.
      .findOne({ _id: { $eq: id } }, { maxTimeMS: this.settings.queryTimeoutMs, promoteValues: false });
    if (!document) throw notFound('No document with this _id.');

    return { document: this.present(document, bson) };
  }

  async collectionInfo(name: string) {
    const { db, bson } = await this.database();
    this.assertVisible(name);

    const { queryTimeoutMs } = this.settings;
    const [entry] = await db.listCollections({ name }, { nameOnly: true, maxTimeMS: queryTimeoutMs }).toArray();
    if (!entry) throw notFound(`Collection "${name}" does not exist.`);

    const type: string = entry.type ?? 'collection';
    const collection = db.collection(name);
    let indexes: any[] = [];
    let stats: StorageStats | null = null;
    // Views have neither indexes nor storage statistics of their own.
    if (type !== 'view') {
      [indexes, stats] = await Promise.all([
        collection.indexes({ maxTimeMS: queryTimeoutMs }),
        this.storageStats(collection),
      ]);
    }

    return {
      name,
      type,
      stats,
      indexes: indexes.map((index) => bson.EJSON.serialize(index, { relaxed: true })),
    };
  }

  /**
   * The references out of a collection, inferred from its data and cached.
   * Only visible collections are offered as targets, so a reference never
   * points at a hidden one.
   */
  async references(name: string): Promise<{ references: Reference[] }> {
    this.assertVisible(name);
    const cached = this.referenceCache.get(name);
    if (cached) return cached;

    const { db } = await this.database();
    const visible = await this.visibleCollections(db);
    // Only real collections are inferred and cached; otherwise a flood of unknown
    // names, each visible by default, would fill the cache without bound.
    if (!visible.some((collection) => collection.name === name)) throw notFound(`Collection "${name}" does not exist.`);
    // Another request may have populated the cache while this one was listing.
    const existing = this.referenceCache.get(name);
    if (existing) return existing;

    const targets = visible.filter(({ type }) => type !== 'view').map((collection) => collection.name);
    const pending = inferReferences(db, name, targets, this.settings.redactPaths, this.settings.queryTimeoutMs)
      .then((references) => ({ references }))
      .catch((err) => {
        // A transient failure should not poison the cache; let the next request retry.
        this.referenceCache.delete(name);
        throw err;
      });
    this.referenceCache.set(name, pending);
    return pending;
  }

  private isVisible(name: string): boolean {
    const { includeCollections, excludeCollections } = this.settings;
    if (includeCollections.length > 0) {
      if (!includeCollections.some((matcher) => matches(matcher, name))) return false;
    } else if (name.startsWith('system.')) {
      return false;
    }
    return !excludeCollections.some((matcher) => matches(matcher, name));
  }

  private assertVisible(name: string): void {
    // Hidden collections answer exactly like missing ones.
    if (!this.isVisible(name)) throw notFound(`Collection "${name}" does not exist.`);
  }

  private present(document: unknown, bson: BsonLike) {
    // Canonical Extended JSON keeps every BSON type distinguishable in the browser.
    return bson.EJSON.serialize(redactDocument(document, this.settings.redactPaths), { relaxed: false });
  }

  private async estimateCount(db: DbLike, name: string): Promise<number | null> {
    try {
      return await db.collection(name).estimatedDocumentCount({ maxTimeMS: this.settings.queryTimeoutMs });
    } catch {
      return null;
    }
  }

  /** Total number of matches, or null when counting them does not finish within the time limit. */
  private async countMatching(collection: CollectionLike, filter: Record<string, unknown>): Promise<number | null> {
    const maxTimeMS = this.settings.queryTimeoutMs;
    if (Object.keys(filter).length === 0) {
      try {
        return await collection.estimatedDocumentCount({ maxTimeMS });
      } catch {
        // Not supported on views; count the long way.
      }
    }
    try {
      return await collection.countDocuments(filter, { maxTimeMS });
    } catch (err) {
      if (isTimeoutError(err)) return null;
      throw err;
    }
  }

  private async storageStats(collection: CollectionLike): Promise<StorageStats | null> {
    let shards: any[];
    try {
      shards = await collection
        .aggregate([{ $collStats: { storageStats: {} } }], { maxTimeMS: this.settings.queryTimeoutMs })
        .toArray();
    } catch {
      return null;
    }
    if (
      !shards.length ||
      shards.some(
        ({ storageStats }) =>
          storageStats?.storageSize == null || storageStats.totalIndexSize == null || storageStats.size == null,
      )
    )
      return null;

    // A sharded collection reports one entry per shard.
    const sum = (field: string) => shards.reduce((total, shard) => total + Number(shard.storageStats?.[field] ?? 0), 0);
    const count = sum('count');
    const size = sum('size');
    return {
      count,
      size,
      avgObjSize: count > 0 ? Math.round(size / count) : 0,
      storageSize: sum('storageSize'),
      totalIndexSize: sum('totalIndexSize'),
    };
  }
}
