# 13. Update InstaticKit from the dashboard, through the agent on its own server

**Status:** proposed, 2026-12-03; not being built yet. Settings → Updates shows the command to run
instead.

## Context
Updating means running the install script again over SSH. It should be a button. Only the agent
has Docker access ([0002](0002-host-agent.md)), and it refuses every image except Instatic's, so
this widens what a compromised InstaticKit could ask for. Swapping containers alone is not an
update either: `deploy/.env` and the compose files on the server would still name the old
version, and the next `up -d` would start it on a database the new one has migrated.

## Decision
A button in Settings, for the owner only, after entering the password again. Never automatic.

- **The command carries one value:** the version, `X.Y.Z`. The agent builds everything else. It
  refuses unless it runs on InstaticKit's own server and the version is newer than its own.
- **The official release only.** The repository and image names are constants in the agent, not
  settings InstaticKit can send.
- **A short-lived helper does the swap**, because the agent can't replace itself. It is the
  official `docker:cli` image (Compose and git), pinned by digest in the agent, with the Docker
  socket and the install directory. It runs a fixed script built into the agent:
  1. dump InstaticKit's database to the install directory, readable by root only;
  2. pull the new images, and stop if that fails, with nothing changed;
  3. check out the release tag, set `INSTATICKIT_VERSION`, and run `up -d --wait`;
  4. if that isn't healthy, go back: the old tag, the old version, and the database from step 1.
     The old images can't run on a migrated database, so the two go back together.
- **The result survives the restart.** The helper writes it to the agent's state volume; the new
  agent reports it. The operation waits for the agent to return with the new version or the
  failure.
- **Where it's offered:** installs made by the install script that run published images, found
  from the Compose labels and a clean git checkout of the official repository. Everything else
  shows the steps to do by hand. A release whose changelog has **Upgrading** steps does too.
- **Extra servers' agents** are not updated by it. They are shown as behind, with their command.

## Consequences
- A compromised InstaticKit could make the agent install a newer official release. It could not
  choose an image, a script, a path or an older version.
- The owner check and the password are the dashboard's. The agent can't tell whether the owner
  really asked, so a compromised InstaticKit skips both.
- "Official" rests on GitHub: releases aren't signed, and a tag can be moved. Sign releases, and
  have the agent check the signature, before building this.
- The helper is as powerful as the agent itself, for as long as it runs.
- The release workflow and the Docker Hub image behind the pinned digest become part of what
  installs trust. Moving the digest is an agent release.
- The first version with the button still has to be reached by hand.
- Rolling back loses what was written to InstaticKit's database during the failed update, which
  the dashboard says before it starts. Sites and their data are not touched.

## When to build it
Once people ask for it, releases are signed, and several real upgrades between releases have gone
well. Until then the riskiest code in the project would serve very few people.
