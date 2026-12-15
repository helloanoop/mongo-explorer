import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ExplorerError, notFound, toExplorerError } from './errors.js';
import type { ExplorerService } from './explorer.service.js';

/**
 * A Node request. When a framework mounts the handler below a path, `url` is
 * the part below the mount path and `originalUrl` (set by Express) is the
 * address as the client sent it.
 */
export type ExplorerRequest = IncomingMessage & { originalUrl?: string };

/** Resolves to true when the request may proceed. May write its own response and return false. */
export type ExplorerGuard = (request: ExplorerRequest, response: ServerResponse) => Promise<boolean>;

export interface HandlerDeps {
  service: ExplorerService;
  guard?: ExplorerGuard;
  /** Directory of the built UI. */
  assetsPath: string;
  queryTimeoutMs: number;
  logError: (message: string, err: unknown) => void;
}

// The page only loads its own bundle and only calls its own API.
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function sendError(res: ServerResponse, error: ExplorerError): void {
  sendJson(res, error.status, { error: { code: error.code, message: error.message } });
}

/** Status and message of an error thrown by a guard that carries an HTTP status, as NestJS exceptions do. */
function httpExceptionOf(err: unknown): ExplorerError | undefined {
  const exception = err as { getStatus?: () => unknown; message?: unknown };
  if (typeof exception?.getStatus !== 'function') return undefined;
  const status = Number(exception.getStatus());
  if (!Number.isInteger(status) || status < 400 || status > 599) return undefined;
  return new ExplorerError(status, 'rejected', typeof exception.message === 'string' ? exception.message : 'Rejected');
}

/**
 * Builds the request handler that serves the explorer: the JSON API under
 * `api/`, the UI everywhere else. It needs nothing but Node's own request and
 * response, so it works as an Express middleware below a mount path and as
 * the listener of a plain `http` server alike. Every route is a read, so
 * anything but GET and HEAD is refused.
 */
export function createExplorerHandler(deps: HandlerDeps) {
  const { service, guard, assetsPath, queryTimeoutMs, logError } = deps;

  const routeApi = (segments: string[], query: URLSearchParams): Promise<unknown> => {
    const [resource, name, action] = segments;
    if (resource === 'storage' && segments.length === 1) return service.storage();
    if (resource === 'meta' && segments.length === 1) return service.meta();
    if (resource === 'collections' && segments.length === 1) return service.listCollections();
    if (resource === 'collections' && name && segments.length === 3) {
      if (action === 'documents') {
        return service.findDocuments(name, {
          filter: query.get('filter'),
          sort: query.get('sort'),
          skip: query.get('skip'),
          limit: query.get('limit'),
        });
      }
      if (action === 'document') return service.getDocument(name, query.get('id'));
      if (action === 'info') return service.collectionInfo(name);
      if (action === 'references') return service.references(name);
    }
    throw notFound('Unknown API route.');
  };

  const serveIndex = async (requestPath: string, rawQuery: string | undefined, res: ServerResponse): Promise<void> => {
    if (!requestPath.endsWith('/')) {
      // The page loads its assets and API by relative URL, which only works from the
      // slash-terminated address. Redirect relatively so it survives path-rewriting proxies.
      const lastSegment = requestPath.slice(requestPath.lastIndexOf('/') + 1);
      res.statusCode = 302;
      res.setHeader('Location', `./${lastSegment}/${rawQuery === undefined ? '' : `?${rawQuery}`}`);
      res.end();
      return;
    }

    // Read on every request: the file is tiny, and a rebuilt UI is picked up without a restart.
    let indexHtml: string;
    try {
      indexHtml = await readFile(join(assetsPath, 'index.html'), 'utf8');
    } catch {
      sendText(res, 503, `Mongo Explorer: the UI has not been built (no index.html in ${assetsPath}).`);
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.end(indexHtml);
  };

  const serveAsset = async (segments: string[], req: ExplorerRequest, res: ServerResponse): Promise<void> => {
    // Each segment has to be a plain file or directory name. That rules out dotfiles and, because
    // the segments are already percent-decoded, every way of spelling "..", "/" or "\" in one.
    if (segments.some((segment) => segment.startsWith('.') || /[/\\\0]/.test(segment))) {
      sendText(res, 404, 'Not found');
      return;
    }
    const file = join(assetsPath, ...segments);
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) {
      sendText(res, 404, 'Not found');
      return;
    }

    // Vite fingerprints everything under assets/, so those files never change.
    const fingerprinted = segments[0] === 'assets';
    res.statusCode = 200;
    res.setHeader('Content-Type', CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream');
    res.setHeader('Content-Length', String(info.size));
    res.setHeader('Cache-Control', fingerprinted ? 'public, max-age=31536000, immutable' : 'no-cache');
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await pipeline(createReadStream(file), res);
  };

  const handle = async (req: ExplorerRequest, res: ServerResponse): Promise<void> => {
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const url = req.url ?? '/';
    const queryStart = url.indexOf('?');
    const rawPath = queryStart === -1 ? url : url.slice(0, queryStart);
    const rawQuery = queryStart === -1 ? undefined : url.slice(queryStart + 1);

    let segments: string[];
    try {
      segments = rawPath.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      sendText(res, 400, 'Bad request');
      return;
    }
    const isApi = segments[0] === 'api';

    const reject = (error: ExplorerError) => (isApi ? sendError(res, error) : sendText(res, error.status, error.message));

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      reject(new ExplorerError(405, 'method_not_allowed', 'Mongo Explorer is read-only.'));
      return;
    }

    if (guard) {
      try {
        if (!(await guard(req, res))) {
          if (!res.headersSent) reject(new ExplorerError(403, 'forbidden', 'Forbidden'));
          return;
        }
      } catch (err) {
        if (res.headersSent) return;
        const rejection = httpExceptionOf(err);
        if (!rejection) throw err;
        reject(rejection);
        return;
      }
    }

    if (isApi) {
      try {
        sendJson(res, 200, await routeApi(segments.slice(1), new URLSearchParams(rawQuery)));
      } catch (err) {
        const error = toExplorerError(err, queryTimeoutMs);
        if (!error) throw err;
        sendError(res, error);
      }
    } else if (segments.length === 0) {
      // Below a mount path, only the address the client used tells whether it ended in a slash.
      await serveIndex((req.originalUrl ?? url).split('?')[0] ?? '', rawQuery, res);
    } else {
      await serveAsset(segments, req, res);
    }
  };

  // As a middleware it deliberately never calls next(): everything below the mount path belongs to the explorer.
  return (req: ExplorerRequest, res: ServerResponse): void => {
    handle(req, res).catch((err) => {
      logError(`${req.method} ${req.originalUrl ?? req.url} failed`, err);
      if (!res.headersSent) {
        sendError(res, new ExplorerError(500, 'internal_error', 'Something went wrong. See the server log.'));
      } else {
        // The response was already under way, so all that is left is to cut it short.
        res.destroy();
      }
    });
  };
}
