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
import {PullRequest} from '../pull-request';

// Mirrors SNOOZE_LABEL in manifest.ts (not imported, to avoid a cycle).
const SNOOZE_LABEL = 'autorelease: snooze';

const API_VERSION = '7.1';
const LABELS_API_VERSION = '7.1-preview.1';
const PAGE_SIZE = 100;
const REF_PREFIX = 'refs/heads/';
const STATUS_MAP = {
  OPEN: 'active',
  CLOSED: 'abandoned',
  MERGED: 'completed',
} as const;
const MAX_RETRY_AFTER_MS = 30_000;
// The PR list endpoint truncates `description` to this many characters.
const LIST_DESCRIPTION_LIMIT = 400;

export interface AzureDevOpsApiOptions {
  coordinates: AzureDevOpsRepoCoordinates;
  token: string;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Minimum backoff between retries; mainly lowered in tests. */
  retryMinTimeoutMs?: number;
  /** Delay function; injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface AzureDevOpsRepoInfo {
  id: string;
  /** Default branch WITHOUT the refs/heads/ prefix. */
  defaultBranch: string;
  webUrl: string;
  remoteUrl: string;
}

interface RawPullRequest {
  pullRequestId: number;
  sourceRefName: string;
  targetRefName: string;
  title: string;
  description?: string;
  status?: string;
  labels?: {name: string}[];
  lastMergeCommit?: {commitId?: string};
  lastMergeSourceCommit?: {commitId?: string};
}

const stripRef = (ref: string) =>
  ref.startsWith(REF_PREFIX) ? ref.slice(REF_PREFIX.length) : ref;

function toPullRequest(raw: RawPullRequest): PullRequest {
  const completed = raw.status === 'completed';
  return {
    number: raw.pullRequestId,
    headBranchName: stripRef(raw.sourceRefName),
    baseBranchName: stripRef(raw.targetRefName),
    title: raw.title,
    body: raw.description ?? '',
    labels: (raw.labels ?? []).map(l => l.name),
    mergeCommitOid: completed ? raw.lastMergeCommit?.commitId : undefined,
    // Strategies tag `sha` on release; like GitHub, a merged PR's sha is
    // the merge commit on the target branch, not the source branch head.
    sha: completed
      ? raw.lastMergeCommit?.commitId
      : raw.lastMergeSourceCommit?.commitId,
    files: [],
  };
}

export class AzureDevOpsApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(
    method: string,
    path: string,
    status: number,
    body: unknown,
    detail?: string
  ) {
    super(
      `Azure DevOps API ${method} ${path} failed with status ${status}` +
        (detail ? `: ${detail}` : '')
    );
    this.name = 'AzureDevOpsApiError';
    this.status = status;
    this.body = body;
  }
}

function isNotEditable(e: unknown): boolean {
  return (
    e instanceof AzureDevOpsApiError &&
    e.status === 400 &&
    (e.body as {typeKey?: string} | undefined)?.typeKey ===
      'GitPullRequestNotEditableException'
  );
}

class RetryableError extends Error {
  constructor(
    readonly error: AzureDevOpsApiError,
    readonly retryAfterMs?: number
  ) {
    super(error.message);
  }
}

const defaultSleep = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

const MAX_RETRIES = 3;
// Safe to repeat even if the first attempt reached the server.
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);

function isRetryable(method: string, status: number): boolean {
  if (status === 429 || status === 503) {
    return true;
  }
  return (
    (status === 500 || status === 502 || status === 504) &&
    IDEMPOTENT_METHODS.has(method.toUpperCase())
  );
}

export class AzureDevOpsApi {
  readonly coordinates: AzureDevOpsRepoCoordinates;
  /** Repository web URL, e.g. https://dev.azure.com/org/proj/_git/repo. */
  readonly webUrl: string;
  private readonly authorization: string;
  private readonly fetchImpl: typeof fetch;
  protected readonly logger: Logger;
  private readonly retryMinTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: AzureDevOpsApiOptions) {
    this.coordinates = options.coordinates;
    const {collectionUrl, project, repo} = options.coordinates;
    this.webUrl = `${collectionUrl}/${encodeURIComponent(
      project
    )}/_git/${encodeURIComponent(repo)}`;
    this.authorization =
      'Basic ' + Buffer.from(`:${options.token}`).toString('base64');
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.logger = options.logger ?? defaultLogger;
    this.retryMinTimeoutMs = options.retryMinTimeoutMs ?? 500;
    this.sleep = options.sleep ?? defaultSleep;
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
      defaultBranch: stripRef(repo.defaultBranch ?? ''),
      webUrl: repo.webUrl,
      remoteUrl: repo.remoteUrl,
    };
  }

  async *pullRequestIterator(
    targetBranch: string,
    status: 'OPEN' | 'CLOSED' | 'MERGED' = 'OPEN',
    maxResults = Number.MAX_SAFE_INTEGER
  ): AsyncGenerator<PullRequest> {
    let skip = 0;
    let yielded = 0;
    while (yielded < maxResults) {
      const {value} = await this.request<{value: RawPullRequest[]}>(
        'GET',
        '/pullrequests',
        {
          query: {
            'searchCriteria.status': STATUS_MAP[status],
            'searchCriteria.targetRefName': `${REF_PREFIX}${targetBranch}`,
            $top: String(PAGE_SIZE),
            $skip: String(skip),
          },
        }
      );
      if (!value || value.length === 0) {
        return;
      }
      for (const raw of value) {
        // Release PR bodies carry the release notes; fetch the full text.
        const pr = toPullRequest(raw);
        yield pr.body.length >= LIST_DESCRIPTION_LIMIT
          ? {...pr, body: (await this.getPullRequest(pr.number)).body}
          : pr;
        if (++yielded >= maxResults) {
          return;
        }
      }
      skip += value.length;
    }
  }

  async getPullRequest(id: number): Promise<PullRequest> {
    return toPullRequest(
      await this.request<RawPullRequest>('GET', `/pullrequests/${id}`)
    );
  }

  async createPullRequest(input: {
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description: string;
    labels: string[];
    draft: boolean;
  }): Promise<PullRequest> {
    const created = await this.request<RawPullRequest>(
      'POST',
      '/pullrequests',
      {
        body: {
          sourceRefName: `${REF_PREFIX}${input.sourceBranch}`,
          targetRefName: `${REF_PREFIX}${input.targetBranch}`,
          title: input.title,
          description: input.description,
          isDraft: input.draft,
          labels: input.labels.map(name => ({name})),
        },
      }
    );
    // Preselect squash in the completion dialog; release-please expects
    // release PRs to be squash-merged. ADO ignores completionOptions on
    // create, so set it with a follow-up PATCH.
    await this.request('PATCH', `/pullrequests/${created.pullRequestId}`, {
      body: {completionOptions: {mergeStrategy: 'squash'}},
    });
    return toPullRequest(created);
  }

  async updatePullRequest(
    id: number,
    input: {title: string; description: string}
  ): Promise<PullRequest> {
    try {
      return toPullRequest(
        await this.request<RawPullRequest>('PATCH', `/pullrequests/${id}`, {
          body: {title: input.title, description: input.description},
        })
      );
    } catch (e) {
      if (!isNotEditable(e)) throw e;
      // GitHub lets release-please edit a closed (snoozed) release PR, and a
      // new PR follows on the next run. ADO refuses edits to abandoned PRs,
      // so open the replacement now: same branches and labels, minus snooze.
      const old = await this.request<RawPullRequest>(
        'GET',
        `/pullrequests/${id}`
      );
      if (old.status !== 'abandoned') throw e;
      // A single-PR GET carries no labels; read them from their endpoint.
      const {value: oldLabels} = await this.request<{
        value: {name: string}[];
      }>('GET', `/pullRequests/${id}/labels`, {apiVersion: LABELS_API_VERSION});
      return this.createPullRequest({
        sourceBranch: stripRef(old.sourceRefName),
        targetBranch: stripRef(old.targetRefName),
        title: input.title,
        description: input.description,
        labels: oldLabels
          .map(l => l.name)
          .filter(name => name !== SNOOZE_LABEL),
        draft: false,
      });
    }
  }

  async addLabels(id: number, labels: string[]): Promise<void> {
    for (const name of labels) {
      await this.request('POST', `/pullRequests/${id}/labels`, {
        body: {name},
        apiVersion: LABELS_API_VERSION,
      });
    }
  }

  async removeLabels(id: number, labels: string[]): Promise<void> {
    // Delete by label id: ADO rejects ':' in the request path, even
    // percent-encoded, and release-please labels all contain one.
    const {value: existing} = await this.request<{
      value: {id: string; name: string}[];
    }>('GET', `/pullRequests/${id}/labels`, {apiVersion: LABELS_API_VERSION});
    for (const name of labels) {
      const label = existing.find(
        l => l.name.toLowerCase() === name.toLowerCase()
      );
      if (!label) continue;
      try {
        await this.request(
          'DELETE',
          `/pullRequests/${id}/labels/${encodeURIComponent(label.id)}`,
          {apiVersion: LABELS_API_VERSION}
        );
      } catch (e) {
        if (!(e instanceof AzureDevOpsApiError && e.status === 404)) {
          throw e;
        }
      }
    }
  }

  /** Posts a comment thread and returns the pull request web URL. */
  async createComment(id: number, content: string): Promise<string> {
    await this.request('POST', `/pullRequests/${id}/threads`, {
      body: {
        comments: [{parentCommentId: 0, content, commentType: 1}],
        status: 1,
      },
    });
    return this.pullRequestWebUrl(id);
  }

  pullRequestWebUrl(id: number): string {
    return `${this.webUrl}/pullrequest/${id}`;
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
      let jsonOk = true;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        jsonOk = false;
      }
      if (response.ok) {
        // ADO answers a bad/expired PAT with 203 or an HTML sign-in page.
        const contentType = response.headers.get('content-type') ?? '';
        if (response.status === 203 || /text\/html/i.test(contentType)) {
          throw new AzureDevOpsApiError(
            method,
            path,
            response.status,
            undefined,
            'unexpected non-API response (check the access token)'
          );
        }
        if (!jsonOk) {
          throw new AzureDevOpsApiError(
            method,
            path,
            response.status,
            undefined,
            'response body is not valid JSON'
          );
        }
        return parsed as T;
      }
      const error = new AzureDevOpsApiError(
        method,
        path,
        response.status,
        parsed
      );
      if (isRetryable(method, response.status)) {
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

    // async-retry counts attempts; we compute the single delay ourselves
    // (Retry-After when present, else exponential backoff).
    let failures = 0;
    try {
      return await retry(
        async bail => {
          try {
            return await attempt();
          } catch (e) {
            if (e instanceof RetryableError) {
              if (failures < MAX_RETRIES) {
                await this.sleep(
                  e.retryAfterMs ?? this.retryMinTimeoutMs * 2 ** failures
                );
              }
              failures++;
              throw e;
            }
            bail(e as Error);
            return undefined as unknown as T;
          }
        },
        {
          retries: MAX_RETRIES,
          minTimeout: 0,
          maxTimeout: 0,
          factor: 1,
          randomize: false,
        }
      );
    } catch (e) {
      if (e instanceof RetryableError) {
        throw e.error;
      }
      throw e;
    }
  }
}
