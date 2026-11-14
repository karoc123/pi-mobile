import { vi } from 'vitest';

import type { ApiRoute } from '../../shared/api.js';
import { api } from './api.js';

/** Test helper: answers `api.call` per route and returns the spy for call assertions. */
export function mockApiCall(
  handler: (route: ApiRoute, input?: Record<string, unknown>) => unknown,
) {
  return vi
    .spyOn(api, 'call')
    .mockImplementation((async (route: ApiRoute, input?: Record<string, unknown>) =>
      handler(route, input)) as never);
}
