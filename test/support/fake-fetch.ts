// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

export interface FakeRoute {
  method: string;
  path: RegExp;
  status?: number;
  body?: unknown | ((req: {url: URL; body: unknown}) => unknown);
}

export interface FakeCall {
  method: string;
  url: URL;
  body: unknown;
  headers: Headers;
}

export type FakeFetch = typeof fetch & {calls: FakeCall[]};

/**
 * Route-table fake for global fetch. Routes match in order on method and
 * URL pathname. `body` may be a function evaluated per call, so tests can
 * keep in-memory state.
 */
export function fakeFetch(routes: FakeRoute[]): FakeFetch {
  const calls: FakeCall[] = [];
  const impl = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' || input instanceof URL ? input : input.url
    );
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({method, url, body, headers});
    // Azure DevOps' front end rejects ':' anywhere in the path, even
    // percent-encoded: "A potentially dangerous Request.Path value was
    // detected from the client (:)."
    if (/:|%3a/i.test(url.pathname)) {
      return new Response(
        JSON.stringify({
          message:
            'A potentially dangerous Request.Path value was detected from the client (:).',
        }),
        {status: 400}
      );
    }
    const route = routes.find(
      r => r.method.toUpperCase() === method && r.path.test(url.pathname)
    );
    if (!route) {
      return new Response(
        JSON.stringify({
          message: `no fake route for ${method} ${url.pathname}`,
        }),
        {status: 599}
      );
    }
    const payload =
      typeof route.body === 'function'
        ? (route.body as (req: {url: URL; body: unknown}) => unknown)({
            url,
            body,
          })
        : route.body;
    const status = route.status ?? 200;
    if (status === 204 || status === 205 || status === 304) {
      return new Response(null, {status});
    }
    return new Response(
      payload === undefined ? null : JSON.stringify(payload),
      {
        status,
        headers: {'Content-Type': 'application/json'},
      }
    );
  };
  return Object.assign(impl, {calls}) as unknown as FakeFetch;
}
