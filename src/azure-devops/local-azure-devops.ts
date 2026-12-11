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

import {
  Scm,
  ScmRelease,
  ScmTag,
  ScmCommitIteratorOptions,
  ScmReleaseIteratorOptions,
  ScmTagIteratorOptions,
  ScmCreatePullRequestOptions,
  ScmUpdatePullRequestOptions,
  ScmReleaseOptions,
  ScmChangeSet,
} from '../scm';
import {ConfigurationError, DuplicateReleaseError} from '../errors';
import {RequestError} from '@octokit/request-error';
import {signoffCommitMessage} from '../util/signoff-commit-message';
import {Repository} from '../repository';
import {Commit} from '../commit';
import {PullRequest} from '../pull-request';
import {ReleasePullRequest} from '../release-pull-request';
import {Update} from '../update';
import {Release} from '../release';
import {
  GitHubFileContents,
  DEFAULT_FILE_MODE,
} from '@google-automations/git-file-utils';
import {Logger, logger as defaultLogger} from '../util/logger';
import {LocalGitRepository} from '../local-git-repository';
import {AzureDevOpsApi} from './api';
import {
  AzureDevOpsRepoCoordinates,
  parseAzureDevOpsRepoUrl,
} from './repository-url';
import {parseAzureDevOpsMergeSubject} from './merge-subject';

export interface LocalAzureDevOpsCreateOptions {
  repoUrl: string;
  token: string;
  defaultBranch?: string;
  localRepoPath?: string;
  cloneDepth?: number;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Tests only: clone from this (file://) origin instead of the ADO remote. */
  cloneUrlOverride?: string;
}

/**
 * Git env vars carrying an Authorization extraheader, scoped to the Azure
 * DevOps collection URL (git matches `http.<url>.*` by prefix). Passed via
 * env (not argv) so the token never shows up in process listings or logs.
 */
export function gitAuthEnv(
  token: string,
  collectionUrl: string,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const basic = Buffer.from(`:${token}`).toString('base64');
  // Append after any config entries the environment already defines.
  const parsed = parseInt(baseEnv.GIT_CONFIG_COUNT ?? '0', 10);
  const n = Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
  return {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: `http.${collectionUrl}/.extraheader`,
    [`GIT_CONFIG_VALUE_${n}`]: `AUTHORIZATION: basic ${basic}`,
  };
}

/**
 * Scm implementation for Azure DevOps: reads run against a local git clone,
 * pull request operations go through the Azure DevOps REST API.
 */
export class LocalAzureDevOps implements Scm {
  readonly repository: Repository;
  readonly maxPullRequestBodySize = 4000;
  readonly webUrl: string;
  readonly coordinates: AzureDevOpsRepoCoordinates;
  private readonly api: AzureDevOpsApi;
  private readonly git: LocalGitRepository;
  private readonly logger: Logger;

  constructor(
    repository: Repository,
    api: AzureDevOpsApi,
    git: LocalGitRepository,
    options?: {logger?: Logger}
  ) {
    this.repository = repository;
    this.api = api;
    this.git = git;
    this.webUrl = api.webUrl;
    this.coordinates = api.coordinates;
    this.logger = options?.logger ?? defaultLogger;
  }

  static async create(
    options: LocalAzureDevOpsCreateOptions
  ): Promise<LocalAzureDevOps> {
    const logger = options.logger ?? defaultLogger;
    const coordinates = parseAzureDevOpsRepoUrl(options.repoUrl);
    const api = new AzureDevOpsApi({
      coordinates,
      token: options.token,
      fetch: options.fetch,
      logger,
    });
    const info = await api.getRepository();
    const defaultBranch = options.defaultBranch ?? info.defaultBranch;
    if (!defaultBranch) {
      throw new ConfigurationError(
        'repository has no default branch (empty repository?); pass defaultBranch explicitly',
        'core',
        `${coordinates.project}/${coordinates.repo}`
      );
    }
    // An existing checkout (e.g. pipeline persistCredentials) already carries
    // an Authorization extraheader; a second one makes ADO answer 400.
    const git = await LocalGitRepository.clone({
      url: options.cloneUrlOverride ?? info.remoteUrl,
      defaultBranch,
      localRepoPath: options.localRepoPath,
      cloneDepth: options.cloneDepth,
      // Scope auth to the collection of the URL git actually talks to.
      env: options.localRepoPath
        ? undefined
        : gitAuthEnv(
            options.token,
            parseAzureDevOpsRepoUrl(info.remoteUrl).collectionUrl
          ),
      logger,
    });
    return new LocalAzureDevOps(
      {owner: coordinates.project, repo: coordinates.repo, defaultBranch},
      api,
      git,
      {logger}
    );
  }

  async getFileContents(path: string): Promise<GitHubFileContents> {
    return this.getFileContentsOnBranch(path, this.repository.defaultBranch);
  }

  async getFileContentsOnBranch(
    path: string,
    branch: string
  ): Promise<GitHubFileContents> {
    return this.git.getFileContentsOnBranch(path, branch);
  }

  async getFileJson<T>(path: string, branch: string): Promise<T> {
    const content = await this.getFileContentsOnBranch(path, branch);
    return JSON.parse(content.parsedContent);
  }

  async findFilesByFilename(
    filename: string,
    prefix?: string
  ): Promise<string[]> {
    return this.findFilesByFilenameAndRef(
      filename,
      this.repository.defaultBranch,
      prefix
    );
  }

  async findFilesByFilenameAndRef(
    filename: string,
    ref: string,
    prefix?: string
  ): Promise<string[]> {
    return this.git.findFilesByFilenameAndRef(filename, ref, prefix);
  }

  async findFilesByGlob(glob: string, prefix?: string): Promise<string[]> {
    return this.findFilesByGlobAndRef(
      glob,
      this.repository.defaultBranch,
      prefix
    );
  }

  async findFilesByGlobAndRef(
    glob: string,
    ref: string,
    prefix?: string
  ): Promise<string[]> {
    return this.git.findFilesByGlobAndRef(glob, ref, prefix);
  }

  async findFilesByExtension(
    extension: string,
    prefix?: string
  ): Promise<string[]> {
    return this.findFilesByExtensionAndRef(
      extension,
      this.repository.defaultBranch,
      prefix
    );
  }

  async findFilesByExtensionAndRef(
    extension: string,
    ref: string,
    prefix?: string
  ): Promise<string[]> {
    return this.git.findFilesByExtensionAndRef(extension, ref, prefix);
  }

  async commitsSince(
    targetBranch: string,
    filter: (commit: Commit) => boolean,
    options?: ScmCommitIteratorOptions
  ): Promise<Commit[]> {
    const commits: Commit[] = [];
    const generator = this.mergeCommitIterator(targetBranch, options);
    for await (const commit of generator) {
      if (filter(commit)) {
        break;
      }
      commits.push(commit);
    }
    return commits;
  }

  async *mergeCommitIterator(
    targetBranch: string,
    options?: ScmCommitIteratorOptions
  ): AsyncGenerator<Commit, void, void> {
    this.logger.debug(
      `Looking in local clone for commits on branch ${targetBranch}`
    );
    const backfillFiles = options?.backfillFiles ?? true;

    for await (const {sha, subject, message, files} of this.git.log(
      targetBranch,
      {maxResults: options?.maxResults, includeFiles: backfillFiles}
    )) {
      const merged = parseAzureDevOpsMergeSubject(subject);
      const commit: Commit = {
        sha,
        message,
        files: backfillFiles ? files : undefined,
      };
      if (merged) {
        // Replace the "Merged PR n: " first line with the bare PR title so
        // the message parses as a conventional commit.
        const [, ...rest] = message.split('\n');
        commit.message = [merged.title, ...rest].join('\n');
        commit.pullRequest = {
          number: merged.pullRequestNumber,
          title: merged.title,
          body: message,
          sha,
          mergeCommitOid: sha,
          headBranchName: '',
          baseBranchName: targetBranch,
          labels: [],
          files: files ?? [],
        };
      }
      yield commit;
    }
  }

  async *pullRequestIterator(
    targetBranch: string,
    status: 'OPEN' | 'CLOSED' | 'MERGED' = 'MERGED',
    maxResults: number = Number.MAX_SAFE_INTEGER,
    includeFiles = true
  ): AsyncGenerator<PullRequest, void, void> {
    for await (const pr of this.api.pullRequestIterator(
      targetBranch,
      status,
      maxResults
    )) {
      if (!includeFiles || !pr.mergeCommitOid) {
        yield pr;
        continue;
      }
      try {
        yield {...pr, files: await this.git.changedFiles(pr.mergeCommitOid)};
      } catch (err) {
        this.logger.warn(
          `could not list files for pull request ${pr.number} (${
            pr.mergeCommitOid
          }): ${err instanceof Error ? err.message : String(err)}`
        );
        yield {...pr, files: []};
      }
    }
  }

  async *releaseIterator(
    options?: ScmReleaseIteratorOptions
  ): AsyncGenerator<ScmRelease, void, void> {
    let id = 0;
    for await (const tag of this.git.tags(options)) {
      yield {
        id: id++,
        tagName: tag.name,
        sha: tag.sha,
        url: this.releaseUrl(tag.name),
      };
    }
  }

  async *tagIterator(
    options?: ScmTagIteratorOptions
  ): AsyncGenerator<ScmTag, void, void> {
    yield* this.git.tags(options);
  }

  async getPullRequest(number: number): Promise<PullRequest> {
    return this.api.getPullRequest(number);
  }

  async commentOnIssue(comment: string, number: number): Promise<string> {
    return this.api.createComment(number, comment);
  }

  async removeIssueLabels(labels: string[], number: number): Promise<void> {
    return this.api.removeLabels(number, labels);
  }

  async addIssueLabels(labels: string[], number: number): Promise<void> {
    return this.api.addLabels(number, labels);
  }

  async generateReleaseNotes(
    _tagName: string,
    _targetCommitish: string,
    _previousTag?: string
  ): Promise<string> {
    throw new ConfigurationError(
      'changelog-type "github" is not supported on Azure DevOps',
      'core',
      `${this.repository.owner}/${this.repository.repo}`
    );
  }

  private releaseUrl(tagName: string): string {
    return `${this.webUrl}?version=GT${encodeURIComponent(tagName)}`;
  }

  private assertNoFork(fork: boolean | undefined) {
    if (fork === true) {
      throw new ConfigurationError(
        'forks are not supported on Azure DevOps',
        'core',
        `${this.repository.owner}/${this.repository.repo}`
      );
    }
  }

  /**
   * Commit `updates` on top of a freshly fetched origin/<target> and force
   * push them to `branch`. Returns false (and pushes nothing) when the
   * changeset produces no tree change.
   */
  private async commitAndPush(
    updates: Update[],
    targetBranch: string,
    branch: string,
    message: string
  ): Promise<boolean> {
    // A reused pipeline checkout may hold a stale origin/<target>.
    await this.git.git(['fetch', 'origin', targetBranch]);
    const baseRef = `origin/${targetBranch}`;
    const changes = await this.buildChangeSet(updates, baseRef);
    const baseSha = (await this.git.git(['rev-parse', baseRef])).trim();
    const sha = await this.git.commitChangeSet(changes, baseRef, message);
    if (sha === baseSha) {
      return false;
    }
    await this.git.pushRef(sha, `refs/heads/${branch}`, {force: true});
    return true;
  }

  async createPullRequest(
    pullRequest: PullRequest,
    targetBranch: string,
    message: string,
    updates: Update[],
    options?: ScmCreatePullRequestOptions
  ): Promise<PullRequest> {
    this.assertNoFork(options?.fork);
    const pushed = await this.commitAndPush(
      updates,
      targetBranch,
      pullRequest.headBranchName,
      message
    );
    if (!pushed) {
      this.logger.warn(
        'no code changes detected, skipping pull request creation'
      );
      return {
        headBranchName: pullRequest.headBranchName,
        baseBranchName: targetBranch,
        number: 0,
        title: pullRequest.title,
        body: pullRequest.body,
        labels: pullRequest.labels,
        files: [],
      };
    }
    const title = pullRequest.title;
    const description = pullRequest.body.slice(0, this.maxPullRequestBodySize);
    for await (const open of this.pullRequestIterator(
      targetBranch,
      'OPEN',
      Number.MAX_SAFE_INTEGER,
      false
    )) {
      if (open.headBranchName === pullRequest.headBranchName) {
        const updated = await this.api.updatePullRequest(open.number, {
          title,
          description,
        });
        const missing = pullRequest.labels.filter(
          l => !open.labels.includes(l)
        );
        if (missing.length === 0) {
          return updated;
        }
        await this.api.addLabels(open.number, missing);
        return {...updated, labels: [...updated.labels, ...missing]};
      }
    }
    return this.api.createPullRequest({
      sourceBranch: pullRequest.headBranchName,
      targetBranch,
      title,
      description,
      labels: pullRequest.labels,
      draft: !!options?.draft,
    });
  }

  async updatePullRequest(
    number: number,
    pullRequest: ReleasePullRequest,
    targetBranch: string,
    options?: ScmUpdatePullRequestOptions
  ): Promise<PullRequest> {
    this.assertNoFork(options?.fork);
    const title = pullRequest.title.toString();
    const message = options?.signoffUser
      ? signoffCommitMessage(title, options.signoffUser)
      : title;
    const body = (
      options?.pullRequestOverflowHandler
        ? await options.pullRequestOverflowHandler.handleOverflow(
            pullRequest,
            this.maxPullRequestBodySize
          )
        : pullRequest.body
    )
      .toString()
      .slice(0, this.maxPullRequestBodySize);
    const pushed = await this.commitAndPush(
      pullRequest.updates,
      targetBranch,
      pullRequest.headRefName,
      message
    );
    if (!pushed) {
      this.logger.warn('no code changes detected, skipping push');
    }
    return this.api.updatePullRequest(number, {title, description: body});
  }

  async createRelease(
    release: Release,
    options?: ScmReleaseOptions
  ): Promise<ScmRelease> {
    if (options?.draft) {
      throw new ConfigurationError(
        'draft releases are not supported on Azure DevOps',
        'core',
        `${this.repository.owner}/${this.repository.repo}`
      );
    }
    if (options?.prerelease || options?.makeLatest || options?.forceTag) {
      this.logger.warn(
        'prerelease, makeLatest and forceTag are ignored on Azure DevOps'
      );
    }
    const tag = release.tag.toString();
    try {
      await this.git.createAnnotatedTag(tag, release.sha, release.notes);
    } catch (err) {
      if (err instanceof Error && /already exists/.test(err.message)) {
        throw new DuplicateReleaseError(
          new RequestError('tag already exists', 422, {
            request: {method: 'POST', url: this.webUrl, headers: {}},
          }),
          tag
        );
      }
      throw err;
    }
    return {
      id: 0,
      name: release.name,
      tagName: tag,
      sha: release.sha,
      notes: release.notes,
      url: this.releaseUrl(tag),
    };
  }

  async createFileOnNewBranch(
    filename: string,
    contents: string,
    newBranchName: string,
    baseBranchName: string
  ): Promise<string> {
    await this.git.git(['fetch', 'origin', baseBranchName]);
    const baseRef = `origin/${baseBranchName}`;
    const changes: ScmChangeSet = new Map([
      [
        filename,
        {mode: DEFAULT_FILE_MODE, content: contents, originalContent: null},
      ],
    ]);
    const sha = await this.git.commitChangeSet(
      changes,
      baseRef,
      `docs: add ${filename}`
    );
    await this.git.pushRef(sha, `refs/heads/${newBranchName}`, {force: true});
    return `${this.webUrl}?path=/${filename}&version=GB${encodeURIComponent(
      newBranchName
    )}`;
  }

  async buildChangeSet(
    updates: Update[],
    defaultBranch: string
  ): Promise<ScmChangeSet> {
    return this.git.buildChangeSet(updates, defaultBranch);
  }
}
