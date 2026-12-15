import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { distPath } from '@mongo-explorer/ui';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type CliOptions, UsageError } from '../src/args.js';
import { databaseInUri, hostsInUri, type RunningExplorer, StartError, startExplorer } from '../src/server.js';

let mongod: MongoMemoryServer;
let baseUri: string;
const running: RunningExplorer[] = [];

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  // "mongodb://127.0.0.1:port/" without a database name.
  baseUri = mongod.getUri();
  const client = await MongoClient.connect(baseUri);
  const db = client.db('shop');
  await db.collection('users').insertMany([
    { name: 'Ada', passwordHash: 'hash-1' },
    { name: 'Bruno', passwordHash: 'hash-2' },
  ]);
  await db.collection('sessions').insertOne({ token: 'secret' });
  await client.close();
});

afterEach(async () => {
  await Promise.all(running.splice(0).map((explorer) => explorer.close()));
});

afterAll(() => mongod?.stop());

async function start(overrides: Partial<CliOptions> = {}) {
  const explorer = await startExplorer({
    uri: `${baseUri}shop`,
    host: '127.0.0.1',
    port: 0,
    redactFields: [],
    includeCollections: [],
    excludeCollections: [],
    ...overrides,
  });
  running.push(explorer);
  return explorer;
}

const getJson = async (url: string) => {
  const response = await fetch(url);
  return { status: response.status, body: (await response.json()) as any };
};

describe('startExplorer', () => {
  it('serves the API of the database named in the connection string', async () => {
    const explorer = await start();
    expect(explorer).toMatchObject({ database: 'shop', exposed: false });
    expect(explorer.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    expect((await getJson(`${explorer.url}/api/meta`)).body).toMatchObject({ database: 'shop', readOnly: true });
    const { body } = await getJson(`${explorer.url}/api/collections`);
    expect(body.collections.map((c: any) => [c.name, c.count])).toEqual([
      ['sessions', 1],
      ['users', 2],
    ]);
    const users = await getJson(`${explorer.url}/api/collections/users/documents?sort=${encodeURIComponent('{"name":1}')}`);
    expect(users.body.documents.map((d: any) => d.name)).toEqual(['Ada', 'Bruno']);
    expect(users.body.documents[0]._id).toHaveProperty('$oid');
  });

  it.skipIf(!existsSync(join(distPath, 'index.html')))('serves the UI at the root', async () => {
    const explorer = await start();
    const page = await fetch(`${explorer.url}/`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<div id="root">');
    const script = /src="\.\/(assets\/[^"]+\.js)"/.exec(html)![1];
    const asset = await fetch(`${explorer.url}/${script}`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toContain('javascript');
  });

  it('takes the database from --database, which wins over the connection string', async () => {
    expect((await start({ uri: baseUri, database: 'shop' })).database).toBe('shop');
    expect((await start({ uri: `${baseUri}other`, database: 'shop' })).database).toBe('shop');
  });

  it('asks which database when none is named, and lists the candidates', async () => {
    const failure = await start({ uri: baseUri }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as Error).message).toMatch(/Which database\?/);
    expect((failure as Error).message).toMatch(/Databases on this server: .*shop/);
  });

  it('applies redaction and hidden collections', async () => {
    const explorer = await start({ redactFields: ['passwordHash'], excludeCollections: ['sessions'] });
    const text = await (await fetch(`${explorer.url}/api/collections/users/documents`)).text();
    expect(text).not.toContain('hash-');
    expect(JSON.parse(text).documents[0].passwordHash).toEqual({ $redacted: true });
    expect((await getJson(`${explorer.url}/api/collections/sessions/documents`)).status).toBe(404);
    expect((await getJson(`${explorer.url}/api/collections`)).body.collections.map((c: any) => c.name)).toEqual(['users']);
  });

  it('is read-only', async () => {
    const explorer = await start();
    expect((await fetch(`${explorer.url}/api/collections/users/documents`, { method: 'DELETE' })).status).toBe(405);
  });

  it('only answers requests addressed to this machine', async () => {
    const explorer = await start();
    const { port } = new URL(explorer.url);
    const statusFor = (host: string) =>
      new Promise<number>((resolve, reject) => {
        request({ host: '127.0.0.1', port, path: '/api/meta', headers: { Host: host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
          .on('error', reject)
          .end();
      });
    // What a DNS-rebinding page would send: a foreign name that resolves to 127.0.0.1.
    expect(await statusFor(`attacker.example:${port}`)).toBe(403);
    expect(await statusFor(`localhost:${port}`)).toBe(200);
    expect(await statusFor(`127.0.0.1:${port}`)).toBe(200);
  });

  it('explains a port that is taken', async () => {
    const first = await start();
    const { port } = new URL(first.url);
    const failure = await start({ port: Number(port) }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(StartError);
    expect((failure as Error).message).toMatch(/already in use/);
  });

  it('refuses to redact _id', async () => {
    await expect(start({ redactFields: ['_id'] })).rejects.toBeInstanceOf(UsageError);
  });
});

describe('reference inference', () => {
  // A separate database, so the collection lists the other tests assert on do not change.
  beforeAll(async () => {
    const client = await MongoClient.connect(baseUri);
    const db = client.db('refs');
    const people = await db.collection('people').insertMany([{ name: 'Ada' }, { name: 'Bruno' }, { name: 'Chidi' }]);
    const products = await db.collection('products').insertMany([{ sku: 'A' }, { sku: 'B' }]);
    const peopleIds = Object.values(people.insertedIds);
    const productIds = Object.values(products.insertedIds);
    await db.collection('orders').insertMany(
      Array.from({ length: 12 }, (_, i) => ({
        number: `ORD-${i}`,
        // Named nothing like "people", so it can only be found by probing the collections.
        buyer: peopleIds[i % peopleIds.length],
        items: [{ product: productIds[i % productIds.length], quantity: 1 }],
        // An ObjectId that resolves in no collection: not a reference.
        note: new ObjectId(),
      })),
    );
    await client.close();
  });

  const refsOf = async (overrides: Partial<CliOptions> = {}) => {
    const explorer = await start({ uri: `${baseUri}refs`, database: 'refs', ...overrides });
    const { body } = await getJson(`${explorer.url}/api/collections/orders/references`);
    return Object.fromEntries(body.references.map((reference: any) => [reference.field, reference])) as Record<string, any>;
  };

  it('infers references by name and, failing that, by probing collections', async () => {
    const byField = await refsOf();
    expect(byField['items.product']).toMatchObject({ collection: 'products', array: false, confidence: 1 });
    expect(byField['buyer']).toMatchObject({ collection: 'people', confidence: 1 });
    // A document's own _id is not a reference, and an ObjectId that resolves nowhere is not one either.
    expect(byField['_id']).toBeUndefined();
    expect(byField['note']).toBeUndefined();
  });

  it('never points a reference at a hidden collection', async () => {
    const byField = await refsOf({ excludeCollections: ['products'] });
    expect(byField['items.product']).toBeUndefined();
    expect(byField['buyer']).toMatchObject({ collection: 'people' });
    // The hidden collection cannot be browsed for references at all.
    expect((await getJson(`${(await start({ uri: `${baseUri}refs`, database: 'refs', excludeCollections: ['products'] })).url}/api/collections/products/references`)).status).toBe(404);
  });

  it('does not probe a redacted field', async () => {
    const byField = await refsOf({ redactFields: ['buyer'] });
    expect(byField['buyer']).toBeUndefined();
    expect(byField['items.product']).toMatchObject({ collection: 'products' });
  });

  it('404s for a collection that does not exist, so the cache cannot be flooded', async () => {
    const explorer = await start({ uri: `${baseUri}refs`, database: 'refs' });
    // The name is visible by the default rules but is not a real collection.
    expect((await getJson(`${explorer.url}/api/collections/ghost/references`)).status).toBe(404);
  });
});

describe('connection string helpers', () => {
  it('finds the database name', () => {
    expect(databaseInUri('mongodb://localhost:27017/shop')).toBe('shop');
    expect(databaseInUri('mongodb://user:p%40ss@a.example,b.example:27018/my%20db?replicaSet=rs0')).toBe('my db');
    expect(databaseInUri('mongodb+srv://cluster.example.net/?retryWrites=true')).toBeUndefined();
    expect(databaseInUri('mongodb://localhost')).toBeUndefined();
  });

  it('names the servers without the credentials', () => {
    expect(hostsInUri('mongodb://user:secret@a.example:27017,b.example/shop')).toBe('a.example:27017,b.example');
    expect(hostsInUri('mongodb+srv://user:secret@cluster.example.net/shop')).toBe('cluster.example.net');
    expect(hostsInUri('mongodb://localhost')).toBe('localhost');
  });
});
