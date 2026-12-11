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
import {parseAzureDevOpsMergeSubject} from '../../src/azure-devops/merge-subject';

describe('parseAzureDevOpsMergeSubject', () => {
  it('parses a merged PR subject', () => {
    expect(
      parseAzureDevOpsMergeSubject('Merged PR 42: feat(api): add x')
    ).to.eql({pullRequestNumber: 42, title: 'feat(api): add x'});
  });
  it('returns undefined for plain subjects', () => {
    expect(parseAzureDevOpsMergeSubject('feat: plain')).to.be.undefined;
  });
  it('returns undefined for a non-numeric PR id', () => {
    expect(parseAzureDevOpsMergeSubject('Merged PR abc: x')).to.be.undefined;
  });
});
