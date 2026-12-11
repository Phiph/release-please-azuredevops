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
import * as child_process from 'child_process';
import * as path from 'path';
import * as util from 'util';
import {LocalAzureDevOps} from '../../src/azure-devops/local-azure-devops';
import {registerAzureDevOpsChangelogNotes} from '../../src/azure-devops/changelog-notes';
import {
  registerChangelogNotes,
  unregisterChangelogNotes,
} from '../../src/factories/changelog-notes-factory';
import {DefaultChangelogNotes} from '../../src/changelog-notes/default';
import {Manifest} from '../../src/manifest';
import {createGitFixture, GitFixture} from '../support/git-fixture';
import {fakeFetch, FakeFetch} from '../support/fake-fetch';

const execFile = util.promisify(child_process.execFile);

const REPO_URL = 'https://dev.azure.com/acme/Platform/_git/svc';
const REPO_API = '/acme/Platform/_apis/git/repositories/svc';
const RELEASE_BRANCH = 'release-please--branches--main--components--widget';
// The real PR list endpoint truncates descriptions to 400 characters.
const LIST_DESCRIPTION_LIMIT = 400;

const FEATURES = [
  'support configurable rendering pipelines for dashboard widgets',
  'allow widgets to subscribe to live telemetry streams',
  'add keyboard navigation across the widget grid',
  'export widget layouts as portable JSON documents',
  'cache widget queries per tenant to reduce backend load',
  'surface widget health checks in the status panel',
];
const LAST_FEATURE = FEATURES[0];

type Req = {url: URL; body: unknown};

interface FakePr {
  pullRequestId: number;
  sourceRefName: string;
  targetRefName: string;
  title: string;
  description: string;
  status: 'active' | 'completed' | 'abandoned';
  labels: {id: string; name: string}[];
  lastMergeCommit?: {commitId: string};
}

/** In-memory Azure DevOps pull request service. */
function fakeAzureDevOps(nextId: number) {
  const prs = new Map<number, FakePr>();
  const prId = (url: URL) => Number(url.pathname.split('/')[8]);
  const f = fakeFetch([
    {
      method: 'GET',
      path: new RegExp(`^${REPO_API}$`),
      body: {
        id: 'repo-id',
        defaultBranch: 'refs/heads/main',
        webUrl: REPO_URL,
        remoteUrl: REPO_URL,
      },
    },
    {
      method: 'GET',
      path: /\/pullrequests$/,
      body: ({url}: Req) => {
        const status = url.searchParams.get('searchCriteria.status');
        const target = url.searchParams.get('searchCriteria.targetRefName');
        const skip = Number(url.searchParams.get('$skip') ?? 0);
        const top = Number(url.searchParams.get('$top') ?? 100);
        const value = [...prs.values()]
          .filter(pr => pr.status === status && pr.targetRefName === target)
          .sort((a, b) => b.pullRequestId - a.pullRequestId)
          .slice(skip, skip + top)
          .map(pr => ({
            ...pr,
            description: pr.description.slice(0, LIST_DESCRIPTION_LIMIT),
          }));
        return {value};
      },
    },
    {
      method: 'POST',
      path: /\/pullrequests$/,
      body: ({body}: Req) => {
        const input = body as Omit<FakePr, 'pullRequestId' | 'status'>;
        const pr: FakePr = {
          ...input,
          pullRequestId: nextId++,
          status: 'active',
          labels: (input.labels ?? []).map((l, i) => ({
            id: `label-c${i}`,
            name: l.name,
          })),
        };
        prs.set(pr.pullRequestId, pr);
        return pr;
      },
    },
    {
      method: 'GET',
      path: /\/pullrequests\/\d+$/,
      body: ({url}: Req) => prs.get(prId(url)),
    },
    {
      method: 'PATCH',
      path: /\/pullrequests\/\d+$/,
      body: ({url, body}: Req) => {
        const pr = prs.get(prId(url))!;
        Object.assign(pr, body);
        return pr;
      },
    },
    {
      method: 'POST',
      path: /\/pullRequests\/\d+\/labels$/,
      body: ({url, body}: Req) => {
        const pr = prs.get(prId(url))!;
        const {name} = body as {name: string};
        if (!pr.labels.some(l => l.name === name)) {
          pr.labels.push({
            id: `label-${name.length}-${pr.labels.length}`,
            name,
          });
        }
        return {name};
      },
    },
    {
      method: 'GET',
      path: /\/pullRequests\/\d+\/labels$/,
      body: ({url}: Req) => ({value: prs.get(prId(url))!.labels}),
    },
    {
      method: 'DELETE',
      path: /\/pullRequests\/\d+\/labels\/[^/]+$/,
      status: 204,
      body: ({url}: Req) => {
        const pr = prs.get(prId(url))!;
        const labelId = decodeURIComponent(url.pathname.split('/').pop()!);
        pr.labels = pr.labels.filter(l => l.id !== labelId);
        return undefined;
      },
    },
    {
      method: 'POST',
      path: /\/pullRequests\/\d+\/threads$/,
      body: {id: 1},
    },
  ]);
  return {f, prs};
}

describe('Azure DevOps e2e', function () {
  // Real git subprocesses: ~3s idle, past mocha's 5s default under load.
  this.timeout(30000);
  let fixture: GitFixture;
  let root: string;
  const git = async (args: string[], cwd = fixture.workDir) =>
    (await execFile('git', args, {cwd})).stdout.trim();

  beforeEach(async () => {
    registerAzureDevOpsChangelogNotes();
    fixture = await createGitFixture(
      [
        {
          message: 'chore: init',
          files: {
            'release-please-config.json': JSON.stringify({
              'release-type': 'node',
              'include-component-in-tag': false,
              packages: {'.': {}},
            }),
            '.release-please-manifest.json': JSON.stringify({'.': '1.0.0'}),
            'package.json': JSON.stringify(
              {name: 'widget', version: '1.0.0'},
              null,
              2
            ),
          },
        },
        {
          message: 'Merged PR 3: feat: add widget',
          files: {'src/widget.ts': 'export const widget = 1;\n'},
        },
        // Enough entries to push the release PR body past the list limit.
        ...FEATURES.map((feature, i) => ({
          message: `Merged PR ${10 + i}: feat: ${feature}`,
          files: {[`src/feature-${i}.ts`]: `export const f${i} = 1;\n`},
        })),
      ],
      {tags: {'v1.0.0': 0}}
    );
    root = path.dirname(fixture.originDir);
  });

  afterEach(async () => {
    unregisterChangelogNotes('azure-devops');
    registerChangelogNotes(
      'default',
      options => new DefaultChangelogNotes(options)
    );
    await fixture.cleanup();
  });

  async function scmFor(f: FakeFetch, cloneName: string) {
    return LocalAzureDevOps.create({
      repoUrl: REPO_URL,
      token: 'tok',
      fetch: f,
      cloneUrlOverride: `file://${fixture.originDir}`,
      // Clone inside the fixture root so cleanup removes it.
      localRepoPath: path.join(root, cloneName),
    });
  }

  async function manifestFor(scm: LocalAzureDevOps) {
    return Manifest.fromManifest(
      scm,
      'main',
      'release-please-config.json',
      '.release-please-manifest.json'
    );
  }

  it('opens a release PR, then tags the squash-merged release', async () => {
    const {f, prs} = fakeAzureDevOps(4);

    // 1. release-pr
    const created = await (
      await manifestFor(await scmFor(f, 'clone-1'))
    ).createPullRequests();
    expect(created).to.have.length(1);
    expect(created[0]!.number).to.equal(4);
    expect(created[0]!.title).to.equal('chore(main): release 1.1.0');

    const pr = prs.get(4)!;
    expect(pr.sourceRefName).to.equal(`refs/heads/${RELEASE_BRANCH}`);
    expect(pr.labels.map(l => l.name)).to.eql(['autorelease: pending']);
    expect(pr.description).to.contain('add widget');
    // The last entry sits past the list limit, so only GET-by-id returns it.
    expect(pr.description.length).to.be.within(
      LIST_DESCRIPTION_LIMIT + 1,
      4000
    );
    expect(pr.description.indexOf(LAST_FEATURE)).to.be.greaterThan(
      LIST_DESCRIPTION_LIMIT
    );
    expect(pr.description).to.contain(
      `${REPO_URL}/branchCompare?baseVersion=GTv1.0.0&targetVersion=GTv1.1.0`
    );

    await git(['fetch', 'origin', RELEASE_BRANCH]);
    const releasePkg = JSON.parse(
      await git(['show', `origin/${RELEASE_BRANCH}:package.json`])
    );
    expect(releasePkg.version).to.equal('1.1.0');

    // 2. Simulate a squash merge of PR 4 onto main.
    await git(['checkout', `origin/${RELEASE_BRANCH}`, '--', '.']);
    await git([
      'commit',
      '--allow-empty',
      '-m',
      'Merged PR 4: chore(main): release 1.1.0',
    ]);
    const mergeSha = await git(['rev-parse', 'HEAD']);
    await git(['push', 'origin', 'main']);
    pr.status = 'completed';
    pr.lastMergeCommit = {commitId: mergeSha};

    // 3. release, from a fresh clone
    f.calls.length = 0;
    const releases = await (
      await manifestFor(await scmFor(f, 'clone-2'))
    ).createReleases();
    expect(releases).to.have.length(1);
    expect(releases[0]!.tagName).to.equal('v1.1.0');
    expect(releases[0]!.sha).to.equal(mergeSha);

    const tagType = await git(
      ['cat-file', '-t', 'refs/tags/v1.1.0'],
      fixture.originDir
    );
    expect(tagType).to.equal('tag');
    const taggedSha = await git(
      ['rev-parse', 'refs/tags/v1.1.0^{commit}'],
      fixture.originDir
    );
    expect(taggedSha).to.equal(mergeSha);
    const tagMessage = await git(
      ['tag', '-l', '--format=%(contents)', 'v1.1.0'],
      fixture.originDir
    );
    expect(tagMessage).to.contain('add widget');
    expect(tagMessage).to.contain(LAST_FEATURE);
    expect(tagMessage).to.match(/^### Features$/m);

    const labelCalls = f.calls
      .filter(c => /\/pullRequests\/4\/labels/.test(c.url.pathname))
      .map(c =>
        c.method === 'POST'
          ? `POST ${(c.body as {name: string}).name}`
          : `${c.method} ${c.url.pathname.split('/').pop()}`
      );
    // The pending label is removed by id (ADO rejects ':' in paths).
    expect(labelCalls).to.eql([
      'GET labels',
      'DELETE label-c0',
      'POST autorelease: tagged',
    ]);
    expect(pr.labels.map(l => l.name)).to.eql(['autorelease: tagged']);

    // 4. A second release-pr pass after the release is a no-op.
    const releaseRef = async () =>
      git(
        [
          'for-each-ref',
          '--format=%(objectname)',
          `refs/heads/${RELEASE_BRANCH}`,
        ],
        fixture.originDir
      );
    const refBefore = await releaseRef();
    f.calls.length = 0;
    const again = await (
      await manifestFor(await scmFor(f, 'clone-3'))
    ).createPullRequests();
    expect(again.filter(p => p !== undefined)).to.have.length(0);
    expect([...prs.keys()]).to.eql([4]);
    expect(f.calls.filter(c => c.method !== 'GET')).to.eql([]);
    expect(await releaseRef()).to.equal(refBefore);
  });
});
