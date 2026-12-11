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

import {describe, it} from 'mocha';
import {expect} from 'chai';
import {parseAzureDevOpsRepoUrl} from '../../src/azure-devops/repository-url';
import {ConfigurationError} from '../../src/errors';

describe('parseAzureDevOpsRepoUrl', () => {
  const cases: Array<[string, string, string, string]> = [
    [
      'https://dev.azure.com/acme/Platform/_git/svc',
      'https://dev.azure.com/acme',
      'Platform',
      'svc',
    ],
    [
      'https://acme.visualstudio.com/Platform/_git/svc',
      'https://acme.visualstudio.com',
      'Platform',
      'svc',
    ],
    [
      'https://tfs.acme.local/tfs/Default/Platform/_git/svc',
      'https://tfs.acme.local/tfs/Default',
      'Platform',
      'svc',
    ],
    [
      'https://user@dev.azure.com/acme/My%20Proj/_git/svc',
      'https://dev.azure.com/acme',
      'My Proj',
      'svc',
    ],
    [
      'https://dev.azure.com/acme/_git/svc',
      'https://dev.azure.com/acme',
      'svc',
      'svc',
    ],
    [
      'https://dev.azure.com/acme/Platform/_git/svc/',
      'https://dev.azure.com/acme',
      'Platform',
      'svc',
    ],
    [
      'https://dev.azure.com/acme/Platform/_git/svc.git',
      'https://dev.azure.com/acme',
      'Platform',
      'svc',
    ],
    [
      'https://dev.azure.com/acme/Platform/_git/svc?version=GBmain',
      'https://dev.azure.com/acme',
      'Platform',
      'svc',
    ],
  ];
  for (const [input, collectionUrl, project, repo] of cases) {
    it(`parses ${input}`, () => {
      expect(parseAzureDevOpsRepoUrl(input)).to.eql({
        collectionUrl,
        project,
        repo,
      });
    });
  }

  it('throws ConfigurationError for non-ADO URLs', () => {
    expect(() => parseAzureDevOpsRepoUrl('https://github.com/a/b')).to.throw(
      ConfigurationError
    );
  });

  it('redacts credentials in the error', () => {
    try {
      parseAzureDevOpsRepoUrl('https://user:secret@github.com/a/b');
      expect.fail('should throw');
    } catch (e) {
      expect(e).to.be.instanceOf(ConfigurationError);
      expect((e as Error).message).to.not.include('secret');
    }
  });
});
