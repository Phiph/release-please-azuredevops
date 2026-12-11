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

describe('AzureDevOpsApi pull requests', () => {
  const repoPath = '/acme/Platform/_apis/git/repositories/svc';
  const rawPr = (id: number, extra: Record<string, unknown> = {}) => ({
    pullRequestId: id,
    sourceRefName: 'refs/heads/release-please--branches--main',
    targetRefName: 'refs/heads/main',
    title: 'chore(main): release 1.0.0',
    description: 'body',
    status: 'completed',
    labels: [{name: 'autorelease: pending'}],
    lastMergeCommit: {commitId: 'mergesha'},
    lastMergeSourceCommit: {commitId: 'srcsha'},
    ...extra,
  });
  const page = (start: number, n: number) =>
    Array.from({length: n}, (_, i) => rawPr(start + i));

  it('pullRequestIterator maps completed PR', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/pullrequests$/,
        body: ({url}: {url: URL}) => ({
          value: url.searchParams.get('$skip') === '0' ? [rawPr(7)] : [],
        }),
      },
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    const out = [];
    for await (const pr of api.pullRequestIterator('main', 'MERGED')) {
      out.push(pr);
    }
    expect(out).to.deep.equal([
      {
        number: 7,
        headBranchName: 'release-please--branches--main',
        baseBranchName: 'main',
        title: 'chore(main): release 1.0.0',
        body: 'body',
        labels: ['autorelease: pending'],
        mergeCommitOid: 'mergesha',
        sha: 'mergesha',
        files: [],
      },
    ]);
    const q = f.calls[0].url.searchParams;
    expect(f.calls[0].url.pathname).to.equal(`${repoPath}/pullrequests`);
    expect(q.get('searchCriteria.status')).to.equal('completed');
    expect(q.get('searchCriteria.targetRefName')).to.equal('refs/heads/main');
    expect(q.get('$top')).to.equal('100');
  });

  it('pullRequestIterator omits mergeCommitOid unless completed', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/pullrequests$/,
        body: ({url}: {url: URL}) => ({
          value:
            url.searchParams.get('$skip') === '0'
              ? [rawPr(1, {status: 'active', description: undefined})]
              : [],
        }),
      },
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    const out = [];
    for await (const pr of api.pullRequestIterator('main')) {
      out.push(pr);
    }
    expect(out[0].mergeCommitOid).to.be.undefined;
    expect(out[0].sha).to.equal('srcsha');
    expect(out[0].body).to.equal('');
    expect(f.calls[0].url.searchParams.get('searchCriteria.status')).to.equal(
      'active'
    );
  });

  it('pullRequestIterator pages with $skip until empty page', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/pullrequests$/,
        body: ({url}: {url: URL}) => {
          const skip = Number(url.searchParams.get('$skip'));
          return {value: skip < 200 ? page(skip, 100) : []};
        },
      },
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    let count = 0;
    for await (const _ of api.pullRequestIterator('main')) {
      count++;
    }
    expect(count).to.equal(200);
    expect(f.calls.map(c => c.url.searchParams.get('$skip'))).to.deep.equal([
      '0',
      '100',
      '200',
    ]);
  });

  it('pullRequestIterator stops at maxResults', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/pullrequests$/,
        body: ({url}: {url: URL}) => ({
          value: page(Number(url.searchParams.get('$skip')), 100),
        }),
      },
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    let count = 0;
    for await (const _ of api.pullRequestIterator('main', 'OPEN', 5)) {
      count++;
    }
    expect(count).to.equal(5);
    expect(f.calls).to.have.length(1);
  });

  const listOnce = (raw: ReturnType<typeof rawPr>) => ({
    method: 'GET',
    path: /\/pullrequests$/,
    body: ({url}: {url: URL}) => ({
      value: url.searchParams.get('$skip') === '0' ? [raw] : [],
    }),
  });

  it('pullRequestIterator re-fetches a description truncated by the list', async () => {
    const full = 'x'.repeat(1200);
    const f = fakeFetch([
      listOnce(rawPr(7, {description: full.slice(0, 400)})),
      {
        method: 'GET',
        path: /\/pullrequests\/7$/,
        body: rawPr(7, {description: full}),
      },
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    const out = [];
    for await (const pr of api.pullRequestIterator('main', 'MERGED')) {
      out.push(pr);
    }
    expect(out).to.have.length(1);
    expect(out[0].body).to.equal(full);
    expect(out[0].mergeCommitOid).to.equal('mergesha');
    const gets = f.calls.filter(c =>
      c.url.pathname.endsWith('/pullrequests/7')
    );
    expect(gets).to.have.length(1);
    expect(f.calls).to.have.length(3);
  });

  it('pullRequestIterator does not re-fetch a short description', async () => {
    const short = 'y'.repeat(50);
    const f = fakeFetch([listOnce(rawPr(7, {description: short}))]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    const out = [];
    for await (const pr of api.pullRequestIterator('main', 'MERGED')) {
      out.push(pr);
    }
    expect(out[0].body).to.equal(short);
    expect(
      f.calls.filter(c => /\/pullrequests\/\d+$/.test(c.url.pathname))
    ).to.have.length(0);
    expect(f.calls).to.have.length(2);
  });

  it('getPullRequest and updatePullRequest map the response', async () => {
    const f = fakeFetch([
      {method: 'GET', path: /\/pullrequests\/9$/, body: rawPr(9)},
      {method: 'PATCH', path: /\/pullrequests\/9$/, body: rawPr(9)},
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    expect((await api.getPullRequest(9)).number).to.equal(9);
    await api.updatePullRequest(9, {title: 't', description: 'd'});
    expect(f.calls[1].method).to.equal('PATCH');
    expect(f.calls[1].body).to.deep.equal({title: 't', description: 'd'});
  });

  it('updatePullRequest opens a new PR when the old one is abandoned', async () => {
    // ADO refuses to edit abandoned PRs (GitHub allows editing closed ones).
    const notEditable = {
      message: 'TF401181: The pull request cannot be edited due to its state.',
      typeKey: 'GitPullRequestNotEditableException',
    };
    const f = fakeFetch([
      {
        method: 'PATCH',
        path: /\/pullrequests\/9$/,
        status: 400,
        body: notEditable,
      },
      // A single-PR GET carries no labels in the real service.
      {
        method: 'GET',
        path: /\/pullrequests\/9$/,
        body: rawPr(9, {status: 'abandoned', labels: undefined}),
      },
      {
        method: 'GET',
        path: /\/pullRequests\/9\/labels$/,
        body: {
          value: [
            {id: 'l1', name: 'autorelease: pending'},
            {id: 'l2', name: 'autorelease: snooze'},
          ],
        },
      },
      {
        method: 'POST',
        path: /\/pullrequests$/,
        body: rawPr(13, {status: 'active'}),
      },
      {
        method: 'PATCH',
        path: /\/pullrequests\/13$/,
        body: rawPr(13, {status: 'active'}),
      },
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    const pr = await api.updatePullRequest(9, {title: 't', description: 'd'});
    expect(pr.number).to.equal(13);
    expect(
      f.calls.map(
        c => `${c.method} ${c.url.pathname.split('/').slice(-2).join('/')}`
      )
    ).to.eql([
      'PATCH pullrequests/9',
      'GET pullrequests/9',
      'GET 9/labels',
      'POST svc/pullrequests',
      'PATCH pullrequests/13',
    ]);
    expect(f.calls[3].body).to.deep.equal({
      sourceRefName: 'refs/heads/release-please--branches--main',
      targetRefName: 'refs/heads/main',
      title: 't',
      description: 'd',
      isDraft: false,
      labels: [{name: 'autorelease: pending'}],
    });
  });

  it('updatePullRequest rethrows not-editable errors for PRs that are not abandoned', async () => {
    const f = fakeFetch([
      {
        method: 'PATCH',
        path: /\/pullrequests\/9$/,
        status: 400,
        body: {typeKey: 'GitPullRequestNotEditableException'},
      },
      {method: 'GET', path: /\/pullrequests\/9$/, body: rawPr(9)},
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    try {
      await api.updatePullRequest(9, {title: 't', description: 'd'});
      expect.fail('should throw');
    } catch (e) {
      expect((e as AzureDevOpsApiError).status).to.equal(400);
    }
    expect(f.calls.map(c => c.method)).to.eql(['PATCH', 'GET']);
  });

  it('createPullRequest sends refs/heads prefixed refs and labels', async () => {
    const f = fakeFetch([
      {method: 'POST', path: /\/pullrequests$/, body: rawPr(12)},
      {method: 'PATCH', path: /\/pullrequests\/12$/, body: rawPr(12)},
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    const pr = await api.createPullRequest({
      sourceBranch: 'rp-branch',
      targetBranch: 'main',
      title: 'T',
      description: 'D',
      labels: ['autorelease: pending'],
      draft: true,
    });
    expect(pr.number).to.equal(12);
    expect(f.calls[0].body).to.deep.equal({
      sourceRefName: 'refs/heads/rp-branch',
      targetRefName: 'refs/heads/main',
      title: 'T',
      description: 'D',
      isDraft: true,
      labels: [{name: 'autorelease: pending'}],
    });
    // ADO ignores completionOptions on create; it has to be a follow-up PATCH.
    expect(f.calls[1].method).to.equal('PATCH');
    expect(f.calls[1].body).to.deep.equal({
      completionOptions: {mergeStrategy: 'squash'},
    });
  });

  it('addLabels posts each label with the preview api version', async () => {
    const f = fakeFetch([
      {method: 'POST', path: /\/pullRequests\/5\/labels$/, body: {}},
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    await api.addLabels(5, ['a', 'b']);
    expect(f.calls.map(c => c.body)).to.deep.equal([{name: 'a'}, {name: 'b'}]);
    expect(f.calls[0].url.searchParams.get('api-version')).to.equal(
      '7.1-preview.1'
    );
  });

  it('removeLabels deletes by label id, never by name', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/pullRequests\/5\/labels$/,
        body: {
          value: [
            {id: 'aaa-1', name: 'autorelease: pending'},
            {id: 'bbb-2', name: 'other'},
          ],
        },
      },
      {
        method: 'DELETE',
        path: /\/pullRequests\/5\/labels\/aaa-1$/,
        status: 204,
      },
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    await api.removeLabels(5, ['autorelease: pending']);
    const deletes = f.calls.filter(c => c.method === 'DELETE');
    expect(deletes.map(c => c.url.pathname)).to.eql([
      '/acme/Platform/_apis/git/repositories/svc/pullRequests/5/labels/aaa-1',
    ]);
    for (const c of f.calls) {
      expect(c.url.searchParams.get('api-version')).to.equal('7.1-preview.1');
    }
  });

  it('removeLabels skips labels not on the PR', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/pullRequests\/5\/labels$/,
        body: {value: [{id: 'bbb-2', name: 'other'}]},
      },
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    await api.removeLabels(5, ['autorelease: pending']);
    expect(f.calls.map(c => c.method)).to.eql(['GET']);
  });

  it('removeLabels matches names case-insensitively', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/pullRequests\/5\/labels$/,
        body: {value: [{id: 'aaa-1', name: 'Autorelease: Pending'}]},
      },
      {method: 'DELETE', path: /\/labels\/aaa-1$/, status: 204},
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    await api.removeLabels(5, ['autorelease: pending']);
    expect(f.calls.map(c => c.method)).to.eql(['GET', 'DELETE']);
  });

  it('removeLabels ignores a 404 on delete (already removed)', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/pullRequests\/5\/labels$/,
        body: {value: [{id: 'aaa-1', name: 'x'}]},
      },
      {method: 'DELETE', path: /\/labels\/aaa-1$/, status: 404, body: {}},
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    await api.removeLabels(5, ['x']);
  });

  it('removeLabels rethrows non-404 errors', async () => {
    const f = fakeFetch([
      {
        method: 'GET',
        path: /\/pullRequests\/5\/labels$/,
        body: {value: [{id: 'aaa-1', name: 'x'}]},
      },
      {method: 'DELETE', path: /\/labels\/aaa-1$/, status: 403, body: {}},
    ]);
    const api = new AzureDevOpsApi({coordinates, token: 'tok', fetch: f});
    try {
      await api.removeLabels(5, ['x']);
      expect.fail('should throw');
    } catch (e) {
      expect((e as AzureDevOpsApiError).status).to.equal(403);
    }
  });

  it('createComment returns pullrequest web url', async () => {
    const f = fakeFetch([
      {method: 'POST', path: /\/pullRequests\/5\/threads$/, body: {id: 1}},
    ]);
    const api = new AzureDevOpsApi({
      coordinates: {...coordinates, project: 'My Proj'},
      token: 'tok',
      fetch: f,
    });
    const url = await api.createComment(5, 'hello');
    expect(url).to.equal(
      'https://dev.azure.com/acme/My%20Proj/_git/svc/pullrequest/5'
    );
    expect(api.pullRequestWebUrl(5)).to.equal(url);
    expect(f.calls).to.have.length(1);
    expect(f.calls[0].body).to.deep.equal({
      comments: [{parentCommentId: 0, content: 'hello', commentType: 1}],
      status: 1,
    });
  });
});
