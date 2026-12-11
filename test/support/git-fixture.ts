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
import * as os from 'os';
import * as path from 'path';
import * as child_process from 'child_process';
import * as util from 'util';

const execFile = util.promisify(child_process.execFile);

export interface FixtureCommit {
  message: string;
  /** Map of path to contents. A null value deletes the file. */
  files: Record<string, string | null>;
}

export interface GitFixture {
  originDir: string;
  workDir: string;
  shas: string[];
  cleanup(): Promise<void>;
}

export interface GitFixtureOptions {
  /** Map of annotated tag name to commit index. */
  tags?: Record<string, number>;
  defaultBranch?: string;
}

/**
 * Create a hermetic git fixture: a bare origin repository and a working
 * clone of it, with the given commits pushed to the default branch.
 */
export async function createGitFixture(
  commits: FixtureCommit[],
  options: GitFixtureOptions = {}
): Promise<GitFixture> {
  const defaultBranch = options.defaultBranch ?? 'main';
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'release-please-fixture-')
  );
  const originDir = path.join(root, 'origin.git');
  const workDir = path.join(root, 'work');
  const git = async (args: string[], cwd: string) =>
    (await execFile('git', args, {cwd})).stdout.trim();

  await execFile('git', [
    'init',
    '--bare',
    '--initial-branch',
    defaultBranch,
    originDir,
  ]);
  await execFile('git', ['clone', originDir, workDir]);
  await git(['checkout', '-B', defaultBranch], workDir);
  await git(['config', 'user.name', 'Fixture User'], workDir);
  await git(['config', 'user.email', 'fixture@example.com'], workDir);
  await git(['config', 'commit.gpgsign', 'false'], workDir);
  await git(['config', 'tag.gpgsign', 'false'], workDir);

  const shas: string[] = [];
  for (const commit of commits) {
    for (const [file, contents] of Object.entries(commit.files)) {
      const fullPath = path.join(workDir, file);
      if (contents === null) {
        await fs.promises.rm(fullPath, {force: true});
      } else {
        await fs.promises.mkdir(path.dirname(fullPath), {recursive: true});
        await fs.promises.writeFile(fullPath, contents);
      }
    }
    await git(['add', '--all'], workDir);
    await git(['commit', '--allow-empty', '-m', commit.message], workDir);
    shas.push(await git(['rev-parse', 'HEAD'], workDir));
  }

  for (const [tag, index] of Object.entries(options.tags ?? {})) {
    await git(['tag', '-a', tag, '-m', tag, shas[index]], workDir);
  }

  await git(['push', 'origin', defaultBranch], workDir);
  if (options.tags && Object.keys(options.tags).length) {
    await git(['push', 'origin', '--tags'], workDir);
  }

  return {
    originDir,
    workDir,
    shas,
    cleanup: () => fs.promises.rm(root, {recursive: true, force: true}),
  };
}
