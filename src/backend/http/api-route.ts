import type express from 'express';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';

import {
  apiInputSchemas,
  type ApiInput,
  type ApiResponse,
  type ApiRoute,
} from '../../shared/api.js';
import { HttpError } from '../utils/http-error.js';

export type ApiHandler<R extends ApiRoute> = (
  input: ApiInput<R>,
  request: express.Request,
  response: express.Response,
) => Promise<ApiResponse<R> | void> | ApiResponse<R> | void;

const schemas: Partial<Record<ApiRoute, TSchema>> = apiInputSchemas;

/**
 * Registers one JSON route from the shared API table. Input is validated against the
 * route's schema (query for GET/DELETE, body otherwise); a handler that returns nothing
 * answers `{ ok: true }` unless it already wrote the response itself.
 */
export function registerApiRoute<R extends ApiRoute>(
  app: express.Express,
  route: R,
  handler: ApiHandler<R>,
) {
  const [method, path] = route.split(' ') as ['GET' | 'POST' | 'DELETE', string];

  app[method === 'GET' ? 'get' : method === 'POST' ? 'post' : 'delete'](
    path,
    async (request, response) => {
      const result = await handler(parseRouteInput(route, request), request, response);
      if (!response.headersSent) {
        response.json(result ?? { ok: true });
      }
    },
  );
}

/** Validated input of an API route: the JSON body for POST, the query string otherwise. */
export function parseRouteInput<R extends ApiRoute>(route: R, request: express.Request) {
  const schema = schemas[route];
  if (!schema) {
    return undefined as ApiInput<R>;
  }
  const value = route.startsWith('POST ')
    ? (request.body ?? {})
    : Value.Convert(schema, { ...request.query });
  return parseInput(schema, value) as ApiInput<R>;
}

function parseInput(schema: TSchema, value: unknown) {
  if (Value.Check(schema, value)) {
    return value;
  }

  const [first] = Value.Errors(schema, value);
  const where = first?.instancePath ? `${first.instancePath} ` : '';
  throw new HttpError(
    400,
    'bad_request',
    `Invalid request: ${where}${first?.message ?? ''}`.trim(),
  );
}
