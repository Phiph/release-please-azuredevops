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
import {AzureDevOpsApi, AzureDevOpsApiError} from '../../src/azure-devops/api';
import {fakeFetch} from '../support/fake-fetch';

const coordinates = {
  collectionUrl: 'https://dev.azure.com/acme',
  project: 'Platform',
  repo: 'svc',
};

class TestApi extends AzureDevOpsApi {
  call<T>(
    method: string,
    path: string,
    opts?: {query?: Record<string, string>}
  ) {
    return this.request<T>(method, path, opts);
  }
}

describe('AzureDevOpsApi', () => {
  it('getRepository strips refs/heads/ from defaultBranch', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/_apis\/git\/repositories\/svc$/,
        body: {
          id: 'abc',
          defaultBranch: 'refs/heads/main',
          webUrl: 'https://dev.azure.com/acme/Platform/_git/svc',
          remoteUrl: 'https://acme@dev.azure.com/acme/Platform/_git/svc',
        },
      },
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    const info = await api.getRepository();
    expect(info.defaultBranch).to.equal('main');
    expect(info.id).to.equal('abc');
    expect(f.calls[0].url.pathname).to.equal(
      '/acme/Platform/_apis/git/repositories/svc'
    );
  });

  it('request sends Basic auth with empty username', async () => {
    const f = fakeFetch([{method: 'GET', path: /.*/, body: {}}]);
    const api = new TestApi({coordinates, token: 'tok', fetch: f});
    await api.call('GET', '/refs');
    expect(f.calls[0].headers.get('authorization')).to.equal(
      'Basic ' + Buffer.from(':tok').toString('base64')
    );
  });

  it('request appends api-version=7.1', async () => {
    const f = fakeFetch([{method: 'GET', path: /.*/, body: {}}]);
    const api = new TestApi({coordinates, token: 'tok', fetch: f});
    await api.call('GET', '/refs', {query: {filter: 'heads/'}});
    expect(f.calls[0].url.searchParams.get('api-version')).to.equal('7.1');
    expect(f.calls[0].url.searchParams.get('filter')).to.equal('heads/');
  });

  it('request retries on 503 then succeeds', async () => {
    let count = 0;
    const flaky = (async () => {
      count++;
      return count === 1
        ? new Response('{}', {status: 503, headers: {'Retry-After': '0'}})
        : new Response('{"ok":true}', {status: 200});
    }) as unknown as typeof fetch;
    const api = new TestApi({
      coordinates,
      token: 'tok',
      fetch: flaky,
      retryMinTimeoutMs: 1,
    });
    const res = await api.call<{ok: boolean}>('GET', '/refs');
    expect(res.ok).to.equal(true);
    expect(count).to.equal(2);
  });

  it('request throws AzureDevOpsApiError on 404 without leaking token', async () => {
    const f = fakeFetch([
      {method: 'GET', path: /.*/, status: 404, body: {message: 'nope'}},
    ]);
    const api = new TestApi({coordinates, token: 'tok', fetch: f});
    try {
      await api.call('GET', '/refs');
      expect.fail('should throw');
    } catch (e) {
      expect(e).to.be.instanceOf(AzureDevOpsApiError);
      const err = e as AzureDevOpsApiError;
      expect(err.status).to.equal(404);
      expect(err.message).to.include('GET');
      expect(err.message).to.include('/refs');
      expect(err.message).to.not.include('tok');
      expect(f.calls.length).to.equal(1);
    }
  });
});
