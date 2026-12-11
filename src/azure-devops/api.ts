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

import * as retry from 'async-retry';
import {Logger, logger as defaultLogger} from '../util/logger';
import {AzureDevOpsRepoCoordinates} from './repository-url';

const API_VERSION = '7.1';
const MAX_RETRY_AFTER_MS = 30_000;

export interface AzureDevOpsApiOptions {
  coordinates: AzureDevOpsRepoCoordinates;
  token: string;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Minimum backoff between retries; mainly lowered in tests. */
  retryMinTimeoutMs?: number;
}

export interface AzureDevOpsRepoInfo {
  id: string;
  /** Default branch WITHOUT the refs/heads/ prefix. */
  defaultBranch: string;
  webUrl: string;
  remoteUrl: string;
}

export class AzureDevOpsApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(method: string, path: string, status: number, body: unknown) {
    super(`Azure DevOps API ${method} ${path} failed with status ${status}`);
    this.name = 'AzureDevOpsApiError';
    this.status = status;
    this.body = body;
  }
}

class RetryableError extends Error {
  constructor(
    readonly error: AzureDevOpsApiError,
    readonly retryAfterMs?: number
  ) {
    super(error.message);
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class AzureDevOpsApi {
  readonly coordinates: AzureDevOpsRepoCoordinates;
  private readonly authorization: string;
  private readonly fetchImpl: typeof fetch;
  protected readonly logger: Logger;
  private readonly retryMinTimeoutMs: number;

  constructor(options: AzureDevOpsApiOptions) {
    this.coordinates = options.coordinates;
    this.authorization =
      'Basic ' + Buffer.from(`:${options.token}`).toString('base64');
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.logger = options.logger ?? defaultLogger;
    this.retryMinTimeoutMs = options.retryMinTimeoutMs ?? 500;
  }

  async getRepository(): Promise<AzureDevOpsRepoInfo> {
    const repo = await this.request<{
      id: string;
      defaultBranch?: string;
      webUrl: string;
      remoteUrl: string;
    }>('GET', '');
    return {
      id: repo.id,
      defaultBranch: (repo.defaultBranch ?? '').replace(/^refs\/heads\//, ''),
      webUrl: repo.webUrl,
      remoteUrl: repo.remoteUrl,
    };
  }

  protected async request<T>(
    method: string,
    path: string,
    options: {
      body?: unknown;
      query?: Record<string, string>;
      apiVersion?: string;
    } = {}
  ): Promise<T> {
    const {collectionUrl, project, repo} = this.coordinates;
    const url = new URL(
      `${collectionUrl}/${encodeURIComponent(
        project
      )}/_apis/git/repositories/${encodeURIComponent(repo)}${path}`
    );
    for (const [k, v] of Object.entries(options.query ?? {})) {
      url.searchParams.set(k, v);
    }
    url.searchParams.set('api-version', options.apiVersion ?? API_VERSION);

    const attempt = async (): Promise<T> => {
      this.logger.debug(`Azure DevOps ${method} ${path}`);
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: this.authorization,
          Accept: 'application/json',
          ...(options.body !== undefined
            ? {'Content-Type': 'application/json'}
            : {}),
        },
        body:
          options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
      const text = await response.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        // leave as text
      }
      if (response.ok) {
        return parsed as T;
      }
      const error = new AzureDevOpsApiError(
        method,
        path,
        response.status,
        parsed
      );
      if (response.status === 429 || response.status >= 500) {
        const header = Number(response.headers.get('retry-after'));
        throw new RetryableError(
          error,
          Number.isFinite(header) && header > 0
            ? Math.min(header * 1000, MAX_RETRY_AFTER_MS)
            : undefined
        );
      }
      throw error;
    };

    try {
      return await retry(
        async bail => {
          try {
            return await attempt();
          } catch (e) {
            if (e instanceof RetryableError) {
              if (e.retryAfterMs) {
                await sleep(e.retryAfterMs);
              }
              throw e;
            }
            bail(e as Error);
            return undefined as unknown as T;
          }
        },
        {retries: 3, minTimeout: this.retryMinTimeoutMs, factor: 2}
      );
    } catch (e) {
      if (e instanceof RetryableError) {
        throw e.error;
      }
      throw e;
    }
  }
}
