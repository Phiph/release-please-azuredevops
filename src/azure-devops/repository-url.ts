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

import {ConfigurationError} from '../errors';
import {redactUrlCredentials} from '../local-git-repository';

export interface AzureDevOpsRepoCoordinates {
  collectionUrl: string;
  project: string;
  repo: string;
}

/**
 * Parse an Azure DevOps (Services or Server) git remote URL.
 * Supports dev.azure.com, *.visualstudio.com and on-prem collection URLs.
 */
export function parseAzureDevOpsRepoUrl(
  url: string
): AzureDevOpsRepoCoordinates {
  const fail = (reason: string): never => {
    throw new ConfigurationError(
      `${reason}: ${redactUrlCredentials(url)}`,
      'core',
      redactUrlCredentials(url)
    );
  };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fail('Invalid Azure DevOps repository URL');
  }
  const marker = '/_git/';
  const idx = parsed.pathname.indexOf(marker);
  if (idx < 0) {
    return fail('Not an Azure DevOps repository URL (missing /_git/)');
  }
  const before = parsed.pathname
    .slice(0, idx)
    .split('/')
    .filter(s => s.length > 0);
  const repo = decodeURIComponent(
    parsed.pathname
      .slice(idx + marker.length)
      .split('/')[0]
      .replace(/\.git$/, '')
  );
  // org/_git/repo (no project segment): the project is named after the repo.
  const implicitProject =
    (parsed.hostname === 'dev.azure.com' && before.length === 1) ||
    (parsed.hostname.endsWith('.visualstudio.com') && before.length === 0);
  if (!repo || (before.length === 0 && !implicitProject)) {
    return fail('Azure DevOps repository URL is missing project or repo');
  }
  const project = implicitProject
    ? repo
    : decodeURIComponent(before[before.length - 1]);
  const collectionPath = (implicitProject ? before : before.slice(0, -1)).join(
    '/'
  );
  const collectionUrl = `${parsed.protocol}//${parsed.host}${
    collectionPath ? `/${collectionPath}` : ''
  }`;
  return {collectionUrl, project, repo};
}
