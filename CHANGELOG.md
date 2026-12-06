# Changelog

Notable changes to InstaticKit. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/). Before 1.0, a minor version may
include breaking changes; they're listed under **Upgrading**.

## [Unreleased]

### Sites
- A project takes its name from its site in Instatic. Rename the site there and InstaticKit
  follows within five minutes; the activity log notes it. The slug and the site's address don't
  change.

### InstaticKit
- **Settings → Updates** says when a newer InstaticKit is out, with the release notes and the
  command to run. The account menu shows it too.

## [0.1.1] - 2026-12-03

### Hosting
- Remove a Docker server whose agent never connected. **Revoke** on a server's card is now
  called **Remove**.

## [0.1.0] - 2026-12-02

The first public release, as a beta.

### Sites
- Create Instatic sites from Instatic's official setup on your own Docker servers, or in your
  own Railway or Render account.
- Update to a new Instatic release, restart, stop and delete, with the choice to keep or delete
  the site's data.
- Status, health checks and recent logs for every site.
- New Docker sites stay private until you finish Instatic's setup; Railway and Render sites
  show a warning until you do.
- Notice changes made outside InstaticKit (a deleted container, service or volume) and offer
  repairs.
- Bring in Instatic sites you already run on Railway or Render, without changing them. (Beta)

### Backups and domains
- Docker: backups of the database and uploads on the site's own server, and restore.
- Docker: custom domains through the edge proxy, with automatic HTTPS.
- Railway: volume backups and custom domains on paid plans. (Beta)
- Render: restore from Render's daily disk snapshots; custom domains. (Domains: beta)

### InstaticKit
- Self-hosted install with Docker Compose: app, worker, host agent and an automatic-HTTPS edge
  proxy. More Docker servers join with the agent alone.
- Owners, admins and members, with invitation links, role changes and password-reset links.
- An activity log, and every change as an operation with steps and logs.
- Export InstaticKit to a passphrase-encrypted file and import it on a new server.
- Postgres sites on Railway: a Postgres service next to the site, following Instatic's Railway
  Postgres setup, started before the site and stopped and deleted with it. Bring in Railway sites
  whose database is a Postgres service in the same project.
- Postgres sites on Docker servers: a Postgres 16 container next to the site, on its private
  network with its own volume, following Instatic's Compose setup. Its password is generated and
  stored encrypted, and reaches the server only when needed. Backups use `pg_dump`, and a restore
  loads into a fresh copy that replaces the database only once it has fully loaded.
- The server InstaticKit runs on connects by itself after setup: no token or command. Another
  server is one command (`install.sh --agent`, shown in Hosting with its token), and Reconnect
  gives a server's agent a new identity while its sites stay attached.
- One-command install for a fresh Ubuntu or Debian server (`deploy/install.sh`), which
  generates the secrets; run it again to upgrade.
- Add your own domain for InstaticKit in Settings → InstaticKit's address, and make it the main
  address. The install address keeps working as the way back in.
- Published images on GHCR for `linux/amd64`, and upgrade by version tag.
