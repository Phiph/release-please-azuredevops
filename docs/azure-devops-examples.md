# Azure DevOps pipeline examples

Copyable Azure Pipelines for the Azure DevOps provider, modelled on the
[release-please-action](https://github.com/googleapis/release-please-action)
examples. Set-up (permissions, branch policies) is in
[azure-devops.md](azure-devops.md).

All of them use one steps template,
[`templates/release-please.yml`](examples/azure-devops/templates/release-please.yml):
copy `docs/examples/azure-devops/templates/` next to your pipeline file.

## Outputs

The CLI has no machine-readable output, so the template diffs `git tag -l`
before and after `release-please release` and sets output variables on the
step named `release`. A tag only counts if its push succeeded.

| release-please-action output         | Azure DevOps output variable                        |
| ------------------------------------ | --------------------------------------------------- |
| `releases_created`                   | `release.releases_created` (`true` / `false`)       |
| `release_created`, `tag_name`, `version`, `major`, `minor`, `patch` | same names, for a root package (tag `v1.2.3`) |
| `<path>--release_created`, `<path>--version`, … | `<component>_release_created`, `<component>_version`, … (tag `<component>-v1.2.3`; non-alphanumerics become `_`, e.g. `@scope/web` → `scope_web`) |
| `paths_released`                     | `release.tags` (space-separated tags created this run) |

Reading them:

```yaml
# same job
condition: eq(variables['release.release_created'], 'true')
# later job
condition: eq(dependencies.release_please.outputs['release.release_created'], 'true')
# later stage
condition: eq(stageDependencies.release_please.release_please.outputs['release.release_created'], 'true')
```

## Examples

| File | What it does |
| ---- | ------------ |
| [basic.yml](examples/azure-devops/basic.yml) | Release PR on every push to `main`, tag on merge. |
| [npm-publish.yml](examples/azure-devops/npm-publish.yml) | Single package: publish in a later stage when a release is created. |
| [monorepo.yml](examples/azure-devops/monorepo.yml) | One publish job per component, each gated on its own output. |
| [docker-acr.yml](examples/azure-devops/docker-acr.yml) | Build and push an image to ACR as `1.2.3`, `1.2` and `1`. |
| [floating-tags.yml](examples/azure-devops/floating-tags.yml) | Move `v1` / `v1.2` git tags to the latest release (for template repos). |
| [release-artifacts.yml](examples/azure-devops/release-artifacts.yml) | "Attach files": pipeline artifact `release-<tag>` and a Universal Package. |
| [publish-on-tag.yml](examples/azure-devops/publish-on-tag.yml) | Separate pipeline triggered by the release tag. |
| [validate-config.yml](examples/azure-devops/validate-config.yml) | PR build validation: dry-run against the PR branch so a broken config fails the PR. |

### Build on the release PR, publish on the tag

To ship exactly what was tested, split it in three pipelines: release-please
on `main`; a build triggered by pushes to `release-please--branches--main`
that packs the artifacts; and a tag-triggered publish that downloads the
newest artifact from that branch (`DownloadPipelineArtifact@2`,
`runVersion: latestFromBranch`), checks each package's git tree on the tag
matches the one that was packed, and publishes what isn't in the feed yet.
Merge the release PR only after its build has finished.

## Notes

- Every example that pushes (release-please, floating tags) needs
  `persistCredentials: true` on the checkout: with `--local-path` the
  provider reuses the checkout's auth.
- Tags pushed with `System.AccessToken` trigger other pipelines' tag
  triggers. Filter on `v*.*.*` (or `*-v*.*.*`) so floating `v1` tags don't.
- One merge can create several tags at once; tag-triggered publishes must be
  idempotent (skip versions already published).
- Checked against a real Azure DevOps org: `basic`/template outputs (no
  release and a two-component release), `monorepo`-style per-component jobs,
  and `validate-config` (passes on a good config, fails on a broken one). The
  rest were checked with the pipeline preview API (YAML and template
  expansion) only; service connections, feeds and `make dist` are
  placeholders.
