<p align="center">
  <img src="packages/ui/src/assets/mango.svg" width="96" height="96" alt="" />
</p>

<h1 align="center">Mongo Explorer</h1>

<p align="center">View MongoDB collections and documents in your browser.</p>

<p align="center">
  <img src="docs/mongo-explorer.png" width="780px" alt="Mongo Explorer showing a filtered, sorted list of orders with one document open beside it" />
</p>

Mongo Explorer lists the collections of a database, lets you filter, sort and page through their documents, and opens any document in full. It only reads; it never changes data.

There are two ways to use it: from the command line, or mounted inside a NestJS application.

## From the command line

Give `mongo-explorer` a connection string and open the address it prints.

```sh
npx @mongo-explorer/cli mongodb://localhost:27017/shop
```

```
  Database   shop on localhost:27017
  Open       http://127.0.0.1:8017
```

| Option | Default | |
| --- | --- | --- |
| `-d`, `--database` | from the connection string | Database to browse |
| `-p`, `--port` | `8017` | Port to serve on |
| `-H`, `--host` | `127.0.0.1` | Address to listen on |
| `--redact` | | Field paths to hide, comma-separated |
| `--exclude` | | Collections to hide, comma-separated |
| `--include` | | Show only these collections, comma-separated |

The connection string can also be set in the `MONGODB_URI` environment variable.

## In a NestJS application

Mount it on a route of your API, the way Swagger UI is mounted. It uses the database connection your application already has.

```ts
import { MongoExplorerModule } from '@mongo-explorer/nestjs';

const app = await NestFactory.create(AppModule);
MongoExplorerModule.setup('mongo-explorer', app);
await app.listen(3000); // http://localhost:3000/mongo-explorer
```

With no options it finds the connection registered by `MongooseModule.forRoot()`. A third argument takes options:

| Option | Default | |
| --- | --- | --- |
| `connection` | the `@nestjs/mongoose` connection | A Mongoose `Connection`, a `MongoClient` or a `Db` |
| `connectionName` | | Which `@nestjs/mongoose` connection, when there are several |
| `guard` | | A function or NestJS guard deciding who may open the explorer |
| `allowInProduction` | `false` | Mount it even when `NODE_ENV` is `production` |
| `redactFields` | | Field paths to hide |
| `excludeCollections` | | Collections to hide |
| `includeCollections` | | Show only these collections |
| `maxPageSize` | `100` | Largest page a browser may request |
| `queryTimeoutMs` | `5000` | Time limit for each database operation |

It works with NestJS 10, 11 and 12 on the Express adapter. [examples/nestjs-api](examples/nestjs-api) is a complete application with the explorer mounted.

## Storage

Open **Storage** in the sidebar or select a size on the collection list. Sort collections by size, compare their shares of the total, or select **Show bytes** for exact values.

Totals include allocated data space and indexes for visible collections with available MongoDB `$collStats` results. Uncompressed document size is shown separately. Views have no storage of their own. Collections with unavailable statistics are listed separately and excluded from totals.

## Following references

MongoDB keeps no foreign keys, but documents still point at one another: an order holds a customer's `_id`, a line item a product's. Mongo Explorer finds these links by sampling, with no configuration: when it sees a field whose ObjectIds turn up as the `_id` of another collection, it marks the field as a reference.

Open a document and any reference field becomes a link. Follow it and the document it names opens in the same panel, with a trail back to where you started, so you can walk the data the way it is actually connected. It stays read-only: the inference is a capped sample and `_id` lookups, nothing more. Redacted fields are never followed, and a reference is only ever offered to a collection you can already browse.

## Development

The packages are not published to npm yet, so for now both ways run from this repository.

```sh
npm install
npm run build
npm test

npm run cli -- mongodb://localhost:27017/shop   # the command
npm run example:db && npm run example           # the NestJS example, with its own MongoDB in Docker
npm run release                                 # asks for a version, then publishes every package
```

## Credits

The mango is the mango emoji by [OpenMoji](https://openmoji.org), used unmodified under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).

## License

[MIT](LICENSE) © Anoop M D
