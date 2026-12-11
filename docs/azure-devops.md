# Azure DevOps

release-please can run against Azure Repos (Azure DevOps Services, and Server
collection URLs) with `--provider azure-devops`. Repository reads and writes go
through a local git clone. Pull requests, labels and comments go through the
Azure DevOps REST API.

This fork is published to the public npm registry as
[`@phiph/release-please-ado`](https://www.npmjs.com/package/@phiph/release-please-ado).
It installs the same `release-please` command as upstream.

## Quick start

`azure-pipelines.yml` on the default branch:

```yaml
trigger:
  branches:
    include: [main]

pool:
  vmImage: ubuntu-latest

steps:
  - checkout: self
    persistCredentials: true # reuse the job's auth header for git push
    fetchDepth: 0 # full history
    fetchTags: true # release detection relies on tags

  - task: UseNode@1
    inputs:
      version: '22.x'

  # Install once, up front (see notes). Pin the version you've tested.
  - script: npm install -g @phiph/release-please-ado@17.12.0-ado.4
    displayName: Install release-please

  - script: >
      release-please github-release
      --provider azure-devops
      --repo-url $(Build.Repository.Uri)
      --local-path $(Build.SourcesDirectory)
    displayName: Tag merged release PRs
    env:
      SYSTEM_ACCESSTOKEN: $(System.AccessToken)

  - script: >
      release-please release-pr
      --provider azure-devops
      --repo-url $(Build.Repository.Uri)
      --local-path $(Build.SourcesDirectory)
    displayName: Open or update release PR
    env:
      SYSTEM_ACCESSTOKEN: $(System.AccessToken)
```

Notes:

- Don't use `npx release-please`. npx resolves the bin name to upstream
  `release-please` from the registry, which has no `--provider` flag and fails
  with "Unknown argument: provider". Install `@phiph/release-please-ado`
  globally (as above) or run `npx -p @phiph/release-please-ado release-please`.
- `release` is an alias for `github-release`.
- The token comes from the `SYSTEM_ACCESSTOKEN` env var, mapped on each
  step. Keep it out of argv, where it would show up in process listings and
  logs. `--token <PAT>` is the alternative for running with a PAT outside
  pipelines (or use `SYSTEM_ACCESSTOKEN=<PAT>` there too).
- Run `github-release` before `release-pr`. `release-pr` aborts while a merged
  release PR is still untagged, so the reverse order costs you an extra
  pipeline run after every release.
- `--local-path` reuses the pipeline checkout. release-please runs
  `git fetch`, `git checkout <branch>` and `git reset --hard origin/<branch>`
  there, so don't run it in a workspace that has uncommitted build output you
  need. If your org proxies npm through an Azure Artifacts feed with
  `npmAuthenticate`, install release-please before either release-please step:
  the reset reverts the tracked `.npmrc` the task wrote credentials into.
- You still need `release-please-config.json` and
  `.release-please-manifest.json` in the repo. See
  [manifest-releaser.md](manifest-releaser.md).

More pipelines (publish on release, monorepo outputs, Docker, floating tags,
PR validation): [azure-devops-examples.md](azure-devops-examples.md).

## Publishing the fork

Public npm, from a clean checkout of the release commit:

```sh
npm ci && npm test
npm publish   # publishConfig sets --access public and the npmjs registry
```

Azure Artifacts feed versions can never be reused, and the same is effectively
true on npm (unpublish is limited after 72 hours), so bump the `-ado.N`
prerelease suffix for every publish.

[`azure-pipelines.publish.yml`](../azure-pipelines.publish.yml) is an
alternative that publishes to an internal Azure Artifacts feed when a `v*` tag
is pushed. Set the pipeline variable `ARTIFACTS_FEED_URL` to the feed's npm
registry URL and give the build identity the Feed Publisher (Contributor) role
on the feed. Remove `publishConfig` from `package.json` first, or it will
override the feed registry.

## Permissions

Grant these to the build identity on the repository (Project settings >
Repositories > _repo_ > Security):

| Permission                  | Why                                               |
| --------------------------- | ------------------------------------------------- |
| Read                        | Clone, fetch, read config and history             |
| Contribute                  | Push commits to the release branch                |
| Create branch               | Create `release-please--*` and `*--release-notes` |
| Contribute to pull requests | Create and update PRs, labels and comments        |
| Create tag                  | Push the annotated release tag                    |
| Force push (conditional)    | Re-push the release branch on update (see below)  |

**Bypass policies is not required.** release-please never pushes to a
protected branch. It pushes only its own branches and tags. The release itself
lands through a normal PR completion.

**Force push (conditional).** Updating an open release PR force-pushes the
`release-please--*` branch. Azure Repos grants a branch's creator Force push
on the branches they create (verify for your org). So you only need to grant
it when the build identity did **not** create the branch, for example when
someone pushed it by hand or the pipeline identity changed. If you do grant
it, scope it to the `release-please--*` branches rather than the whole repo.
Branch permissions apply per branch (or per branch folder), and
`release-please--*` isn't a folder, so grant it on each existing release
branch.

**Which identity?** It depends on the pipeline setting **Limit job
authorization scope to current project** (Project settings > Pipelines >
Settings, and the org-level equivalent):

- On (the default for new orgs): `<Project> Build Service (<Org>)`
- Off: `Project Collection Build Service (<Org>)`

Grant the permissions to whichever identity your pipelines actually run as.
Granting them to the wrong one is the most common cause of a 403 on push.

### Automating the grant

> **Verify for your org.** The namespace ID and bit values below are the
> documented values for the Git Repositories security namespace, but confirm
> them with the `namespace show` command before you rely on them.

```bash
ORG=https://dev.azure.com/<org>
PROJECT_ID=<project-guid>   # az devops project show -p <Project> --query id -o tsv
REPO_ID=<repo-guid>         # az repos show -r <repo> -p <Project> --query id -o tsv

# Look up the Git Repositories namespace and its permission bits.
NS_ID=$(az devops security permission namespace list --org "$ORG" \
  --query "[?name=='Git Repositories'].namespaceId | [0]" -o tsv)
az devops security permission namespace show --id "$NS_ID" --org "$ORG" \
  --query "[0].actions[].{name:name, bit:bit}" -o table

# Expected bits (verify with the table above):
#   GenericRead=2  GenericContribute=4  ForcePush=8  CreateBranch=16
#   CreateTag=32   PullRequestContribute=16384
# Force push is left out on purpose; see the branch-scoped option below.
ALLOW=$((2 + 4 + 16 + 32 + 16384))

# SUBJECT: the build identity's graph subject descriptor (starts "svc.").
# The identity descriptor ("Microsoft.TeamFoundation.ServiceIdentity;...")
# fails with "descriptors element.IdentityType". Look up the identity id
# (Identities REST API, searchFilter=General, filterValue
# "<Project> Build Service (<Org>)"), then resolve it:
#   GET https://vssps.dev.azure.com/<org>/_apis/graph/descriptors/<identity id>?api-version=7.1-preview.1
az devops security permission update \
  --org "$ORG" \
  --id "$NS_ID" \
  --subject "$SUBJECT" \
  --token "repoV2/$PROJECT_ID/$REPO_ID" \
  --allow-bit "$ALLOW"

# Optional, only if needed (see "Force push (conditional)"): grant ForcePush
# on a single release branch. Verify for your org: branch tokens are
# repoV2/<projId>/<repoId>/refs/heads/<hex-encoded-branch>, where each path
# segment of the branch name is hex-encoded (UTF-16LE).
# BRANCH=release-please--branches--main
# HEX=$(printf '%s' "$BRANCH" | iconv -t UTF-16LE | xxd -p | tr -d '\n')
# az devops security permission update \
#   --org "$ORG" --id "$NS_ID" --subject "$SUBJECT" \
#   --token "repoV2/$PROJECT_ID/$REPO_ID/refs/heads/$HEX" \
#   --allow-bit 8
```

## Branch policy guidance

release-please builds the changelog from conventional commit subjects on the
target branch. With squash merge, each PR's title becomes its commit subject, so
**PR titles must be conventional commits** (`feat: ...`, `fix(api): ...`).
A title like `Update widget` won't show up in the changelog and won't bump the
version.

- Use **squash merge** on the target branch (Branch policies > Limit merge
  types).
- Keep the default completion message, `Merged PR <n>: <title>`. release-please
  strips the `Merged PR <n>: ` prefix, so the commit still parses as a
  conventional commit and keeps its PR association (used by, for example,
  `BEGIN_COMMIT_OVERRIDE` in the PR description). Changelog entries link to
  the commit, not the PR. Replacing the first line with the bare PR title
  also parses, but you lose the PR association. Don't hand-edit the first
  line into something non-conventional.
- Enforce conventional titles with a PR status check or a build validation
  step. Azure Repos has no built-in title lint.
- If you apply branch policies by wildcard (for example `*`), exclude
  `release-please--*` and `*--release-notes`. Otherwise the build identity
  can't push to them without Bypass policies.

## Differences from GitHub

| Area            | Azure DevOps behaviour                                                                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Releases        | No release object. A release is an **annotated tag** on the merge commit, and its message holds the full release notes, including headings. Release links point to `_git/<repo>?version=GT<tag>`. |
| Release flags   | `draft: true` is an error. `prerelease`, `make-latest` and `force-tag` are ignored with a warning.                                                                     |
| PR body size    | Capped at **4000 chars**. Longer notes are written to `release-notes.md` on a `<release-branch>--release-notes` branch, and the PR links to it.                         |
| Changelog type  | `changelog-type: github` is not supported (there's no release-notes generator). Use the default.                                                                       |
| Forks           | Not supported. `fork: true` is an error.                                                                                                                               |
| Labels          | Map to Azure DevOps PR tags (`autorelease: pending` / `autorelease: tagged`).                                                                                          |
| `#n` references | Link to **work items** (`_workitems/edit/n`), not PRs. Compare links use `branchCompare`.                                                                              |
| Snoozing        | Abandon the release PR and add `autorelease: snooze`. ADO can't edit abandoned PRs, so when new changes land release-please opens a **replacement** release PR (same labels, minus snooze) instead of editing the old one. GitHub reaches the same state one run later. |
| Merge strategy  | New release PRs preselect **squash** in the completion dialog. ADO's squash message is `Merged PR <n>: <title>` plus the PR description, so `BREAKING CHANGE:` and `Release-As:` footers go in the **description**. |
| CLI completion  | `az repos pr update --status completed` uses "Merge pull request N from …" as the message, not the title. Pass `--merge-commit-message "<conventional title>"` for feature PRs, or complete in the web UI. |

## CI loops

release-please pushes `release-please--*` (and `*--release-notes`) branches
using the build identity. A trigger filtered to specific branches (like
`include: [main]` in the quick start) already ignores them. The exclude only
matters if your trigger is a wildcard or has no branch filter:

```yaml
trigger:
  branches:
    include: ['*']
    exclude: ['release-please--*', '*--release-notes']
```

- PR validation (branch policy build validation) still runs on the release PR.
  That's usually what you want.
- If your pipelines trigger on tags, the pushed `v*` tag starts them too. That
  can be your publish trigger. Otherwise exclude tags.
- YAML `trigger` only applies on the branch where the YAML lives. Classic
  pipelines and other YAML pipelines in the same repo need their own excludes.

## Troubleshooting

| Symptom                                                 | Cause and fix                                                                                                                                                                                                         |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `403` on `git push`                                     | Missing permission, or you granted it to the wrong identity. Check the table above and **Limit job authorization scope**.                                                                                             |
| Push rejected when updating an existing release PR     | Non-fast-forward push refused because the build identity can't force-push that branch (it didn't create it). Grant Force push on the `release-please--*` branch; see [Permissions](#permissions). |
| `400` on `git push` / fetch                             | Duplicate `Authorization` header: the checkout's persisted header plus release-please's own. Pass `--local-path $(Build.SourcesDirectory)` with `persistCredentials: true`, and release-please won't add a second one. |
| API calls fail with "unexpected non-API response"       | Bad or expired token. ADO returns a 203 or an HTML sign-in page instead of a 401.                                                                                                                                      |
| Wrong or huge version bump, or "no previous release"    | Shallow clone without tags. Set `fetchDepth: 0` on the checkout.                                                                                                                                                       |
| Release PR never tagged                                 | The merged PR lost its `autorelease: pending` tag, or `github-release` ran on a different target branch.                                                                                                              |
| Commits missing from the changelog                      | PR title or merge subject isn't a conventional commit. See [Branch policy guidance](#branch-policy-guidance).                                                                                                          |

## Manual verification checklist

The automated suite exercises the full flow against a local git origin and a
faked REST API (`test/azure-devops/e2e.ts`). These behaviours depend on the real
service, so check them once against a scratch repo (a PAT works for
`--token`):

- [ ] **(a)** `release-pr` creates a PR with the `autorelease: pending` tag,
      and the description renders correctly, including `<details>` blocks.
- [ ] **(b)** The PR list API response (`GET .../pullrequests`) includes
      `labels`. release-please finds merged release PRs by their labels in
      that response.
- [ ] **(c)** Adding a label that's already on the PR doesn't fail the run.
      Record whether ADO answers 200 or 409.
- [ ] **(d)** Creating a PR with an empty `labels` list is accepted
      (`skip-labeling: true`).
- [ ] **(e)** After a squash merge, `github-release` creates an annotated tag
      on the **merge commit on the target branch** (`lastMergeCommit`), and
      swaps the tags to `autorelease: tagged`.
- [ ] **(f)** Pushes by the build identity to `release-please--*` (and the
      release tag) trigger CI, or don't, as your trigger excludes say.
- [ ] **(g)** A second `release-pr` run, after another commit lands, updates
      the existing PR. This force-pushes the branch the build identity
      created, which confirms the creator's Force push grant without an
      explicit Force push permission.
- [ ] **(h)** The PR list truncates descriptions at 400 chars. Confirm a
      release PR with a long body is released with full notes (the provider
      re-fetches long descriptions).
