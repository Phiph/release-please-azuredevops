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

import {BuildNotesOptions, ChangelogNotes} from '../changelog-notes';
import {ConventionalCommit} from '../commit';
import {DefaultChangelogNotes} from '../changelog-notes/default';
import {
  ChangelogNotesBuilder,
  registerChangelogNotes,
} from '../factories/changelog-notes-factory';
import {LocalAzureDevOps} from './local-azure-devops';

type DefaultChangelogNotesOptions = ConstructorParameters<
  typeof DefaultChangelogNotes
>[0];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds changelog notes with Azure DevOps links by rendering the default
 * (GitHub-shaped) notes against the ADO web URL, then rewriting the compare
 * and issue links that have no ADO equivalent at the same path.
 */
export class AzureDevOpsChangelogNotes implements ChangelogNotes {
  private readonly scm: LocalAzureDevOps;
  private readonly defaultNotes: DefaultChangelogNotes;

  constructor(scm: LocalAzureDevOps, options?: DefaultChangelogNotesOptions) {
    this.scm = scm;
    this.defaultNotes = new DefaultChangelogNotes(options);
  }

  async buildNotes(
    commits: ConventionalCommit[],
    options: BuildNotesOptions
  ): Promise<string> {
    const {collectionUrl, project, repo} = this.scm.coordinates;
    const encodedProject = encodeURIComponent(project);
    const notes = await this.defaultNotes.buildNotes(commits, {
      ...options,
      host: collectionUrl,
      owner: `${encodedProject}/_git`,
      repository: encodeURIComponent(repo),
    });
    const web = escapeRegExp(this.scm.webUrl);
    return notes
      .replace(
        new RegExp(`${web}/compare/([^\\s)]+?)\\.\\.\\.([^\\s)]+)`, 'g'),
        (_match, base: string, target: string) =>
          `${this.scm.webUrl}/branchCompare?baseVersion=GT${encodeURIComponent(
            base
          )}&targetVersion=GT${encodeURIComponent(target)}`
      )
      .replace(
        new RegExp(`${web}/issues/(\\d+)`, 'g'),
        `${collectionUrl}/${encodedProject}/_workitems/edit/$1`
      );
  }
}

export function registerAzureDevOpsChangelogNotes(): void {
  const builder: ChangelogNotesBuilder = options =>
    options.github instanceof LocalAzureDevOps
      ? new AzureDevOpsChangelogNotes(options.github, options)
      : new DefaultChangelogNotes(options);
  registerChangelogNotes('default', builder);
  registerChangelogNotes('azure-devops', builder);
}
