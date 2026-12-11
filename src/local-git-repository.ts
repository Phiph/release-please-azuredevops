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

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as child_process from 'child_process';
import * as readline from 'readline';
import {
  GitHubFileContents,
  DEFAULT_FILE_MODE,
} from '@google-automations/git-file-utils';
import {Update} from './update';
import {mergeUpdates} from './updaters/composite';
import {FileNotFoundError} from './errors';
import {ROOT_PROJECT_PATH} from './manifest';
import {ScmChangeSet, ScmFileDiff, ScmTag, ScmTagIteratorOptions} from './scm';
import {Logger} from './util/code-suggester/types';
import {logger as defaultLogger} from './util/logger';

export interface LocalGitCommit {
  sha: string;
  subject: string;
  message: string;
  files?: string[];
}

export interface LocalGitCloneOptions {
  url: string;
  defaultBranch: string;
  localRepoPath?: string;
  cloneDepth?: number;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
}

export interface GitIdentity {
  name: string;
  email: string;
}

export const DEFAULT_GIT_IDENTITY: GitIdentity = {
  name: 'release-please',
  email: 'release-please@users.noreply.local',
};

// Never C-quote non-ASCII paths in git output.
const GIT_BASE_ARGS = ['-c', 'core.quotepath=false'];

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  input?: string;
}

/**
 * Provider-agnostic wrapper around a local git clone. Read operations
 * (file contents, file search, commit log, tags) run against the clone.
 */
export class LocalGitRepository {
  readonly cloneDir: string;
  private env?: NodeJS.ProcessEnv;
  private logger: Logger;

  constructor(
    cloneDir: string,
    options?: {env?: NodeJS.ProcessEnv; logger?: Logger}
  ) {
    this.cloneDir = cloneDir;
    this.env = options?.env;
    this.logger = options?.logger ?? defaultLogger;
  }

  /**
   * Clone `url` into a temp dir (or reuse/clone into `localRepoPath`) and
   * leave the default branch checked out and up to date with origin.
   */
  static async clone(
    options: LocalGitCloneOptions
  ): Promise<LocalGitRepository> {
    const logger = options.logger ?? defaultLogger;
    const depthArgs = options.cloneDepth
      ? ['--depth', options.cloneDepth.toString()]
      : [];

    if (options.localRepoPath) {
      const repoDir = options.localRepoPath;
      const repo = new LocalGitRepository(repoDir, options);
      let isGitRepo = false;
      try {
        await repo.git(['rev-parse', '--is-inside-work-tree']);
        isGitRepo = true;
      } catch (err) {
        isGitRepo = false;
      }

      if (!isGitRepo) {
        logger.info(
          `Path ${repoDir} is not a git clone. Cloning repository...`
        );
        await LocalGitRepository.runClone(
          options.url,
          repoDir,
          depthArgs,
          options
        );
      } else {
        logger.info(`Using existing local repository at ${repoDir}...`);
      }

      const branch = options.defaultBranch;
      await repo.git(['fetch', 'origin', ...depthArgs]);
      await repo.git(['checkout', branch]);
      await repo.git(['reset', '--hard', `origin/${branch}`]);
      return repo;
    }

    const tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'release-please-')
    );
    logger.info(`Cloning repository to ${tempDir}...`);
    await LocalGitRepository.runClone(options.url, tempDir, depthArgs, options);
    return new LocalGitRepository(tempDir, options);
  }

  private static async runClone(
    url: string,
    dir: string,
    depthArgs: string[],
    options: LocalGitCloneOptions
  ): Promise<void> {
    // Run from the process cwd: the target dir may not exist yet.
    const args = ['clone', ...depthArgs, '--', url, dir];
    (options.logger ?? defaultLogger).debug(
      redactUrlCredentials(`Executing: git ${args.join(' ')}`)
    );
    await runGit(args, {cwd: process.cwd(), env: options.env});
  }

  /**
   * Run a git command in the clone and return stdout. `this.env` is merged
   * over `process.env` on every call, followed by any per-call env.
   */
  async git(args: string[], options?: GitOptions): Promise<string> {
    this.logger.trace(redactUrlCredentials(`Executing: git ${args.join(' ')}`));
    return runGit(args, {
      cwd: this.cloneDir,
      env: {...this.env, ...options?.env},
      input: options?.input,
    });
  }

  private async gitStream(
    args: string[],
    callback: (line: string) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = child_process.spawn('git', [...GIT_BASE_ARGS, ...args], {
        cwd: this.cloneDir,
        env: {...process.env, ...this.env},
      });
      let stderr = '';
      child.stderr.on('data', data => {
        stderr += data;
      });
      child.on('error', reject);

      const rl = readline.createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });
      rl.on('line', callback);

      child.on('close', code => {
        if (code !== 0) {
          reject(
            new Error(redactUrlCredentials(`Command failed ${code}: ${stderr}`))
          );
        } else {
          resolve();
        }
      });
    });
  }

  /**
   * Resolve a ref locally, fetching it from origin if it is not present.
   * Returns the ref to use (`FETCH_HEAD` if it had to be fetched).
   */
  async ensureRef(ref: string): Promise<string> {
    try {
      await this.git(['rev-parse', '--verify', ref]);
      return ref;
    } catch (err) {
      this.logger.debug(
        `Ref ${ref} not found locally, trying to fetch from origin...`
      );
      try {
        await this.git(['fetch', 'origin', '--', ref]);
        return 'FETCH_HEAD';
      } catch (fetchErr) {
        throw err; // Throw original error if fetch fails
      }
    }
  }

  async getFileContentsOnBranch(
    path: string,
    ref: string
  ): Promise<GitHubFileContents> {
    this.logger.debug(`Fetching file contents for file ${path} on ref ${ref}`);

    const resolvedRef = await this.ensureRef(ref);
    const lsTree = await this.git(['ls-tree', resolvedRef, path]);
    if (!lsTree.trim()) {
      throw new FileNotFoundError(path);
    }

    const [info] = lsTree.split('\t');
    const [mode, , sha] = info.split(' ');
    const content = await this.git(['show', `${resolvedRef}:${path}`]);

    return {
      content: Buffer.from(content).toString('base64'),
      parsedContent: content,
      sha,
      mode,
    };
  }

  async findFilesByFilenameAndRef(
    filename: string,
    ref: string,
    prefix?: string
  ): Promise<string[]> {
    this.logger.debug(
      `Looking in local clone for file ${filename} with ref ${ref} and prefix '${prefix}'`
    );
    const {paths, normalizedPrefix} = await this.listFiles(ref, prefix);
    return stripPrefix(
      paths.filter(p => path.posix.basename(p) === filename),
      normalizedPrefix
    );
  }

  async findFilesByGlobAndRef(
    glob: string,
    ref: string,
    prefix?: string
  ): Promise<string[]> {
    this.logger.debug(
      `Looking in local clone for file matching glob ${glob} with ref ${ref} and prefix '${prefix}'`
    );
    const {paths, normalizedPrefix} = await this.listFiles(ref, prefix);
    const dirs = new Set<string>();
    for (const file of paths) {
      let dir = path.posix.dirname(file);
      while (dir !== '.' && dir !== '/') {
        dirs.add(dir);
        dir = path.posix.dirname(dir);
      }
    }
    const regex = globToRegex(glob);
    return stripPrefix([...paths, ...dirs], normalizedPrefix).filter(p =>
      regex.test(p)
    );
  }

  async findFilesByExtensionAndRef(
    extension: string,
    ref: string,
    prefix?: string
  ): Promise<string[]> {
    this.logger.debug(
      `Looking in local clone for file matching extension ${extension} with ref ${ref} and prefix '${prefix}'`
    );
    const {paths, normalizedPrefix} = await this.listFiles(ref, prefix);
    return stripPrefix(
      paths.filter(p => p.endsWith(`.${extension}`)),
      normalizedPrefix
    );
  }

  private async listFiles(
    ref: string,
    prefix?: string
  ): Promise<{paths: string[]; normalizedPrefix: string}> {
    let normalizedPrefix = prefix
      ? prefix.replace(/^[/\\]/, '').replace(/[/\\]$/, '')
      : '';
    if (normalizedPrefix === ROOT_PROJECT_PATH) {
      normalizedPrefix = '';
    }
    const treePath = normalizedPrefix ? `${normalizedPrefix}/` : '.';
    const resolvedRef = await this.ensureRef(ref);
    const paths: string[] = [];
    await this.gitStream(
      ['ls-tree', '-r', '--name-only', resolvedRef, treePath],
      line => {
        const trimmed = line.trim();
        if (trimmed) paths.push(trimmed);
      }
    );
    return {paths, normalizedPrefix};
  }

  /**
   * Resolve the identity used for commits/tags: GIT_AUTHOR_* from the
   * environment win, then the argument, then the default.
   */
  private identityEnv(identity?: GitIdentity): NodeJS.ProcessEnv {
    const env = {...process.env, ...this.env};
    const name =
      env.GIT_AUTHOR_NAME || identity?.name || DEFAULT_GIT_IDENTITY.name;
    const email =
      env.GIT_AUTHOR_EMAIL || identity?.email || DEFAULT_GIT_IDENTITY.email;
    return {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
    };
  }

  /**
   * Apply `updates` to the file contents found on `ref` and return the
   * resulting changeset. Missing files are skipped unless `createIfMissing`.
   */
  async buildChangeSet(updates: Update[], ref: string): Promise<ScmChangeSet> {
    const mergedUpdates = mergeUpdates(updates);
    const changes: ScmChangeSet = new Map();
    for (const update of mergedUpdates) {
      let content: GitHubFileContents | undefined;
      try {
        content = await this.getFileContentsOnBranch(update.path, ref);
      } catch (err) {
        if (!(err instanceof FileNotFoundError)) throw err;
        if (!update.createIfMissing) {
          this.logger.warn(`file ${update.path} did not exist`);
          continue;
        }
      }
      const newContents = update.updater.updateContent(
        content ? content.parsedContent : undefined
      );
      if (newContents) {
        changes.set(update.path, {
          content: newContents,
          originalContent: content ? content.parsedContent : null,
          mode: content
            ? (content.mode as ScmFileDiff['mode'])
            : (DEFAULT_FILE_MODE as ScmFileDiff['mode']),
        });
      }
    }
    return changes;
  }

  /**
   * Create a commit on top of `baseRef` containing `changes`, using a
   * temporary index so the working tree and real index are untouched.
   * Returns the new commit sha, or baseRef's sha when the changeset produces
   * no changes.
   */
  async commitChangeSet(
    changes: ScmChangeSet,
    baseRef: string,
    message: string,
    identity?: GitIdentity
  ): Promise<string> {
    const resolvedBase = await this.ensureRef(baseRef);
    const base = (
      await this.git(['rev-parse', '--verify', resolvedBase])
    ).trim();
    const tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'release-please-index-')
    );
    const env = {GIT_INDEX_FILE: path.join(tmpDir, 'index')};
    try {
      await this.git(['read-tree', base], {env});
      for (const [file, diff] of changes) {
        if (diff.content === null) {
          await this.git(['update-index', '--force-remove', '--', file], {env});
        } else {
          const blob = (
            await this.git(['hash-object', '-w', '--stdin'], {
              env,
              input: diff.content,
            })
          ).trim();
          await this.git(
            [
              'update-index',
              '--add',
              '--replace',
              '--cacheinfo',
              `${diff.mode},${blob},${file}`,
            ],
            {env}
          );
        }
      }
      const tree = (await this.git(['write-tree'], {env})).trim();
      const baseTree = (await this.git(['rev-parse', `${base}^{tree}`])).trim();
      if (tree === baseTree) return base;
      const sha = await this.git(
        ['commit-tree', tree, '-p', base, '-m', message],
        {env: {...env, ...this.identityEnv(identity)}}
      );
      return sha.trim();
    } finally {
      await fs.promises.rm(tmpDir, {recursive: true, force: true});
    }
  }

  /**
   * Push `sha` to `remoteRef` (e.g. `refs/heads/x`) on origin.
   */
  async pushRef(
    sha: string,
    remoteRef: string,
    options?: {force?: boolean}
  ): Promise<void> {
    const args = ['push', 'origin'];
    if (options?.force) args.push('--force');
    args.push(`${sha}:${remoteRef}`);
    await this.git(args);
  }

  /**
   * Create an annotated tag at `sha` and push it to origin. Rejects if the
   * tag already exists on the remote.
   */
  async createAnnotatedTag(
    name: string,
    sha: string,
    message: string,
    identity?: GitIdentity
  ): Promise<void> {
    const ref = `refs/tags/${name}`;
    const remote = await this.git(['ls-remote', '--tags', 'origin', ref]);
    if (remote.trim()) {
      throw new Error(`Tag ${name} already exists on remote`);
    }
    // A stale local tag (e.g. from a failed earlier push) must not look like
    // an existing release.
    await this.git(['tag', '-d', name]).catch(() => undefined);
    // The default --cleanup=strip would drop Markdown `#` heading lines.
    await this.git(
      ['tag', '-a', '--cleanup=verbatim', name, '-m', message, sha],
      {
        env: this.identityEnv(identity),
      }
    );
    try {
      await this.git(['push', 'origin', `${ref}:${ref}`]);
    } catch (err) {
      await this.git(['tag', '-d', name]).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Files changed by `sha` relative to its first parent.
   */
  async changedFiles(sha: string): Promise<string[]> {
    const stdout = await this.git([
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      `${sha}^1`,
      sha,
    ]);
    return stdout.split('\n').filter(f => f);
  }

  /**
   * Iterate commits reachable from `ref`, newest first.
   */
  async *log(
    ref: string,
    options?: {maxResults?: number; includeFiles?: boolean}
  ): AsyncGenerator<LocalGitCommit, void, void> {
    const includeFiles = options?.includeFiles ?? false;

    let format = '---COMMIT_START---%n%H%n%B';
    if (includeFiles) {
      format += '%n---FILES_START---';
    }

    const resolvedRef = await this.ensureRef(ref);
    const args = ['log', resolvedRef, `--pretty=format:${format}`];
    if (includeFiles) {
      args.push('--name-only');
    }
    if (options?.maxResults) {
      args.push('-n', options.maxResults.toString());
    }

    const stdout = await this.git(args);
    for (const block of stdout.split('---COMMIT_START---\n')) {
      if (!block.trim()) continue;

      let commitInfo = block;
      let files: string[] = [];
      if (includeFiles) {
        const parts = block.split('\n---FILES_START---\n');
        commitInfo = parts[0];
        if (parts[1]) {
          files = parts[1]
            .split('\n')
            .map(f => f.trim())
            .filter(f => f);
        }
      }

      const lines = commitInfo.split('\n');
      const sha = lines[0].trim();
      if (!sha) continue;

      yield {
        sha,
        subject: lines[1] ? lines[1].trim() : '',
        message: lines.slice(1).join('\n').trim(),
        files: includeFiles ? files : undefined,
      };
    }
  }

  /**
   * Iterate tags, highest version first. Annotated tags resolve to the
   * commit they point at.
   */
  async *tags(
    options?: ScmTagIteratorOptions
  ): AsyncGenerator<ScmTag, void, void> {
    const stdout = await this.git([
      'for-each-ref',
      '--sort=-version:refname',
      'refs/tags',
      '--format=%(refname:short)|%(objectname)|%(*objectname)',
    ]);

    const maxResults = options?.maxResults || Number.MAX_SAFE_INTEGER;
    let results = 0;

    for (const line of stdout.split('\n')) {
      if (!line) continue;
      const [name, objectSha, commitSha] = line.split('|');
      const sha = commitSha || objectSha;
      if (sha) {
        yield {name, sha};
        results++;
        if (results >= maxResults) break;
      }
    }
  }
}

function runGit(
  args: string[],
  options: {cwd: string; env?: NodeJS.ProcessEnv; input?: string}
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = child_process.spawn('git', [...GIT_BASE_ARGS, ...args], {
      cwd: options.cwd,
      env: {...process.env, ...options.env},
    });
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', data => stdout.push(data));
    child.stderr.on('data', data => {
      stderr += data;
    });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) {
        reject(
          new Error(
            redactUrlCredentials(
              `Command failed ${code}: git ${args[0]}: ${stderr}`
            )
          )
        );
      } else {
        resolve(Buffer.concat(stdout).toString());
      }
    });
    child.stdin.on('error', () => {
      // ignore EPIPE if git exits before reading input
    });
    child.stdin.end(options.input);
  });
}

function stripPrefix(paths: string[], normalizedPrefix: string): string[] {
  if (!normalizedPrefix) return paths;
  return paths
    .map(p => {
      if (p === normalizedPrefix) return '';
      if (p.startsWith(`${normalizedPrefix}/`)) {
        return p.slice(normalizedPrefix.length + 1);
      }
      return p;
    })
    .filter(p => p !== '');
}

/**
 * Replace `scheme://user:pass@` / `scheme://user@` userinfo with
 * `scheme://***@` so credentials never reach logs or error messages.
 */
export function redactUrlCredentials(text: string): string {
  return text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+@/g, '$1***@');
}

export function globToRegex(glob: string): RegExp {
  let reg = '';
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*') {
      if (i + 1 < glob.length && glob[i + 1] === '*') {
        if (i + 2 < glob.length && glob[i + 2] === '/') {
          reg += '(?:.*\\/)?';
          i += 2;
        } else {
          reg += '.*';
          i++;
        }
      } else {
        reg += '[^/]*';
      }
    } else if (c === '?') {
      reg += '[^/]';
    } else if (
      ['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'].includes(c)
    ) {
      reg += '\\' + c;
    } else {
      reg += c;
    }
    i++;
  }
  return new RegExp(`^${reg}$`);
}
