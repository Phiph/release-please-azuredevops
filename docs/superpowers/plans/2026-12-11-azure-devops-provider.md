# Azure DevOps Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run release-please against Azure DevOps (Services and Server) Git repos via `--provider azure-devops`, with release PRs, labels and tag-based releases working end to end from an ADO pipeline.

**Architecture:** A new `Scm` implementation, `LocalAzureDevOps`, built the same way as upstream's `LocalGitHub`: file/commit/tag reads and all writes (commit + push) happen through local `git`; only PR, label and comment operations go through the ADO REST API (`AzureDevOpsApi`). Releases are annotated git tags. Shared local-git logic is extracted from `LocalGitHub` into `LocalGitRepository` so both providers reuse it.

**Tech Stack:** TypeScript 4.6, Node ≥22 (global `fetch`), mocha + chai + sinon, `git` CLI, ADO REST API 7.1.

**Spec:** No separate spec doc. The design decisions below come from the 2026-12-11 feasibility discussion, and are the spec for this plan.

## Design Decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | Extract `LocalGitRepository` from `src/local-github.ts`; `LocalGitHub` delegates to it | Avoids copying ~500 lines of git logic; a pure refactor is upstreamable |
| D2 | All ADO writes go through git plumbing (temp `GIT_INDEX_FILE` → `write-tree` → `commit-tree` → `push --force`) | Never touches the working tree (safe in a pipeline checkout); keeps file modes and deletions exact |
| D3 | Releases are annotated tags; `releaseIterator` is derived from tags | ADO has no Release object. Manifest already falls back to tags |
| D4 | Strip the ADO merge prefix `Merged PR <n>: ` from commit messages and attach `pullRequest.number` | Without this, conventional-commit parsing fails on every squash/merge commit |
| D5 | `Scm` gains optional `maxPullRequestBodySize`; ADO sets it to `4000`; the overflow handler honours it and can parse ADO file URLs | ADO limits PR descriptions to 4000 chars; monorepo release PRs will overflow |
| D6 | `AzureDevOpsApi` takes an injectable `fetch` | No new deps; nock 13 can't intercept undici `fetch` |
| D7 | Git auth: when cloning into a temp dir, inject `http.extraheader` through `GIT_CONFIG_*` env vars. With `--local-path` (an existing pipeline checkout), inject nothing and rely on `persistCredentials: true` | Avoids the duplicate-Authorization-header failure, and keeps the token out of argv |
| D8 | With `--provider azure-devops`, the CLI re-registers changelog type `default` → `AzureDevOpsChangelogNotes`, which rewrites links to ADO URL formats | Existing configs keep working unchanged |
| D9 | Unsupported features throw `ConfigurationError`: `changelog-type: github`, forks, draft releases | Fail loudly rather than silently doing something different |

## Global Constraints

- No new runtime dependencies. Use global `fetch`, `async-retry` (existing) and `@octokit/request-error` (existing, only to build a `DuplicateReleaseError`).
- ADO REST `api-version=7.1` for all endpoints except PR labels, which use `api-version=7.1-preview.1`.
- Auth header for REST and git: `Authorization: Basic base64(":" + token)`. This works for both PATs and `System.AccessToken`.
- Never put the token in a process argv, a log line or an error message.
- Upstream files may be modified **only** in these places: `src/local-github.ts` (Task 1), `src/scm.ts` + `src/util/pull-request-overflow-handler.ts` (Task 3), `src/bin/release-please.ts` + `src/index.ts` (Task 9). All new code goes in new files under `src/azure-devops/`.
- ADO branch refs are `refs/heads/<name>`. Strip and add the prefix only at the API boundary (`src/azure-devops/api.ts`).
- Lint with `npm run lint` (gts). Tests: `npm run compile && npx mocha build/test/<file>.js`.
- Commits use conventional commit format.

## Review Focus

1. **The ADO PR list response doesn't include labels** → `github-release` never finds the `autorelease: pending` PR. Expected: labels are mapped from the list response, and a manual smoke test against a real org confirms it (Task 10, step 4).
2. **The pipeline checkout already has `persistCredentials: true`** and we add a second auth header → git push gets a 400. Expected: with `localRepoPath` set, no `GIT_CONFIG_*` auth env is set (Task 7 test `does not inject auth for existing checkout`).
3. **Release notes over 4000 chars on the *create* path** (not only update) → ADO rejects the PR. Expected: overflow to a `--release-notes` branch, and a round-trip parse (Task 3 + Task 8 test `overflows long body on create`).
4. **The tag already exists on the remote** (re-run after a partial failure) → `DuplicateReleaseError`, which Manifest already handles. Expected: no crash (Task 8 test `throws DuplicateReleaseError when tag exists`).
5. **The repo URL format**: `dev.azure.com`, legacy `*.visualstudio.com` and on-prem `/tfs/<collection>/`, all parsed. A commit without the `Merged PR` prefix passes through unchanged (Task 4 and Task 6 tests).

---

## File Structure

```
src/local-git-repository.ts          NEW  shared local git reads + plumbing writes (Tasks 1–2)
src/local-github.ts                  MOD  delegate to LocalGitRepository (Task 1)
src/scm.ts                           MOD  optional maxPullRequestBodySize (Task 3)
src/util/pull-request-overflow-handler.ts  MOD  provider max size + ADO URL parsing (Task 3)
src/azure-devops/repository-url.ts   NEW  parse ADO repo URLs (Task 4)
src/azure-devops/api.ts              NEW  REST client + mapping to PullRequest (Tasks 4–5)
src/azure-devops/merge-subject.ts    NEW  "Merged PR n: " parsing (Task 6)
src/azure-devops/local-azure-devops.ts NEW  Scm implementation (Tasks 6–8)
src/azure-devops/changelog-notes.ts  NEW  ADO link rewriting (Task 9)
src/bin/release-please.ts            MOD  --provider flag (Task 9)
src/index.ts                         MOD  export LocalAzureDevOps (Task 9)
test/support/git-fixture.ts          NEW  hermetic bare-origin + clone fixture (Task 1)
test/support/fake-fetch.ts           NEW  route-table fake fetch (Task 4)
test/local-git-repository.ts         NEW
test/azure-devops/*.ts               NEW
docs/azure-devops.md                 NEW  usage + permissions (Task 10)
```

---

### Task 1: Extract `LocalGitRepository` (pure refactor)

**Files:**
- Create: `src/local-git-repository.ts`, `test/support/git-fixture.ts`, `test/local-git-repository.ts`
- Modify: `src/local-github.ts` (the `create`, file-read, find-files, `ensureRef`, `mergeCommitIterator` git-log and `tagIterator` bodies, plus `globToRegex`)

**Interfaces:**
- Produces:
  ```ts
  export interface LocalGitCommit { sha: string; subject: string; message: string; files?: string[] }
  export interface LocalGitCloneOptions {
    url: string; defaultBranch: string; localRepoPath?: string; cloneDepth?: number;
    env?: NodeJS.ProcessEnv; logger?: Logger;
  }
  export class LocalGitRepository {
    readonly cloneDir: string;
    constructor(cloneDir: string, options?: {env?: NodeJS.ProcessEnv; logger?: Logger});
    static clone(options: LocalGitCloneOptions): Promise<LocalGitRepository>;
    git(args: string[], options?: {env?: NodeJS.ProcessEnv; input?: string}): Promise<string>; // stdout
    ensureRef(ref: string): Promise<string>;
    getFileContentsOnBranch(path: string, ref: string): Promise<GitHubFileContents>;
    findFilesByFilenameAndRef(filename: string, ref: string, prefix?: string): Promise<string[]>;
    findFilesByGlobAndRef(glob: string, ref: string, prefix?: string): Promise<string[]>;
    findFilesByExtensionAndRef(extension: string, ref: string, prefix?: string): Promise<string[]>;
    log(ref: string, options?: {maxResults?: number; includeFiles?: boolean}): AsyncGenerator<LocalGitCommit>;
    tags(options?: ScmTagIteratorOptions): AsyncGenerator<ScmTag>;
  }
  ```
  `git()` merges `this.env` over `process.env` on every call. That is how ADO auth (D7) reaches clone, fetch and push.
- Test helper:
  ```ts
  export interface FixtureCommit { message: string; files: Record<string, string | null> } // null = delete
  export function createGitFixture(commits: FixtureCommit[], options?: {tags?: Record<string, number>; defaultBranch?: string}):
    Promise<{originDir: string; workDir: string; shas: string[]; cleanup(): Promise<void>}>;
  ```
  `originDir` is a bare repo; `workDir` is a clone of it. `tags` maps a tag name to a commit index (annotated tags). The helper sets `user.name`/`user.email` locally.

- [ ] **Step 1: Write the failing tests** in `test/local-git-repository.ts`, using `createGitFixture`:
  - `clone() clones file:// origin into temp dir` → `getFileContentsOnBranch('a.txt','main').parsedContent === 'one'`
  - `getFileContentsOnBranch throws FileNotFoundError for missing path`
  - `findFilesByGlobAndRef('**/package.json','main')` returns `['package.json','packages/x/package.json']` (sorted)
  - `log yields newest first with subject, message and files`: two commits; first yield `subject === 'feat: second'`, `files` deep-equals `['b.txt']`
  - `log respects maxResults`
  - `tags yields annotated tag pointing at commit sha` → `{name: 'v1.0.0', sha: shas[0]}`
- [ ] **Step 2: Run them to verify they fail**
  Run: `npm run compile`. Expected: TS error `Cannot find module '../src/local-git-repository'`.
- [ ] **Step 3: Implement `LocalGitRepository`** by moving the existing logic out of `LocalGitHub` unchanged in behaviour. `clone()` takes the URL as a parameter instead of building `https://github.com/...`. `log()` keeps the existing `---COMMIT_START---` format and also returns `subject` (first line).
- [ ] **Step 4: Make `LocalGitHub` delegate.** Keep its public API and constructor signature identical. Add a private `git: LocalGitRepository` built in the constructor from `cloneDir`. `mergeCommitIterator` keeps its GitHub `(#n)` / `Merge pull request #n` parsing on top of `this.git.log()`. `create()` calls `LocalGitRepository.clone({url: 'https://github.com/<owner>/<repo>.git', ...})`.
- [ ] **Step 5: Verify**
  Run: `npm run compile && npx mocha build/test/local-git-repository.js build/test/local-github.js`
  Expected: all pass (`local-github` needs network, as it does upstream).
  Run: `npm test`. Expected: same pass count as before the task.
- [ ] **Step 6: Commit** `refactor: extract LocalGitRepository from LocalGitHub`

---

### Task 2: Git plumbing writes on `LocalGitRepository`

**Files:**
- Modify: `src/local-git-repository.ts`
- Test: `test/local-git-repository.ts`

**Interfaces:**
- Consumes: Task 1 `LocalGitRepository`, `createGitFixture`
- Produces:
  ```ts
  export interface GitIdentity { name: string; email: string }
  export const DEFAULT_GIT_IDENTITY: GitIdentity = {name: 'release-please', email: 'release-please@users.noreply.local'};
  commitChangeSet(changes: ScmChangeSet, baseRef: string, message: string, identity?: GitIdentity): Promise<string>; // new commit sha
  pushRef(sha: string, remoteRef: string, options?: {force?: boolean}): Promise<void>; // remoteRef e.g. 'refs/heads/x'
  createAnnotatedTag(name: string, sha: string, message: string, identity?: GitIdentity): Promise<void>; // local + push
  changedFiles(sha: string): Promise<string[]>; // files changed vs first parent
  ```
  Identity resolution: `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL` from env win, then the `identity` argument, then `DEFAULT_GIT_IDENTITY`. It is applied via `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env on the `commit-tree` call only.

- [ ] **Step 1: Write the failing tests**
  - `commitChangeSet creates commit on top of base without touching worktree`: change `a.txt`→`'two'`, add `new.sh` with mode `'100755'`. Assert that `git show <sha>:a.txt` is `'two'`, `git ls-tree <sha> new.sh` contains `100755`, the parent is `origin/main`'s sha, and `git status --porcelain` in `cloneDir` is empty.
  - `commitChangeSet deletes file when content is null`
  - `pushRef force-updates remote branch`: push twice with different shas to `refs/heads/release-please--branches--main`; `git rev-parse` in `originDir` equals the second sha.
  - `createAnnotatedTag pushes tag` → `git cat-file -t refs/tags/v1.1.0` in origin is `tag`.
  - `createAnnotatedTag rejects when remote tag exists` → the rejection is an `Error` whose message matches `/already exists/`.
  - `changedFiles returns files of a squash commit`.
- [ ] **Step 2: Run them to verify they fail**. Expected: `commitChangeSet is not a function` (a compile error).
- [ ] **Step 3: Implement.** Do `commitChangeSet` with a temp `GIT_INDEX_FILE` in `os.tmpdir()`: `read-tree <base>`, then for each entry either `hash-object -w --stdin` + `update-index --add --cacheinfo <mode>,<blob>,<path>` or `update-index --force-remove <path>`. Then `write-tree`, then `commit-tree <tree> -p <base> -m <message>`. Delete the index file in `finally`. `changedFiles`: `diff-tree --no-commit-id --name-only -r <sha>^1 <sha>`.
- [ ] **Step 4: Verify** with `npm run compile && npx mocha build/test/local-git-repository.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add git plumbing write operations to LocalGitRepository`

---

### Task 3: Provider-defined PR body limit + ADO overflow URLs

**Files:**
- Modify: `src/scm.ts` (add one optional property to `Scm`), `src/util/pull-request-overflow-handler.ts:84-130`
- Test: `test/util/pull-request-overflow-handler.ts` (existing file; add cases)

**Interfaces:**
- Produces: `Scm.maxPullRequestBodySize?: number`. `handleOverflow(pr, maxSize?)` uses, in order: the explicit `maxSize`, then `this.github.maxPullRequestBodySize`, then `65536`. `parseOverflow` resolves the branch name from either the pathname `blob/<branch>/release-notes.md` (existing) or a query of the form `?path=/release-notes.md&version=GB<branch>` (ADO).

- [ ] **Step 1: Write the failing tests**
  - `handleOverflow uses scm maxPullRequestBodySize`: a stub Scm with `maxPullRequestBodySize: 4000` and a body of 4001 chars → `createFileOnNewBranch` is called once and the result starts with the overflow message.
  - `parseOverflow reads ADO-style url`: body `"<OVERFLOW_MESSAGE> https://dev.azure.com/o/p/_git/r?path=/release-notes.md&version=GBrelease-please--branches--main--release-notes"` → `getFileContentsOnBranch` is called with `('release-notes.md', 'release-please--branches--main--release-notes')`.
- [ ] **Step 2: Run them to verify they fail.** Expected: the first test fails because `createFileOnNewBranch` is not called.
- [ ] **Step 3: Implement** the two changes described in Interfaces. Leave GitHub behaviour unchanged.
- [ ] **Step 4: Verify** with `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: allow Scm to define max pull request body size`

---

### Task 4: ADO URL parsing + REST client core

**Files:**
- Create: `src/azure-devops/repository-url.ts`, `src/azure-devops/api.ts`, `test/support/fake-fetch.ts`
- Test: `test/azure-devops/repository-url.ts`, `test/azure-devops/api.ts`

**Interfaces:**
- Produces:
  ```ts
  // repository-url.ts
  export interface AzureDevOpsRepoCoordinates { collectionUrl: string; project: string; repo: string }
  export function parseAzureDevOpsRepoUrl(url: string): AzureDevOpsRepoCoordinates; // throws ConfigurationError
  // api.ts
  export interface AzureDevOpsApiOptions { coordinates: AzureDevOpsRepoCoordinates; token: string; fetch?: typeof fetch; logger?: Logger }
  export interface AzureDevOpsRepoInfo { id: string; defaultBranch: string; webUrl: string; remoteUrl: string } // defaultBranch WITHOUT refs/heads/
  export class AzureDevOpsApiError extends Error { readonly status: number; readonly body: unknown }
  export class AzureDevOpsApi {
    constructor(options: AzureDevOpsApiOptions);
    readonly coordinates: AzureDevOpsRepoCoordinates;
    getRepository(): Promise<AzureDevOpsRepoInfo>;
    protected request<T>(method: string, path: string, options?: {body?: unknown; query?: Record<string,string>; apiVersion?: string}): Promise<T>;
  }
  // fake-fetch.ts
  export interface FakeRoute { method: string; path: RegExp; status?: number; body?: unknown | ((req: {url: URL; body: unknown}) => unknown) }
  export function fakeFetch(routes: FakeRoute[]): typeof fetch & {calls: Array<{method: string; url: URL; body: unknown; headers: Headers}>};
  ```
  The request base is `${collectionUrl}/${project}/_apis/git/repositories/${repo}`. Every path in `request` is relative to it. Retry 3× on 429/5xx with `async-retry`, honouring `Retry-After` seconds. Non-2xx → `AzureDevOpsApiError`, whose message includes method, path and status, but never the headers.

- [ ] **Step 1: Write the failing tests**
  - URL parsing table:
    | input | collectionUrl | project | repo |
    |---|---|---|---|
    | `https://dev.azure.com/acme/Platform/_git/svc` | `https://dev.azure.com/acme` | `Platform` | `svc` |
    | `https://acme.visualstudio.com/Platform/_git/svc` | `https://acme.visualstudio.com` | `Platform` | `svc` |
    | `https://tfs.acme.local/tfs/Default/Platform/_git/svc` | `https://tfs.acme.local/tfs/Default` | `Platform` | `svc` |
    | `https://user@dev.azure.com/acme/My%20Proj/_git/svc` | `https://dev.azure.com/acme` | `My Proj` | `svc` |
    | `https://github.com/a/b` | throws `ConfigurationError` | | |
  - `getRepository strips refs/heads/ from defaultBranch`
  - `request sends Basic auth with empty username`: header `Authorization` === `'Basic ' + Buffer.from(':tok').toString('base64')`
  - `request appends api-version=7.1`
  - `request retries on 503 then succeeds` (2 calls)
  - `request throws AzureDevOpsApiError on 404 without leaking token`: `err.status === 404` and `err.message` does not include `'tok'`.
- [ ] **Step 2: Run them to verify they fail.** Expected: module not found.
- [ ] **Step 3: Implement** the URL parser (split on `/_git/`, last path segment before it = project, decode URI components, drop userinfo) and the client core.
- [ ] **Step 4: Verify** with `npm run compile && npx mocha build/test/azure-devops/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(azure-devops): add repo URL parser and REST client core`

---

### Task 5: ADO PR, label and comment endpoints

**Files:**
- Modify: `src/azure-devops/api.ts`
- Test: `test/azure-devops/api.ts`

**Interfaces:**
- Consumes: Task 4 `AzureDevOpsApi.request`
- Produces (methods on `AzureDevOpsApi`; all branch names are bare, without `refs/heads/`):
  ```ts
  pullRequestIterator(targetBranch: string, status?: 'OPEN'|'CLOSED'|'MERGED', maxResults?: number): AsyncGenerator<PullRequest>;
  getPullRequest(id: number): Promise<PullRequest>;
  createPullRequest(input: {sourceBranch: string; targetBranch: string; title: string; description: string; labels: string[]; draft: boolean}): Promise<PullRequest>;
  updatePullRequest(id: number, input: {title: string; description: string}): Promise<PullRequest>;
  addLabels(id: number, labels: string[]): Promise<void>;
  removeLabels(id: number, labels: string[]): Promise<void>; // 404 per label is ignored
  createComment(id: number, content: string): Promise<string>; // returns PR web url
  pullRequestWebUrl(id: number): string; // `${webUrl}/pullrequest/${id}`
  ```
  Endpoints:
  | Op | Method + path | Notes |
  |---|---|---|
  | list | `GET pullrequests` | query `searchCriteria.status` = `active`/`abandoned`/`completed` for OPEN/CLOSED/MERGED (default `active`), `searchCriteria.targetRefName=refs/heads/<b>`, `$top=100`, `$skip` paging; stop on an empty page or at `maxResults` |
  | get | `GET pullrequests/{id}` | |
  | create | `POST pullrequests` | body `{sourceRefName, targetRefName, title, description, isDraft, labels: [{name}]}` |
  | update | `PATCH pullrequests/{id}` | |
  | label add | `POST pullRequests/{id}/labels` | `{name}`, `apiVersion: '7.1-preview.1'` |
  | label remove | `DELETE pullRequests/{id}/labels/{encodeURIComponent(name)}` | `7.1-preview.1` |
  | comment | `POST pullRequests/{id}/threads` | `{comments: [{parentCommentId: 0, content, commentType: 1}], status: 1}` |

  Mapping ADO → `PullRequest`: `number = pullRequestId`, `headBranchName`/`baseBranchName` = source/target ref with the `refs/heads/` prefix stripped, `title`, `body = description ?? ''`, `labels = (labels ?? []).map(l => l.name)`, `mergeCommitOid = lastMergeCommit?.commitId` (only when status is `completed`), `sha = lastMergeSourceCommit?.commitId`, `files = []`.

- [ ] **Step 1: Write the failing tests** (fake fetch):
  - `pullRequestIterator maps completed PR` → asserts every mapped field above, including `labels: ['autorelease: pending']` and `mergeCommitOid`.
  - `pullRequestIterator pages with $skip until empty page` (pages of 100, 100, 0 → 200 yielded, 3 calls)
  - `pullRequestIterator stops at maxResults`
  - `createPullRequest sends refs/heads prefixed refs and labels`
  - `removeLabels ignores 404`
  - `createComment returns pullrequest web url`
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement** the methods and a single `toPullRequest(raw)` mapper.
- [ ] **Step 4: Verify** with `npx mocha build/test/azure-devops/api.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(azure-devops): add pull request, label and comment API`

---

### Task 6: `LocalAzureDevOps` read side + merge-subject normalisation

**Files:**
- Create: `src/azure-devops/merge-subject.ts`, `src/azure-devops/local-azure-devops.ts`
- Test: `test/azure-devops/merge-subject.ts`, `test/azure-devops/local-azure-devops.ts`

**Interfaces:**
- Consumes: Task 1–2 `LocalGitRepository`, Task 5 `AzureDevOpsApi`
- Produces:
  ```ts
  // merge-subject.ts
  export function parseAzureDevOpsMergeSubject(subject: string): {pullRequestNumber: number; title: string} | undefined;
  // local-azure-devops.ts
  export class LocalAzureDevOps implements Scm {
    readonly repository: Repository;            // {owner: project, repo, defaultBranch}
    readonly maxPullRequestBodySize = 4000;
    readonly webUrl: string;
    readonly coordinates: AzureDevOpsRepoCoordinates; // = api.coordinates
    constructor(repository: Repository, api: AzureDevOpsApi, git: LocalGitRepository, webUrl: string, options?: {logger?: Logger});
  }
  ```
  Regex: `/^Merged PR (\d+): (.*)$/`.
  The read methods delegate as follows:
  - file and find methods → `git`; the non-`AndRef` variants use `repository.defaultBranch`.
  - `getFileJson` → `JSON.parse` of the file content.
  - `tagIterator` → `git.tags`.
  - `releaseIterator` → tags mapped to `ScmRelease {id: index, tagName: name, sha, url: \`${webUrl}?version=GT${name}\`}`.
  - `pullRequestIterator` → `api`; when `includeFiles` is true and `mergeCommitOid` is set, `files = git.changedFiles(mergeCommitOid)`.
  - `getPullRequest` → `api`.
  - `commentOnIssue`, `addIssueLabels` and `removeIssueLabels` → `api`.
  - `generateReleaseNotes` → throws `ConfigurationError('changelog-type "github" is not supported on Azure DevOps', 'core', '<project>/<repo>')`.

  `mergeCommitIterator`: for each `git.log()` commit, if the subject matches, set `message` to the original message with the first line replaced by `title`, and set `pullRequest = {number, title, body: message, sha, mergeCommitOid: sha, headBranchName: '', baseBranchName: targetBranch, labels: [], files: files ?? []}`. Otherwise pass the commit through unchanged. `commitsSince` is identical to `LocalGitHub`'s.

- [ ] **Step 1: Write the failing tests**
  - `parseAzureDevOpsMergeSubject('Merged PR 42: feat(api): add x')` → `{pullRequestNumber: 42, title: 'feat(api): add x'}`; `('feat: plain')` → `undefined`; `('Merged PR abc: x')` → `undefined`.
  - Fixture repo with commits `Merged PR 7: feat: add a` (with body `BREAKING CHANGE: y`) and `fix: direct push` → `commitsSince('main', () => false)`: `[0].message` starts with `'fix: direct push'`; `[1].message` === `'feat: add a\n\nBREAKING CHANGE: y'` and `[1].pullRequest.number === 7`.
  - `commitsSince output parses as conventional commits`: feed the result through `parseConventionalCommits` → types `['fix','feat']` and `breaking` true on `feat`.
  - `releaseIterator yields tags with ADO url`
  - `pullRequestIterator fills files from merge commit when includeFiles`
  - `generateReleaseNotes throws ConfigurationError`
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** Leave the write methods as `throw new Error('not implemented')` stubs, so the class satisfies `Scm` and compiles. Task 8 replaces them.
- [ ] **Step 4: Verify** with `npx mocha build/test/azure-devops/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(azure-devops): add LocalAzureDevOps read operations`

---

### Task 7: `LocalAzureDevOps.create()` factory + git auth

**Files:**
- Modify: `src/azure-devops/local-azure-devops.ts`
- Test: `test/azure-devops/local-azure-devops.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface LocalAzureDevOpsCreateOptions {
    repoUrl: string; token: string; defaultBranch?: string;
    localRepoPath?: string; cloneDepth?: number; fetch?: typeof fetch; logger?: Logger;
    cloneUrlOverride?: string; // tests only: file:// origin
  }
  static create(options: LocalAzureDevOpsCreateOptions): Promise<LocalAzureDevOps>;
  export function gitAuthEnv(token: string): NodeJS.ProcessEnv;
  // → {GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic <b64(":"+token)>'}
  ```
  Flow: parse the URL, then `api.getRepository()`, then the default branch (option, else the repo's), then `LocalGitRepository.clone({url: cloneUrlOverride ?? info.remoteUrl, env: localRepoPath ? undefined : gitAuthEnv(token), ...})`.

- [ ] **Step 1: Write the failing tests**
  - `create clones and uses ADO default branch` (fake fetch returns `defaultBranch: 'refs/heads/develop'`, fixture origin has `develop`) → `repository.defaultBranch === 'develop'`, `repository.owner === 'Platform'`.
  - `injects auth env when cloning to temp dir`: stub `LocalGitRepository.clone` with sinon and assert `env.GIT_CONFIG_VALUE_0` starts with `'AUTHORIZATION: basic '`.
  - `does not inject auth for existing checkout`: with `localRepoPath` set, `env` is `undefined`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** with `npx mocha build/test/azure-devops/local-azure-devops.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(azure-devops): add LocalAzureDevOps factory with git auth`

---

### Task 8: `LocalAzureDevOps` write side

**Files:**
- Modify: `src/azure-devops/local-azure-devops.ts`, `src/local-git-repository.ts` (add `buildChangeSet`)
- Test: `test/azure-devops/local-azure-devops.ts`

**Interfaces:**
- Consumes: Task 2 plumbing, Task 5 API
- Produces the implementations of these `Scm` methods:
  - `buildChangeSet`: delegate to a new `LocalGitRepository.buildChangeSet(updates: Update[], ref: string): Promise<ScmChangeSet>` (add it in this task, same logic as `LocalGitHub.buildChangeSet` but reading via `getFileContentsOnBranch`). Leave `LocalGitHub` untouched.
  - `createPullRequest(pr, target, message, updates, options)`:
    1. If `options.fork` is set → throw `ConfigurationError('forks are not supported on Azure DevOps', ...)`.
    2. If the changeset is empty → return the same `number: 0` placeholder that `LocalGitHub` returns.
    3. Otherwise: `commitChangeSet(changes, 'origin/'+target, message)` → `pushRef(sha, 'refs/heads/'+pr.headBranchName, {force: true})`.
    4. If an active PR from that source branch exists (`pullRequestIterator(target,'OPEN')`, matched on `headBranchName`), `updatePullRequest` it; otherwise `api.createPullRequest`.
    5. The body is truncated to `4000` as a safety net.
  - `updatePullRequest(number, releasePr, target, options)`:
    1. Commit and push as in create, with message = title, plus a `\n\nSigned-off-by: <signoffUser>` trailer when `signoffUser` is set.
    2. Body = `options.pullRequestOverflowHandler?.handleOverflow(releasePr) ?? body`, then sliced to `4000`.
    3. Then `api.updatePullRequest`.
  - `createFileOnNewBranch(filename, contents, newBranch, base)`: commit the single file on `origin/<base>`, force-push it, and return `` `${webUrl}?path=/${filename}&version=GB${newBranch}` ``.
  - `createRelease(release, options)`:
    1. `options.draft` → `ConfigurationError`.
    2. `git.createAnnotatedTag(release.tag.toString(), release.sha, release.notes)`.
    3. If the push is rejected with `/already exists/` → `DuplicateReleaseError(new RequestError('tag already exists', 422, {request: {method: 'POST', url: webUrl, headers: {}}}), tag)`.
    4. Ignore `prerelease`/`makeLatest`/`forceTag`, with a `logger.warn` when one is set.
    5. Return an `ScmRelease` shaped like the ones in Task 6.

- [ ] **Step 1: Write the failing tests** (fixture origin + fake fetch):
  - `createPullRequest pushes branch and opens PR`: origin has `refs/heads/release-please--branches--main` containing the updated file; fake fetch received `POST pullrequests` with `labels: [{name: 'autorelease: pending'}]`.
  - `createPullRequest updates existing active PR instead of creating`
  - `overflows long body on create`: use a `Manifest` built from a fixture with enough commits to make a body over 4000 chars, or call `FilePullRequestOverflowHandler.handleOverflow` with this Scm. Assert that branch `...--release-notes` exists in origin, and that the PR description is ≤ 4000 chars and contains `version=GB`.
  - `updatePullRequest adds signoff trailer`
  - `createRelease pushes annotated tag with notes as message`
  - `throws DuplicateReleaseError when tag exists`
  - `createPullRequest with fork throws ConfigurationError`
- [ ] **Step 2: Run them to verify they fail.** Expected: `not implemented`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** with `npx mocha build/test/azure-devops/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(azure-devops): implement pull request and release writes`

---

### Task 9: ADO changelog links + CLI wiring

**Files:**
- Create: `src/azure-devops/changelog-notes.ts`, `test/azure-devops/changelog-notes.ts`
- Modify: `src/bin/release-please.ts` (`GitHubArgs`, `gitHubOptions`, `buildGitHub`), `src/index.ts`
- Test: `test/cli.ts` (add cases)

**Interfaces:**
- Consumes: Task 6–8 `LocalAzureDevOps` (`webUrl`, `repository`), `DefaultChangelogNotes`
- Produces:
  ```ts
  export class AzureDevOpsChangelogNotes implements ChangelogNotes {
    constructor(scm: LocalAzureDevOps, options?: DefaultChangelogNotesOptions);
    buildNotes(commits: ConventionalCommit[], options: BuildNotesOptions): Promise<string>;
  }
  export function registerAzureDevOpsChangelogNotes(): void; // registerChangelogNotes('default', ...) and ('azure-devops', ...)
  ```
  Approach: call `DefaultChangelogNotes.buildNotes` with `host = collectionUrl`, `owner = '<project>/_git'`, `repository = repo` (URL-encode the project). Then post-process with these rewrites:
  | Default output | Rewritten |
  |---|---|
  | `<web>/commit/<sha>` | unchanged (already valid ADO) |
  | `<web>/compare/<a>...<b>` | `<web>/branchCompare?baseVersion=GT<a>&targetVersion=GT<b>` |
  | `<web>/issues/<n>` | `<collectionUrl>/<project>/_workitems/edit/<n>` |

  CLI changes:
  - `--provider` with choices `['github','azure-devops']`, default `'github'`.
  - With `azure-devops`: `--repo-url` must be an ADO URL, and `--token` falls back to `process.env.SYSTEM_ACCESSTOKEN`.
  - `buildGitHub` returns `LocalAzureDevOps.create({repoUrl, token, localRepoPath: argv.localPath, cloneDepth: argv.localCloneDepth})` and calls `registerAzureDevOpsChangelogNotes()`.
  - `index.ts` exports `LocalAzureDevOps` and `AzureDevOpsChangelogNotes`.
  - Add `release` as a yargs alias of the `github-release` command (`aliases: ['release']`), so ADO pipelines don't say "github".

- [ ] **Step 1: Write the failing tests**
  - `changelog rewrites compare link to branchCompare`: notes for `previousTag 'v1.0.0'`, `currentTag 'v1.1.0'` contain `https://dev.azure.com/acme/Platform/_git/svc/branchCompare?baseVersion=GTv1.0.0&targetVersion=GTv1.1.0`.
  - `changelog commit link is ADO commit url`: contains `https://dev.azure.com/acme/Platform/_git/svc/commit/abc123`.
  - `changelog issue reference links to work item`: the commit `fix: thing (#55)` produces `https://dev.azure.com/acme/Platform/_workitems/edit/55`.
  - CLI: `release-pr --provider azure-devops --repo-url https://dev.azure.com/acme/Platform/_git/svc --token t`. Stub `LocalAzureDevOps.create` with sinon and assert it was called with `repoUrl` and `token: 't'`.
  - CLI: `--provider azure-devops` with no `--token` and with `SYSTEM_ACCESSTOKEN=env-tok` → `create` is called with `token: 'env-tok'`.
  - CLI: `release --provider azure-devops ...` dispatches to the same handler as `github-release`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** with `npm test && npm run lint`. Expected: all pass, no lint errors.
- [ ] **Step 5: Commit** `feat(azure-devops): wire provider into CLI with ADO changelog links`

---

### Task 10: End-to-end test + usage docs

**Files:**
- Create: `test/azure-devops/e2e.ts`, `docs/azure-devops.md`
- Modify: `README.md` (one line linking to `docs/azure-devops.md`)

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Write the e2e test** (`describe('Azure DevOps e2e')`), using the fixture origin and a stateful fake fetch that stores created PRs in memory:
  1. Fixture: `release-please-config.json` (node, `packages: {'.': {}}`), `.release-please-manifest.json` `{".": "1.0.0"}`, tag `v1.0.0`, then commit `Merged PR 3: feat: add widget`.
  2. `Manifest.fromManifest(scm, 'main', ...)` + `createPullRequests()` → one PR, title `chore(main): release 1.1.0`, and `package.json` on the release branch in origin has version `1.1.0`.
  3. Simulate the merge: commit `Merged PR 4: chore(main): release 1.1.0` onto origin `main` with the branch contents, and mark PR 4 `completed` with `lastMergeCommit` set to that sha.
  4. A fresh `Manifest` + `createReleases()` → origin has annotated tag `v1.1.0` at the merge sha, and the fake fetch saw label `autorelease: pending` removed and `autorelease: tagged` added on PR 4.
- [ ] **Step 2: Run it.** Command: `npx mocha build/test/azure-devops/e2e.js`. Expected: PASS. Fix any gap it exposes in the owning task's file.
- [ ] **Step 3: Write `docs/azure-devops.md`** with these sections:
  1. **Quick start**: an `azure-pipelines.yml` with `checkout: self` + `persistCredentials: true` + `fetchDepth: 0`, then a Node 22 task running `npx release-please release-pr --provider azure-devops --repo-url $(Build.Repository.Uri) --local-path $(Build.SourcesDirectory) --token $(System.AccessToken)`, then `github-release` the same way.
  2. **Permissions** for `<Project> Build Service (<Org>)` on the repo: Read, Contribute, Create branch, Contribute to pull requests, Create tag. Bypass policies is **not** required. Include an `az devops security permission update` snippet for automation. Note the "Limit job authorization scope" setting, which changes the identity.
  3. **Branch policy guidance**: set the squash-merge commit message to the default `Merged PR <n>: <title>`, or to the PR title. Explain why conventional titles matter.
  4. **Differences from GitHub**: releases are annotated tags; PR bodies are capped at 4000 chars, with overflow to a `--release-notes` branch; no `changelog-type: github`; no forks; no draft releases; `#n` links to work items.
  5. **CI loops**: exclude `release-please--*` from CI triggers.
  6. **Troubleshooting**: 403 on push (permissions or identity scope); 400 on push (a duplicate auth header, so use `--local-path` with `persistCredentials`); shallow clone missing tags (`fetchDepth: 0`).
- [ ] **Step 4: Manual smoke test** against a scratch ADO repo, using a PAT:
  1. Run `release-pr`. Confirm the PR is created with the label and the description renders, including `<details>` blocks.
  2. Merge it with squash, then run `github-release`. Confirm the tag exists and the labels were swapped.
  3. Record the results in the PR description. **This step resolves Review Focus #1**: it confirms that labels come back in the PR list response.
- [ ] **Step 5: Commit** `docs(azure-devops): add usage guide and e2e test`

---

### Task 11: Publish the fork to an Azure Artifacts npm feed

**Files:**
- Modify: `package.json` (`name` → `@access/release-please`; registry supplied by `.npmrc` in the pipeline, not `publishConfig`)
- Create: `azure-pipelines.publish.yml`
- Modify: `docs/azure-devops.md` (the Quick start uses `npx @access/release-please`, plus a "Consuming from the feed" section with the `.npmrc` + `npmAuthenticate@0` task)

**Interfaces:**
- Produces: a pipeline triggered on tags `v*` that does `npm ci` → `npm run compile` → `npm test` → `npmAuthenticate@0` → `npm publish`.

- [ ] **Step 1:** Change the package name. Run `npm pack --dry-run`. Expected: the tarball name is `access-release-please-<version>.tgz` and it contains `build/src/bin/release-please.js`.
- [ ] **Step 2:** Write `azure-pipelines.publish.yml` as described in Interfaces. Lint it with `az pipelines validate` if it's available, or a YAML parse via `node -e "require('js-yaml').load(require('fs').readFileSync('azure-pipelines.publish.yml','utf8'))"`. Expected: no error.
- [ ] **Step 3:** Update the docs.
- [ ] **Step 4: Commit** `chore: publish fork to Azure Artifacts feed`

> The feed name and the scope are org decisions. Use `@access` as a placeholder, and flag it in the final PR description.

---

## Out of Scope (explicitly)

- An HTTP(S) proxy for ADO REST (Node `fetch` ignores `HTTPS_PROXY`). Add it if on-prem users need it.
- `!123` PR references in changelogs.
- Associating PRs with commits when teams use a custom merge message without the `Merged PR` prefix. Release detection then relies on tags, which matches upstream `LocalGitHub`.
- Proposing Tasks 1 and 3 upstream. Do that separately, once this lands.
