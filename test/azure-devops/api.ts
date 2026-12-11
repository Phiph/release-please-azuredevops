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
    opts?: {
      body?: unknown;
      query?: Record<string, string>;
      apiVersion?: string;
    }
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

  const respond =
    (status: number, body = '{}', headers: Record<string, string> = {}) =>
    async () =>
      new Response(status === 204 ? null : body, {status, headers});

  function sequence(...responders: Array<() => Promise<Response>>) {
    let i = 0;
    const f = (async () =>
      responders[Math.min(i++, responders.length - 1)]()) as typeof fetch;
    return {f, count: () => i};
  }

  it('encodes a project with spaces in the URL', async () => {
    const f = fakeFetch([{method: 'GET', path: /.*/, body: {}}]);
    const api = new TestApi({
      coordinates: {...coordinates, project: 'My Proj'},
      token: 'tok',
      fetch: f,
    });
    await api.call('GET', '/refs');
    expect(f.calls[0].url.pathname).to.equal(
      '/acme/My%20Proj/_apis/git/repositories/svc/refs'
    );
  });

  it('returns undefined for a 204', async () => {
    const f = fakeFetch([{method: 'DELETE', path: /.*/, status: 204}]);
    const api = new TestApi({coordinates, token: 'tok', fetch: f});
    expect(await api.call('DELETE', '/x')).to.equal(undefined);
  });

  it('surfaces AzureDevOpsApiError once retries are exhausted', async () => {
    const s = sequence(respond(503));
    const api = new TestApi({
      coordinates,
      token: 'tok',
      fetch: s.f,
      sleep: async () => {},
    });
    try {
      await api.call('GET', '/refs');
      expect.fail('should throw');
    } catch (e) {
      expect(e).to.be.instanceOf(AzureDevOpsApiError);
      expect((e as AzureDevOpsApiError).status).to.equal(503);
    }
    expect(s.count()).to.equal(4);
  });

  it('honours Retry-After and caps it', async () => {
    const delays: number[] = [];
    const s = sequence(
      respond(429, '{}', {'Retry-After': '1'}),
      respond(429, '{}', {'Retry-After': '120'}),
      respond(200)
    );
    const api = new TestApi({
      coordinates,
      token: 'tok',
      fetch: s.f,
      sleep: async ms => {
        delays.push(ms);
      },
    });
    await api.call('GET', '/refs');
    expect(delays).to.eql([1000, 30000]);
  });

  it('uses exponential backoff without Retry-After (single delay)', async () => {
    const delays: number[] = [];
    const s = sequence(respond(503), respond(503), respond(200));
    const api = new TestApi({
      coordinates,
      token: 'tok',
      fetch: s.f,
      retryMinTimeoutMs: 10,
      sleep: async ms => {
        delays.push(ms);
      },
    });
    await api.call('GET', '/refs');
    expect(delays).to.eql([10, 20]);
  });

  it('sends a JSON body with PATCH', async () => {
    const f = fakeFetch([{method: 'PATCH', path: /.*/, body: {}}]);
    const api = new TestApi({coordinates, token: 'tok', fetch: f});
    await api.call('PATCH', '/pullrequests/1', {body: {title: 'x'}});
    expect(f.calls[0].headers.get('content-type')).to.equal('application/json');
    expect(f.calls[0].body).to.eql({title: 'x'});
  });

  it('supports DELETE', async () => {
    const f = fakeFetch([{method: 'DELETE', path: /.*/, body: {}}]);
    const api = new TestApi({coordinates, token: 'tok', fetch: f});
    await api.call('DELETE', '/refs');
    expect(f.calls[0].method).to.equal('DELETE');
  });

  it('allows an apiVersion override', async () => {
    const f = fakeFetch([{method: 'GET', path: /.*/, body: {}}]);
    const api = new TestApi({coordinates, token: 'tok', fetch: f});
    await api.call('GET', '/x', {apiVersion: '7.1-preview.1'});
    expect(f.calls[0].url.searchParams.get('api-version')).to.equal(
      '7.1-preview.1'
    );
  });

  it('does not retry a POST on 502', async () => {
    const s = sequence(respond(502), respond(200));
    const api = new TestApi({
      coordinates,
      token: 'tok',
      fetch: s.f,
      sleep: async () => {},
    });
    try {
      await api.call('POST', '/pullrequests', {body: {}});
      expect.fail('should throw');
    } catch (e) {
      expect((e as AzureDevOpsApiError).status).to.equal(502);
    }
    expect(s.count()).to.equal(1);
  });

  it('retries a POST on 503 and a GET on 502', async () => {
    const post = sequence(respond(503), respond(200));
    const get = sequence(respond(502), respond(200));
    const opts = {coordinates, token: 'tok', sleep: async () => {}};
    await new TestApi({...opts, fetch: post.f}).call('POST', '/x', {body: {}});
    await new TestApi({...opts, fetch: get.f}).call('GET', '/x');
    expect(post.count()).to.equal(2);
    expect(get.count()).to.equal(2);
  });

  it('rejects a 203 response', async () => {
    const s = sequence(respond(203, '{}'));
    const api = new TestApi({coordinates, token: 'tok', fetch: s.f});
    try {
      await api.call('GET', '/x');
      expect.fail('should throw');
    } catch (e) {
      expect(e).to.be.instanceOf(AzureDevOpsApiError);
      expect((e as AzureDevOpsApiError).status).to.equal(203);
    }
  });

  it('rejects a 200 HTML sign-in page', async () => {
    const s = sequence(
      respond(200, '<html></html>', {'Content-Type': 'text/html'})
    );
    const api = new TestApi({coordinates, token: 'tok', fetch: s.f});
    try {
      await api.call('GET', '/x');
      expect.fail('should throw');
    } catch (e) {
      expect(e).to.be.instanceOf(AzureDevOpsApiError);
      expect((e as AzureDevOpsApiError).status).to.equal(200);
    }
  });

  it('rejects a 2xx body that is not JSON', async () => {
    const s = sequence(respond(200, 'not json'));
    const api = new TestApi({coordinates, token: 'tok', fetch: s.f});
    try {
      await api.call('GET', '/x');
      expect.fail('should throw');
    } catch (e) {
      expect(e).to.be.instanceOf(AzureDevOpsApiError);
    }
  });
});
