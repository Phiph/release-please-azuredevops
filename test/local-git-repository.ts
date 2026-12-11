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
import {expect} from 'chai';
import {describe, it, before, after} from 'mocha';
import * as fs from 'fs';
import {
  LocalGitRepository,
  redactUrlCredentials,
} from '../src/local-git-repository';
import {FileNotFoundError} from '../src/errors';
import {createGitFixture, GitFixture} from './support/git-fixture';

describe('LocalGitRepository', () => {
  let fixture: GitFixture;
  let repo: LocalGitRepository;

  before(async () => {
    fixture = await createGitFixture(
      [
        {
          message: 'feat: first',
          files: {
            'a.txt': 'one',
            'package.json': '{}',
            'packages/x/package.json': '{}',
          },
        },
        {message: 'feat: second\n\nbody text', files: {'b.txt': 'two'}},
      ],
      {tags: {'v1.0.0': 0}}
    );
    repo = await LocalGitRepository.clone({
      url: `file://${fixture.originDir}`,
      defaultBranch: 'main',
    });
  });

  after(async () => {
    await fixture.cleanup();
    await fs.promises.rm(repo.cloneDir, {recursive: true, force: true});
  });

  it('clone() clones file:// origin into temp dir', async () => {
    const contents = await repo.getFileContentsOnBranch('a.txt', 'main');
    expect(contents.parsedContent).to.equal('one');
  });

  it('getFileContentsOnBranch throws FileNotFoundError for missing path', async () => {
    let error: unknown;
    try {
      await repo.getFileContentsOnBranch('missing.txt', 'main');
    } catch (err) {
      error = err;
    }
    expect(error).to.be.instanceOf(FileNotFoundError);
  });

  it('findFilesByGlobAndRef matches nested files', async () => {
    const files = await repo.findFilesByGlobAndRef('**/package.json', 'main');
    expect(files.sort()).to.eql(['package.json', 'packages/x/package.json']);
  });

  it('log yields newest first with subject, message and files', async () => {
    const commits = [];
    for await (const commit of repo.log('main', {includeFiles: true})) {
      commits.push(commit);
    }
    expect(commits).to.have.lengthOf(2);
    expect(commits[0].sha).to.equal(fixture.shas[1]);
    expect(commits[0].subject).to.equal('feat: second');
    expect(commits[0].message).to.equal('feat: second\n\nbody text');
    expect(commits[0].files).to.eql(['b.txt']);
  });

  it('log respects maxResults', async () => {
    const commits = [];
    for await (const commit of repo.log('main', {maxResults: 1})) {
      commits.push(commit);
    }
    expect(commits).to.have.lengthOf(1);
  });

  it('tags yields annotated tag pointing at commit sha', async () => {
    const tags = [];
    for await (const tag of repo.tags()) {
      tags.push(tag);
    }
    expect(tags).to.eql([{name: 'v1.0.0', sha: fixture.shas[0]}]);
  });

  describe('git()', () => {
    it('applies instance env on every call', async () => {
      const r = new LocalGitRepository(repo.cloneDir, {
        env: {GIT_AUTHOR_NAME: 'InstanceName'},
      });
      expect(await r.git(['var', 'GIT_AUTHOR_IDENT'])).to.contain(
        'InstanceName'
      );
      expect(await r.git(['var', 'GIT_AUTHOR_IDENT'])).to.contain(
        'InstanceName'
      );
    });

    it('lets per-call env override instance env', async () => {
      const r = new LocalGitRepository(repo.cloneDir, {
        env: {GIT_AUTHOR_NAME: 'InstanceName'},
      });
      const out = await r.git(['var', 'GIT_AUTHOR_IDENT'], {
        env: {GIT_AUTHOR_NAME: 'CallName'},
      });
      expect(out).to.contain('CallName');
      expect(out).to.not.contain('InstanceName');
    });

    it('passes input to stdin', async () => {
      const sha = (
        await repo.git(['hash-object', '-w', '--stdin'], {input: 'hello'})
      ).trim();
      expect(await repo.git(['cat-file', '-p', sha])).to.equal('hello');
    });
  });

  describe('credential redaction', () => {
    it('redactUrlCredentials strips userinfo', () => {
      expect(
        redactUrlCredentials('git clone https://user:secret@host/x.git ok')
      ).to.equal('git clone https://***@host/x.git ok');
      expect(redactUrlCredentials('https://token@host/x')).to.equal(
        'https://***@host/x'
      );
      expect(redactUrlCredentials('https://host/x@y')).to.equal(
        'https://host/x@y'
      );
    });

    it('clone failure does not leak credentials', async () => {
      let message = '';
      try {
        await LocalGitRepository.clone({
          url: 'https://user:secret@127.0.0.1:1/x.git',
          defaultBranch: 'main',
        });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).to.not.equal('');
      expect(message).to.not.contain('secret');
    });
  });
});
