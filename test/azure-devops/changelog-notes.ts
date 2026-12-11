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

import {describe, it, afterEach} from 'mocha';
import {expect} from 'chai';
import {AzureDevOpsChangelogNotes} from '../../src/azure-devops/changelog-notes';
import {LocalAzureDevOps} from '../../src/azure-devops/local-azure-devops';
import {parseConventionalCommits} from '../../src/commit';
import {
  buildChangelogNotes,
  registerChangelogNotes,
  unregisterChangelogNotes,
} from '../../src/factories/changelog-notes-factory';
import {registerAzureDevOpsChangelogNotes} from '../../src/azure-devops/changelog-notes';
import {DefaultChangelogNotes} from '../../src/changelog-notes/default';

const COLLECTION = 'https://dev.azure.com/acme';
const WEB = `${COLLECTION}/Platform/_git/svc`;

function fakeScm(project = 'Platform'): LocalAzureDevOps {
  return {
    webUrl: `${COLLECTION}/${encodeURIComponent(project)}/_git/svc`,
    coordinates: {collectionUrl: COLLECTION, project, repo: 'svc'},
    repository: {owner: project, repo: 'svc', defaultBranch: 'main'},
  } as unknown as LocalAzureDevOps;
}

const buildOptions = {
  host: 'ignored',
  owner: 'ignored',
  repository: 'ignored',
  version: '1.1.0',
  previousTag: 'v1.0.0',
  currentTag: 'v1.1.0',
  targetBranch: 'main',
};

describe('AzureDevOpsChangelogNotes', () => {
  afterEach(() => {
    unregisterChangelogNotes('azure-devops');
    registerChangelogNotes(
      'default',
      options => new DefaultChangelogNotes(options)
    );
  });

  it('rewrites compare link to branchCompare', async () => {
    const commits = parseConventionalCommits([
      {sha: 'abc123', message: 'feat: add thing'},
    ]);
    const notes = await new AzureDevOpsChangelogNotes(fakeScm()).buildNotes(
      commits,
      buildOptions
    );
    expect(notes).to.contain(
      `${WEB}/branchCompare?baseVersion=GTv1.0.0&targetVersion=GTv1.1.0`
    );
    expect(notes).to.not.contain('/compare/');
  });

  it('commit link is ADO commit url', async () => {
    const commits = parseConventionalCommits([
      {sha: 'abc123', message: 'feat: add thing'},
    ]);
    const notes = await new AzureDevOpsChangelogNotes(fakeScm()).buildNotes(
      commits,
      buildOptions
    );
    expect(notes).to.contain(`${WEB}/commit/abc123`);
  });

  it('issue reference links to work item', async () => {
    const commits = parseConventionalCommits([
      {sha: 'abc123', message: 'fix: thing (#55)'},
    ]);
    const notes = await new AzureDevOpsChangelogNotes(fakeScm()).buildNotes(
      commits,
      buildOptions
    );
    expect(notes).to.contain(`${COLLECTION}/Platform/_workitems/edit/55`);
    expect(notes).to.not.contain('/issues/');
  });

  it('rewrites breaking change issue links to work items', async () => {
    const commits = parseConventionalCommits([
      {
        sha: 'abc123',
        message: 'feat: big\n\nBREAKING CHANGE: removed thing (#7)',
      },
    ]);
    const notes = await new AzureDevOpsChangelogNotes(fakeScm()).buildNotes(
      commits,
      buildOptions
    );
    expect(notes).to.contain(`${COLLECTION}/Platform/_workitems/edit/7`);
    expect(notes).to.not.contain('/issues/');
  });

  it('url-encodes project names with spaces', async () => {
    const commits = parseConventionalCommits([
      {sha: 'abc123', message: 'fix: thing (#55)'},
    ]);
    const notes = await new AzureDevOpsChangelogNotes(
      fakeScm('My Project')
    ).buildNotes(commits, buildOptions);
    expect(notes).to.contain(
      `${COLLECTION}/My%20Project/_git/svc/commit/abc123`
    );
    expect(notes).to.contain(`${COLLECTION}/My%20Project/_workitems/edit/55`);
    expect(notes).to.contain(
      `${COLLECTION}/My%20Project/_git/svc/branchCompare?baseVersion=GTv1.0.0&targetVersion=GTv1.1.0`
    );
  });

  it('encodes tag names in branchCompare', async () => {
    const commits = parseConventionalCommits([
      {sha: 'abc123', message: 'feat: add thing'},
    ]);
    const notes = await new AzureDevOpsChangelogNotes(fakeScm()).buildNotes(
      commits,
      {...buildOptions, previousTag: 'pkg@1.0.0', currentTag: 'pkg@1.1.0'}
    );
    expect(notes).to.contain('baseVersion=GTpkg%401.0.0');
    expect(notes).to.contain('targetVersion=GTpkg%401.1.0');
  });

  describe('registration', () => {
    it('registers azure-devops and default builders', () => {
      registerAzureDevOpsChangelogNotes();
      const scm = fakeScm();
      Object.setPrototypeOf(scm, LocalAzureDevOps.prototype);
      expect(
        buildChangelogNotes({type: 'azure-devops', github: scm})
      ).to.be.instanceOf(AzureDevOpsChangelogNotes);
      expect(
        buildChangelogNotes({type: 'default', github: scm})
      ).to.be.instanceOf(AzureDevOpsChangelogNotes);
    });

    it('falls back to default notes for non-ADO scm', () => {
      registerAzureDevOpsChangelogNotes();
      const notes = buildChangelogNotes({
        type: 'default',
        github: {} as never,
      });
      expect(notes).to.be.instanceOf(DefaultChangelogNotes);
      expect(notes).to.not.be.instanceOf(AzureDevOpsChangelogNotes);
    });
  });
});
