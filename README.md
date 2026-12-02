# InstaticKit

Run many [Instatic](https://github.com/corebunch/instatic) sites from one dashboard, on
infrastructure you own.

![The InstaticKit dashboard: four sites on a Docker server, Railway and Render, what needs attention, and recent activity](docs/images/dashboard.png)

InstaticKit is a self-hosted control plane. It creates Instatic sites on your own Docker
servers or in your own Railway or Render account, then lets you update, restart, back up and put
domains on them from one place. Each site keeps its own process, database, uploads and secret key,
and keeps running if InstaticKit is down.

It's for agencies, freelancers and teams who run more than one Instatic site and don't want to
manage each one by hand.

> **Status: beta (0.1).** It runs real sites, and every change is tested in CI against the real
> Instatic image. Expect rough edges, and keep backups. InstaticKit is an independent project.

https://github.com/user-attachments/assets/7fdbd3fc-42be-42d1-9df8-edaa3e7070a0

## What it does

| | Docker server | Railway | Render |
|---|---|---|---|
| Create a site from the official Instatic setup | ✅ | ✅ | ✅ |
| Update to a new Instatic release, restart, stop, delete | ✅ | ✅ | ✅ |
| Status, health and recent logs | ✅ | ✅ | ✅ |
| Notice changes made outside InstaticKit | ✅ | ✅ | ✅ |
| Bring in a site you already run | — | ✅ | ✅ |
| Postgres instead of SQLite | ✅ | ✅ | Later |
| Backups and restore | ✅ on the same server | Beta (Pro plan only) | ✅ Render's daily snapshots |
| Custom domains with HTTPS | ✅ | ✅ (paid plans) | Beta |
| Keep a new site private until its setup is done | ✅ | Warning only | Warning only |

✅ tested against the real service. **Beta:** built and tested against the provider's API
reference and a fake, not yet exercised end to end on a real account.

| | |
|---|---|
| ![A site's page: status, health, backups, its Instatic version and the steps of the last change](docs/images/site.png) | ![Hosting: a Docker server, a Railway account and a Render account, with their plans and limits](docs/images/hosting.png) |
| ![Projects: every site, where it runs and whether it's healthy](docs/images/projects.png) | ![New project: choose where the site runs and its database](docs/images/new-project.png) |

Also: owners, admins and members with invitation links; an activity log; and export and import of
InstaticKit itself, to move it to another server.

**Not yet:** Postgres sites on Render, off-site backups, uptime alerts, email delivery, two-factor
sign-in, arm64 servers (Instatic publishes amd64 images only). See the
[roadmap](#roadmap).

## Install

On a fresh Ubuntu or Debian server (amd64), as root:

```sh
curl -fsSL https://raw.githubusercontent.com/AkivaMajowka/instatickit/main/deploy/install.sh | sudo sh
```

It installs Docker if needed, generates the secrets, starts InstaticKit and prints its
address and setup code. It works without DNS (on a `sslip.io` address); add your own domain later
in **Settings → InstaticKit's address**. For sites on the server, add a wildcard DNS record such as
`*.sites.example.com`. To install by hand instead, see the guide.

Then open the address it prints and follow the [self-hosting guide](docs/self-hosting.md)
for the first run, connecting Railway or Render, backups, domains, upgrades and troubleshooting.
Installing (by hand and with the script), and upgrading from the previous release, run in CI.

## How it works

```mermaid
flowchart LR
  you([You]) --> kit[InstaticKit<br/>dashboard, API, worker]
  kit -- "signed commands<br/>(the agent connects out)" --- agent[Agent on each<br/>Docker server]
  agent --> dsites[Instatic sites<br/>in containers]
  kit -- "your token" --> railway[Railway] --> rsites[Instatic sites]
  kit -- "your API key" --> render[Render] --> nsites[Instatic sites]
```

- **Sites don't depend on it.** InstaticKit never serves your sites; it creates and manages
  them.
- **It holds no Docker access itself.** On Docker servers, a small agent connects out to InstaticKit
  and runs only a fixed set of checked commands, so no open port or remote Docker access is
  needed.
- **Every change is a durable operation** with steps, logs and safe retries, so a restart halfway
  through never leaves duplicates.

More: [ARCHITECTURE.md](ARCHITECTURE.md), the [decision records](docs/adr), and the
[security model](SECURITY.md).

## Documentation

- [Self-hosting](docs/self-hosting.md): install, configure, upgrade, back up, move.
- [Architecture](ARCHITECTURE.md), the [host agent](docs/host-agent.md) and the
  [operations engine](docs/operations-engine.md).
- [API](docs/api.md) and [database](docs/database.md).
- For contributors: [CONTRIBUTING.md](CONTRIBUTING.md), [testing](docs/testing.md),
  [adding a hosting provider](docs/adding-a-provider.md), [releasing](docs/releasing.md) and
  [MAINTAINING.md](MAINTAINING.md).

## Roadmap

Soon after launch: two-factor sign-in, scheduled and off-site Docker backups, uptime checks and
notifications, email for invitations and password resets, and updating InstaticKit from the
dashboard. Planned: cost per site, Postgres sites on Render, marketplace installs, a plugin
library across sites, an API and CLI. The full list, and what's not planned, is in
[ROADMAP.md](ROADMAP.md).

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the
development setup (Bun and Docker) and the checks to run. For security problems, see
[SECURITY.md](SECURITY.md).

## Licence

[Apache-2.0](LICENSE). Instatic is a separate project by its own authors, under its own licence.
