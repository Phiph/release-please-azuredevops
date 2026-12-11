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
import {LocalAzureDevOps} from '../../src/azure-devops/local-azure-devops';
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
    for await (const pr of scm.pullRequestIterator('main', 'MERGED', 10))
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
