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

import {afterEach, beforeEach, describe, it} from 'mocha';
import {expect} from 'chai';
import * as sinon from 'sinon';
import {
  LocalAzureDevOps,
  gitAuthEnv,
} from '../../src/azure-devops/local-azure-devops';
import {AzureDevOpsApi} from '../../src/azure-devops/api';
import {LocalGitRepository} from '../../src/local-git-repository';
import {ConfigurationError} from '../../src/errors';
import {parseConventionalCommits} from '../../src/commit';
import {createGitFixture, GitFixture} from '../support/git-fixture';
import {fakeFetch, FakeRoute} from '../support/fake-fetch';

const coordinates = {
  collectionUrl: 'https://dev.azure.com/acme',
  project: 'Platform',
  repo: 'svc',
};

describe('LocalAzureDevOps', () => {
  let fixture: GitFixture;

  beforeEach(async () => {
    fixture = await createGitFixture(
      [
        {message: 'chore: init', files: {'a.txt': 'a'}},
        {
          message: 'Merged PR 7: feat: add a\n\nBREAKING CHANGE: y',
          files: {'src/a.ts': 'x', 'package.json': '{"v":1}'},
        },
        {message: 'fix: direct push', files: {'b.txt': 'b'}},
      ],
      {tags: {'v1.0.0': 0, 'v1.1.0': 1}}
    );
  });
  afterEach(async () => {
    await fixture.cleanup();
  });

  function build(routes: FakeRoute[] = []) {
    const f = fakeFetch(routes);
    const api = new AzureDevOpsApi({coordinates, token: 't', fetch: f});
    const git = new LocalGitRepository(fixture.workDir);
    const scm = new LocalAzureDevOps(
      {owner: 'Platform', repo: 'svc', defaultBranch: 'main'},
      api,
      git
    );
    return {scm, f};
  }

  it('exposes coordinates, webUrl and body size', () => {
    const {scm} = build();
    expect(scm.maxPullRequestBodySize).to.equal(4000);
    expect(scm.coordinates).to.eql(coordinates);
    expect(scm.webUrl).to.be.a('string').and.not.empty;
  });

  it('commitsSince normalises merged PR commits', async () => {
    const {scm} = build();
    const commits = await scm.commitsSince('main', () => false);
    expect(commits[0].message).to.match(/^fix: direct push/);
    expect(commits[1].message).to.equal('feat: add a\n\nBREAKING CHANGE: y');
    expect(commits[1].pullRequest?.number).to.equal(7);
    expect(commits[1].pullRequest?.title).to.equal('feat: add a');
    expect(commits[1].pullRequest?.mergeCommitOid).to.equal(fixture.shas[1]);
    expect(commits[1].pullRequest?.baseBranchName).to.equal('main');
    expect(commits[0].pullRequest).to.be.undefined;
  });

  it('commitsSince output parses as conventional commits', async () => {
    const {scm} = build();
    const commits = await scm.commitsSince(
      'main',
      c => c.sha === fixture.shas[0]
    );
    const parsed = parseConventionalCommits(commits);
    expect(parsed.map(c => c.type)).to.eql(['fix', 'feat']);
    expect(parsed[1].breaking).to.be.true;
  });

  it('reads files via git', async () => {
    const {scm} = build();
    expect((await scm.getFileContents('a.txt')).parsedContent).to.equal('a');
    expect(await scm.getFileJson('package.json', 'main')).to.eql({v: 1});
    expect(await scm.findFilesByExtension('ts')).to.eql(['src/a.ts']);
    expect(await scm.findFilesByFilename('b.txt')).to.eql(['b.txt']);
    expect(await scm.findFilesByGlob('src/*.ts')).to.eql(['src/a.ts']);
  });

  it('tagIterator yields tags', async () => {
    const {scm} = build();
    const tags = [];
    for await (const t of scm.tagIterator()) tags.push(t.name);
    expect(tags).to.eql(['v1.1.0', 'v1.0.0']);
  });

  it('releaseIterator yields tags with ADO url', async () => {
    const {scm} = build();
    const releases = [];
    for await (const r of scm.releaseIterator()) releases.push(r);
    expect(releases.map(r => r.tagName)).to.eql(['v1.1.0', 'v1.0.0']);
    expect(releases[0].sha).to.equal(fixture.shas[1]);
    expect(releases[0].id).to.equal(0);
    expect(releases[0].url).to.equal(`${scm.webUrl}?version=GTv1.1.0`);
  });

  it('releaseIterator respects maxResults', async () => {
    const {scm} = build();
    const releases = [];
    for await (const r of scm.releaseIterator({maxResults: 1}))
      releases.push(r);
    expect(releases).to.have.length(1);
  });

  it('releaseIterator url-encodes the tag name', async () => {
    const other = await createGitFixture(
      [{message: 'chore: init', files: {'a.txt': 'a'}}],
      {tags: {'release/1.0': 0}}
    );
    try {
      const git = new LocalGitRepository(other.workDir);
      const api = new AzureDevOpsApi({
        coordinates,
        token: 't',
        fetch: fakeFetch([]),
      });
      const scm = new LocalAzureDevOps(
        {owner: 'Platform', repo: 'svc', defaultBranch: 'main'},
        api,
        git
      );
      const releases = [];
      for await (const r of scm.releaseIterator()) releases.push(r);
      expect(releases[0].url).to.equal(`${scm.webUrl}?version=GTrelease%2F1.0`);
    } finally {
      await other.cleanup();
    }
  });

  it('mergeCommitIterator without backfillFiles omits files', async () => {
    const {scm} = build();
    const commits = [];
    for await (const c of scm.mergeCommitIterator('main', {
      backfillFiles: false,
    }))
      commits.push(c);
    expect(commits[1].files).to.be.undefined;
    expect(commits[1].pullRequest?.files).to.eql([]);
  });

  it('commitsSince respects maxResults', async () => {
    const {scm} = build();
    const commits = await scm.commitsSince('main', () => false, {
      maxResults: 2,
    });
    expect(commits).to.have.length(2);
  });

  it('bodyless merged PR commit has just the title as message', async () => {
    const other = await createGitFixture([
      {message: 'chore: init', files: {'a.txt': 'a'}},
      {message: 'Merged PR 9: fix: x', files: {'c.txt': 'c'}},
    ]);
    try {
      const api = new AzureDevOpsApi({
        coordinates,
        token: 't',
        fetch: fakeFetch([]),
      });
      const scm = new LocalAzureDevOps(
        {owner: 'Platform', repo: 'svc', defaultBranch: 'main'},
        api,
        new LocalGitRepository(other.workDir)
      );
      const commits = await scm.commitsSince('main', () => false);
      expect(commits[0].message).to.equal('fix: x');
      expect(commits[0].pullRequest?.number).to.equal(9);
    } finally {
      await other.cleanup();
    }
  });

  it('pullRequestIterator defaults to merged status', async () => {
    const {scm, f} = build([
      {method: 'GET', path: /\/pullrequests$/, body: {value: []}},
    ]);
    for await (const _ of scm.pullRequestIterator('main')) {
      // none
    }
    expect(f.calls[0].url.searchParams.get('searchCriteria.status')).to.equal(
      'completed'
    );
  });

  it('pullRequestIterator yields empty files when merge commit is missing locally', async () => {
    const {scm} = build([
      {
        method: 'GET',
        path: /\/pullrequests$/,
        body: {
          value: [
            {
              pullRequestId: 8,
              sourceRefName: 'refs/heads/f',
              targetRefName: 'refs/heads/main',
              title: 't',
              status: 'completed',
              lastMergeCommit: {commitId: 'f'.repeat(40)},
            },
          ],
        },
      },
    ]);
    const prs = [];
    for await (const pr of scm.pullRequestIterator('main', 'MERGED', 1, true))
      prs.push(pr);
    expect(prs).to.have.length(1);
    expect(prs[0].files).to.eql([]);
  });

  it('pullRequestIterator does not touch git for open PRs', async () => {
    const {scm} = build([
      {
        method: 'GET',
        path: /\/pullrequests$/,
        body: {
          value: [
            {
              pullRequestId: 3,
              sourceRefName: 'refs/heads/f',
              targetRefName: 'refs/heads/main',
              title: 't',
              status: 'active',
            },
          ],
        },
      },
    ]);
    (scm as unknown as {git: unknown}).git = {
      changedFiles: () => {
        throw new Error('git must not be called');
      },
    };
    const prs = [];
    for await (const pr of scm.pullRequestIterator('main', 'OPEN', 10, true))
      prs.push(pr);
    expect(prs[0].files).to.eql([]);
  });

  it('pullRequestIterator fills files from merge commit when includeFiles', async () => {
    const {scm} = build([
      {
        method: 'GET',
        path: /\/pullrequests$/,
        body: {
          value: [
            {
              pullRequestId: 7,
              sourceRefName: 'refs/heads/f',
              targetRefName: 'refs/heads/main',
              title: 'feat: add a',
              status: 'completed',
              lastMergeCommit: {commitId: fixture.shas[1]},
            },
          ],
        },
      },
    ]);
    const withFiles = [];
    for await (const pr of scm.pullRequestIterator('main', 'MERGED', 10, true))
      withFiles.push(pr);
    expect(withFiles[0].files).to.have.members(['src/a.ts', 'package.json']);
    const without = [];
    for await (const pr of scm.pullRequestIterator('main', 'MERGED', 10, false))
      without.push(pr);
    expect(without[0].files).to.eql([]);
  });

  it('delegates comments and labels to the api with correct argument order', async () => {
    const {scm, f} = build([
      {method: 'POST', path: /\/pullRequests\/5\/threads$/, body: {id: 1}},
      {method: 'POST', path: /\/pullRequests\/5\/labels$/, body: {}},
      {method: 'DELETE', path: /\/pullRequests\/5\/labels\/.+$/, body: {}},
    ]);
    await scm.commentOnIssue('hello', 5);
    await scm.addIssueLabels(['x'], 5);
    await scm.removeIssueLabels(['x'], 5);
    expect(f.calls.map(c => c.method)).to.eql(['POST', 'POST', 'DELETE']);
    expect(JSON.stringify(f.calls[0].body)).to.contain('hello');
  });

  it('generateReleaseNotes throws ConfigurationError', async () => {
    const {scm} = build();
    let err: unknown;
    try {
      await scm.generateReleaseNotes('v1', 'main');
    } catch (e) {
      err = e;
    }
    expect(err).to.be.instanceOf(ConfigurationError);
    expect((err as Error).message).to.contain(
      'changelog-type "github" is not supported on Azure DevOps'
    );
  });
});

describe('LocalAzureDevOps.create', () => {
  const repoUrl = 'https://dev.azure.com/acme/Platform/_git/svc';
  const repoRoute = (defaultBranch: string): FakeRoute => ({
    method: 'GET',
    path: /\/_apis\/git\/repositories\/svc$/,
    body: {
      id: 'abc',
      defaultBranch,
      webUrl: repoUrl,
      remoteUrl: 'https://acme@dev.azure.com/acme/Platform/_git/svc',
    },
  });
  let fixture: GitFixture | undefined;
  afterEach(async () => {
    sinon.restore();
    await fixture?.cleanup();
    fixture = undefined;
  });

  it('gitAuthEnv builds an extraheader via env config', () => {
    const env = gitAuthEnv('tok', {});
    expect(env).to.eql({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(':tok').toString(
        'base64'
      )}`,
    });
  });

  it('gitAuthEnv appends after existing GIT_CONFIG entries', () => {
    const env = gitAuthEnv('tok', {GIT_CONFIG_COUNT: '2'});
    expect(env.GIT_CONFIG_COUNT).to.equal('3');
    expect(env.GIT_CONFIG_KEY_2).to.equal('http.extraheader');
    expect(env.GIT_CONFIG_VALUE_2).to.match(/^AUTHORIZATION: basic /);
    expect(env.GIT_CONFIG_KEY_0).to.be.undefined;
    expect(
      gitAuthEnv('tok', {GIT_CONFIG_COUNT: 'x'}).GIT_CONFIG_COUNT
    ).to.equal('1');
  });

  it('create throws for an empty repository without defaultBranch', async () => {
    const clone = sinon.stub(LocalGitRepository, 'clone');
    let err: unknown;
    try {
      await LocalAzureDevOps.create({
        repoUrl,
        token: 'tok',
        fetch: fakeFetch([
          {
            method: 'GET',
            path: /\/_apis\/git\/repositories\/svc$/,
            body: {id: 'abc', webUrl: repoUrl, remoteUrl: repoUrl},
          },
        ]),
      });
    } catch (e) {
      err = e;
    }
    expect(err).to.be.instanceOf(ConfigurationError);
    expect((err as Error).message).to.contain('no default branch');
    expect(clone.called).to.be.false;
  });

  it('create clones and uses ADO default branch', async () => {
    fixture = await createGitFixture(
      [{message: 'chore: init', files: {'a.txt': 'a'}}],
      {defaultBranch: 'develop'}
    );
    const scm = await LocalAzureDevOps.create({
      repoUrl,
      token: 'tok',
      fetch: fakeFetch([repoRoute('refs/heads/develop')]),
      cloneUrlOverride: `file://${fixture.originDir}`,
    });
    expect(scm.repository.defaultBranch).to.equal('develop');
    expect(scm.repository.owner).to.equal('Platform');
    expect(scm.repository.repo).to.equal('svc');
    const file = await scm.getFileContents('a.txt');
    expect(file.parsedContent).to.equal('a');
  });

  it('injects auth env when cloning to temp dir', async () => {
    const token = 's3cr3t-pat-xyz';
    const clone = sinon
      .stub(LocalGitRepository, 'clone')
      .resolves(new LocalGitRepository('/nowhere'));
    const lines: string[] = [];
    const sink = (...a: unknown[]) => void lines.push(a.join(' '));
    const logger = {
      error: sink,
      warn: sink,
      info: sink,
      debug: sink,
      trace: sink,
    };
    await LocalAzureDevOps.create({
      repoUrl,
      token,
      defaultBranch: 'main',
      cloneDepth: 5,
      logger,
      fetch: fakeFetch([repoRoute('refs/heads/develop')]),
    });
    const opts = clone.firstCall.args[0];
    expect(opts.env?.GIT_CONFIG_VALUE_0).to.match(/^AUTHORIZATION: basic /);
    expect(opts.defaultBranch).to.equal('main');
    expect(opts.cloneDepth).to.equal(5);
    expect(opts.logger).to.equal(logger);
    expect(opts.url).to.equal(
      'https://acme@dev.azure.com/acme/Platform/_git/svc'
    );
    expect(opts.url).to.not.contain(token);
    for (const v of Object.values(opts.env ?? {})) {
      expect(v).to.not.contain(token);
    }
    expect(lines.join('\n')).to.not.contain(token);
  });

  it('does not inject auth for existing checkout', async () => {
    const clone = sinon
      .stub(LocalGitRepository, 'clone')
      .resolves(new LocalGitRepository('/nowhere'));
    await LocalAzureDevOps.create({
      repoUrl,
      token: 'tok',
      localRepoPath: '/some/checkout',
      fetch: fakeFetch([repoRoute('refs/heads/develop')]),
    });
    const opts = clone.firstCall.args[0];
    expect(opts.env).to.be.undefined;
    expect(opts.localRepoPath).to.equal('/some/checkout');
    expect(opts.defaultBranch).to.equal('develop');
  });
});
