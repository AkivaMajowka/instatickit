# Releasing

How a maintainer publishes a version of InstaticKit. Versions follow
[Semantic Versioning](https://semver.org/); before 1.0, a minor version may include breaking
changes, which the changelog lists under **Upgrading**.

## What a release is

- A tag `vX.Y.Z` on a commit on `main` whose CI passed. That CI includes the upgrade test from
  the previous release, with a real site on it.
- Two images on GHCR, built by the **Release** workflow from that tag, for `linux/amd64`:
  - `ghcr.io/<owner>/instatickit:X.Y.Z`: the app and the worker;
  - `ghcr.io/<owner>/instatickit-agent:X.Y.Z`: the host agent.

  Each has `X.Y` and `latest` tags too (not for pre-releases), OCI labels, an SBOM and
  provenance. The images carry the commit, which the dashboard shows next to the version.
- A GitHub release whose notes are the version's section of [CHANGELOG.md](../CHANGELOG.md).

## Steps

1. In a pull request:
   - set `"version"` in the root `package.json` to `X.Y.Z`, and the same in `apps/agent/package.json`
     and `AGENT_VERSION` (`apps/agent/src/inspect.ts`), which the agent reports;
   - in `CHANGELOG.md`, give the version's section today's date (`## [X.Y.Z] - YYYY-MM-DD`)
     and add **Upgrading** steps if anything beyond `up -d` is needed;
   - make sure the docs match what ships.
2. Merge it once CI passes.
3. Tag the merge commit and push the tag:

   ```sh
   git switch main && git pull
   git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z
   ```

4. Watch the **Release** workflow. It refuses a tag that doesn't match `package.json` or has no
   changelog section. Then check that the release page and both images exist.
5. Run **Install from a release** (Actions → Run workflow, with the version). On a fresh
   machine with Docker removed, it pipes the install script from its public URL into `sh` as
   the README says, so it checks the script URL, the release download, installing Docker and
   the published images, then runs the script again as an upgrade would.

A version with a hyphen (`0.2.0-rc.1`) is published as a pre-release, without the `X.Y` and
`latest` tags.

## After a bad release

Don't move or delete a published tag; people may already run it. Fix forward with a patch
release. If an image is unsafe, mark the GitHub release as such in its notes and publish the
patch quickly.

## First release only

GHCR packages start private. Make both packages public (package settings → visibility), and link
them to the repository, so installs can pull them without signing in.
