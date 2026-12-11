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
import * as child_process from 'child_process';
import {
  DEFAULT_GIT_IDENTITY,
  LocalGitRepository,
  redactUrlCredentials,
} from '../src/local-git-repository';
import {FileNotFoundError} from '../src/errors';
import {ScmChangeSet} from '../src/scm';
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

describe('LocalGitRepository plumbing writes', () => {
  let fixture: GitFixture;
  let repo: LocalGitRepository;

  const sh = (args: string[], cwd: string) =>
    child_process.execFileSync('git', args, {cwd}).toString().trim();

  before(async () => {
    fixture = await createGitFixture(
      [
        {message: 'feat: first', files: {'a.txt': 'one', 'gone.txt': 'bye'}},
        {
          message: 'feat: squash\n\nbody',
          files: {'b.txt': 'b', 'c/d.txt': 'd'},
        },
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

  it('commitChangeSet creates commit on top of base without touching worktree', async () => {
    const base = sh(['rev-parse', 'origin/main'], repo.cloneDir);
    const changes: ScmChangeSet = new Map([
      ['a.txt', {mode: '100644', content: 'two', originalContent: 'one'}],
      [
        'new.sh',
        {mode: '100755', content: '#!/bin/sh\n', originalContent: null},
      ],
    ]);
    const sha = await repo.commitChangeSet(changes, 'origin/main', 'chore: x');
    expect(sh(['show', `${sha}:a.txt`], repo.cloneDir)).to.equal('two');
    expect(sh(['ls-tree', sha, 'new.sh'], repo.cloneDir)).to.contain('100755');
    expect(sh(['rev-parse', `${sha}^`], repo.cloneDir)).to.equal(base);
    expect(sh(['status', '--porcelain'], repo.cloneDir)).to.equal('');
    expect(
      sh(['log', '-1', '--format=%an <%ae>', sha], repo.cloneDir)
    ).to.equal(`${DEFAULT_GIT_IDENTITY.name} <${DEFAULT_GIT_IDENTITY.email}>`);
  });

  it('commitChangeSet uses the identity argument', async () => {
    const sha = await repo.commitChangeSet(
      new Map([
        ['z.txt', {mode: '100644', content: 'z', originalContent: null}],
      ]),
      'origin/main',
      'chore: id',
      {name: 'Bot', email: 'bot@example.com'}
    );
    expect(
      sh(['log', '-1', '--format=%an <%ae> %cn', sha], repo.cloneDir)
    ).to.equal('Bot <bot@example.com> Bot');
  });

  it('commitChangeSet deletes file when content is null', async () => {
    const sha = await repo.commitChangeSet(
      new Map([
        ['gone.txt', {mode: '100644', content: null, originalContent: 'bye'}],
      ]),
      'origin/main',
      'chore: rm'
    );
    expect(
      sh(['ls-tree', '-r', '--name-only', sha], repo.cloneDir)
    ).to.not.contain('gone.txt');
    expect(sh(['ls-tree', '-r', '--name-only', sha], repo.cloneDir)).to.contain(
      'a.txt'
    );
  });

  it('pushRef force-updates remote branch', async () => {
    const ref = 'refs/heads/release-please--branches--main';
    const first = await repo.commitChangeSet(
      new Map([
        ['a.txt', {mode: '100644', content: '1', originalContent: 'one'}],
      ]),
      'origin/main',
      'chore: one'
    );
    const second = await repo.commitChangeSet(
      new Map([
        ['a.txt', {mode: '100644', content: '2', originalContent: 'one'}],
      ]),
      'origin/main',
      'chore: two'
    );
    await repo.pushRef(first, ref);
    expect(sh(['rev-parse', ref], fixture.originDir)).to.equal(first);
    await repo.pushRef(second, ref, {force: true});
    expect(sh(['rev-parse', ref], fixture.originDir)).to.equal(second);
  });

  it('createAnnotatedTag pushes tag', async () => {
    const sha = sh(['rev-parse', 'origin/main'], repo.cloneDir);
    await repo.createAnnotatedTag('v1.1.0', sha, 'Release v1.1.0');
    expect(
      sh(['cat-file', '-t', 'refs/tags/v1.1.0'], fixture.originDir)
    ).to.equal('tag');
  });

  it('createAnnotatedTag keeps Markdown headings in the message', async () => {
    const sha = sh(['rev-parse', 'origin/main'], repo.cloneDir);
    const notes =
      '## [1.1.0](https://example.com/compare)\n\n### Features\n\n* x';
    await repo.createAnnotatedTag('v1.2.0', sha, notes);
    const contents = child_process
      .execFileSync('git', ['tag', '-l', '--format=%(contents)', 'v1.2.0'], {
        cwd: fixture.originDir,
      })
      .toString();
    expect(contents.replace(/\n+$/, '')).to.equal(notes);
  });

  it('createAnnotatedTag rejects when remote tag exists', async () => {
    const sha = sh(['rev-parse', 'origin/main'], repo.cloneDir);
    let error: unknown;
    try {
      await repo.createAnnotatedTag('v1.0.0', sha, 'again');
    } catch (err) {
      error = err;
    }
    expect(error).to.be.instanceOf(Error);
    expect((error as Error).message).to.match(/already exists/);
  });

  it('changedFiles returns files of a squash commit', async () => {
    const sha = sh(['rev-parse', 'origin/main'], repo.cloneDir);
    expect((await repo.changedFiles(sha)).sort()).to.eql(['b.txt', 'c/d.txt']);
  });

  it('createAnnotatedTag succeeds over a stale local-only tag', async () => {
    const head = sh(['rev-parse', 'origin/main'], repo.cloneDir);
    const first = sh(['rev-parse', `${head}^`], repo.cloneDir);
    sh(['tag', '-a', 'v9.9.9', '-m', 'stale', first], repo.cloneDir);
    await repo.createAnnotatedTag('v9.9.9', head, 'real');
    expect(
      sh(['rev-parse', 'refs/tags/v9.9.9^{commit}'], fixture.originDir)
    ).to.equal(head);
  });

  it('changedFiles returns unicode and spaced paths unquoted', async () => {
    const sha = await repo.commitChangeSet(
      new Map([
        ['café.txt', {mode: '100644', content: 'c', originalContent: null}],
        [
          'dir with space/a.txt',
          {mode: '100644', content: 'a', originalContent: null},
        ],
      ]),
      'origin/main',
      'chore: unicode'
    );
    expect((await repo.changedFiles(sha)).sort()).to.eql([
      'café.txt',
      'dir with space/a.txt',
    ]);
  });

  it('commitChangeSet returns base sha for no-op changesets', async () => {
    const base = sh(['rev-parse', 'origin/main'], repo.cloneDir);
    expect(await repo.commitChangeSet(new Map(), 'origin/main', 'm')).to.equal(
      base
    );
    expect(
      await repo.commitChangeSet(
        new Map([
          ['a.txt', {mode: '100644', content: 'one', originalContent: 'one'}],
        ]),
        'origin/main',
        'm'
      )
    ).to.equal(base);
  });

  it('commitChangeSet handles file/directory conflicts', async () => {
    const sha = await repo.commitChangeSet(
      new Map([
        ['a.txt/b', {mode: '100644', content: 'x', originalContent: null}],
      ]),
      'origin/main',
      'chore: conflict'
    );
    expect(sh(['show', `${sha}:a.txt/b`], repo.cloneDir)).to.equal('x');
  });
});
