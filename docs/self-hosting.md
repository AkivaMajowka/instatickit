# Self-hosting InstaticKit

InstaticKit runs on a server you control, together with the sites it manages. It needs no
account or service run by the InstaticKit maintainers. Hosting costs stay on your own accounts.

This install path, through to a real Instatic site, is tested on every change by the
`Self-host install (amd64)` CI job (`deploy/smoke/compose-smoke.ts`), and upgrading from the
previous release by the `Upgrade from the previous release (amd64)` job
(`deploy/smoke/upgrade-smoke.ts`).

## What you need

- **A Linux server on amd64 (x86_64).** The published Instatic image is amd64-only, and it
  crashes under emulation on ARM.
- **Docker Engine with the Compose plugin**, version 20.10 or newer.
- **At least 2 GB of RAM.** A 1 vCPU / 4 GB server runs InstaticKit and two sites with room to
  spare. On one vCPU, the first build takes several minutes.
- **Ports 80 and 443 open** to the internet. Let's Encrypt and visitors use them.
- **Two DNS records pointing at the server:**
  - one for InstaticKit itself, for example `instatickit.example.com`
  - a wildcard for sites, for example `*.sites.example.com`. Each site gets a subdomain of
    this base domain.

## What runs

| Service | Role | Docker access |
|---|---|---|
| `postgres` | InstaticKit's own database | none |
| `app` | API and dashboard | none |
| `worker` | Runs operations: create, update, delete sites; calls hosting providers' APIs (Railway, Render) | none |
| `agent` | Creates and runs the sites, and the edge proxy | the Docker socket |
| `instatickit-edge` | Caddy edge proxy on 80/443. Created by the agent. | none |

The edge proxy serves InstaticKit's own hostname and every site, with automatic HTTPS. Sites
and the edge proxy keep running when InstaticKit is stopped or upgraded.

## Install

On a fresh Ubuntu 22.04+ or Debian 12+ server (amd64), as root:

```sh
curl -fsSL https://raw.githubusercontent.com/AkivaMajowka/instatickit/main/deploy/install.sh | sudo sh
```

The script ([deploy/install.sh](../deploy/install.sh)):
- installs Docker with Docker's official script if it's missing, after asking;
- downloads the newest release into `/opt/instatickit`;
- writes `deploy/.env` with freshly generated secrets, readable by root only;
- offers an address that needs no DNS (`instatickit.<server-ip>.sslip.io`), or uses your domain;
- opens ports 80 and 443 if a `ufw` firewall is on;
- starts InstaticKit and prints its address and the setup code.

Options go after `sh -s --`, for example
`curl -fsSL … | sudo sh -s -- --domain instatickit.example.com --email you@example.com`. See
`--help` for the rest (`--version`, `--dir`, `--source`, `--yes`). Run it again to upgrade: it keeps
`deploy/.env` and moves to the newest release. **Back up `deploy/.env`** somewhere other than the
server: its `INSTATICKIT_MASTER_KEY` unlocks every site's key.

### Install by hand

```sh
git clone <this repository> instatickit && cd instatickit
cp deploy/.env.example deploy/.env
```

Fill in `deploy/.env`:

| Variable | How to set it |
|---|---|
| `INSTATICKIT_HOSTNAME` | InstaticKit's address, for example `instatickit.example.com` |
| `ACME_EMAIL` | Your email, for Let's Encrypt expiry notices |
| `POSTGRES_PASSWORD` | `openssl rand -hex 32` |
| `INSTATICKIT_MASTER_KEY` | `openssl rand -base64 32`. **Back it up somewhere other than the server.** |
| `INSTATICKIT_VERSION` | The release to run, for example `0.1.0` ([releases](../CHANGELOG.md)). Leave it empty to build from the checkout instead. |

Start it with the published images (recommended; nothing is built on your server):

```sh
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.release.yml --env-file deploy/.env up -d
```

Or build from the checkout, for example to run unreleased changes:

```sh
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

The agent brings up the edge proxy with InstaticKit's route, then waits to be enrolled. After a
minute or so, `https://instatickit.example.com` serves the setup page.

## First run

1. **Create the owner account.** The setup page asks for a setup code, so that a stranger who
   reaches a fresh install first can't claim it. The install script prints it; otherwise find it
   in the logs:

   ```sh
   docker compose -f deploy/docker-compose.yml --env-file deploy/.env logs app | grep "Setup code"
   ```

2. **Set the base domain for sites** in **Settings**, for example `sites.example.com`.
3. **This server connects by itself.** Within a few seconds of creating the owner account, it
   shows under **Hosting** as "InstaticKit's server" (rename it there if you like). Use **Run
   check** to confirm it can run Instatic. Its agent proves it runs next to the app with a secret
   in a Docker volume only the two of them mount, so there's no token to copy. If it doesn't
   appear, choose **Docker server → Add a server** and run the second command it shows, in the
   folder InstaticKit is installed in (`/opt/instatickit` with the install script).
4. **Create a project.** It gets `https://<slug>.sites.example.com`. Each new site stays private
   until you open it from InstaticKit, complete Instatic's own setup, and choose **I've finished
   setup**.

## Adding another server

A second server runs only the agent, which connects out to InstaticKit over HTTPS. In
**Hosting**, choose **Docker server → Add a server**, then run the first command it shows on the
new server, as root:

```sh
curl -fsSL https://raw.githubusercontent.com/AkivaMajowka/instatickit/main/deploy/install.sh | sudo sh -s -- --agent --url https://instatickit.example.com --token ike_...
```

It installs Docker if it's missing, puts the agent in `/opt/instatickit-agent` (settings in
`deploy/agent.env`), starts it from the published image and connects it. Run the same command
without `--token` later to upgrade the agent. To build from a checkout instead, add
`--source <path>`.

**Reconnect** (on a server's card in **Hosting**) is for an agent that lost its data or was
reinstalled: it shows a one-time command with `--replace` that gives the agent a new identity.
The old one stops working, and the server's sites stay attached.

It needs Docker, ports 80/443, and DNS for the sites you place on it. See
[host-agent.md](host-agent.md) for what the agent may and may not do, and for host hardening.

## Change InstaticKit's address

You can start on any address that reaches the server, even `<ip-with-dashes>.sslip.io`, and add
your own domain later in **Settings → InstaticKit's address** (owner only). It needs this server
connected in **Hosting** (step 3 of the first run), because its agent routes the new address.

1. Point the domain at the server: an `A` record to the server's address (shown on the page), or a
   `CNAME` to the install address. With Cloudflare, use **DNS only**.
2. Choose **Add domain**. InstaticKit checks the DNS, routes the domain next to the install
   address and gets its certificate from Let's Encrypt.
3. Choose **Open to make main**, sign in at the new address, and choose **Make main address**
   there. Only the address itself can be made main, so you can't switch to one that doesn't
   work. Invitation links, password reset links and new servers' setup commands then use it.

The install address (`INSTATICKIT_HOSTNAME`) always keeps working: it's the way back in if a domain stops
working, and the address servers that were added earlier still use. To retire it, change
`INSTATICKIT_HOSTNAME` in `deploy/.env` and run `up -d` again, then point each other server's agent at the
new address with `instatickit-agent set-url --url https://<new address>`. Each address has its own
sign-in. Domains added this way belong to the install: an export doesn't carry them, and an
import keeps them.

## The master key

`INSTATICKIT_MASTER_KEY` encrypts each site's `INSTATIC_SECRET_KEY` and any provider credentials. It is
never stored in the database. If you lose it, those secrets can't be decrypted, and sites lose
access to anything encrypted with their key.

To rotate it:
1. Move the old key into `INSTATICKIT_MASTER_KEY_PREVIOUS` as `1:<old key>`.
2. Set a new `INSTATICKIT_MASTER_KEY`.
3. Set `INSTATICKIT_MASTER_KEY_VERSION=2`.

Re-encrypting existing rows is not built yet.

## Upgrade

**Settings → Updates** shows your version and says when a newer one is out, with the command to
run. InstaticKit asks GitHub for its releases; it sends nothing about your workspace. Read the
[changelog](../CHANGELOG.md) first: before 1.0, a release can include steps under **Upgrading**.

**Installed with the script.** Run the install command again.

**By hand, published images.** Set the new `INSTATICKIT_VERSION` in `deploy/.env`, then:

```sh
git pull   # updates the compose files to match the release
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.release.yml --env-file deploy/.env up -d
```

**By hand, built from the checkout:**

```sh
git pull
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

Database migrations run when the app starts. Sites keep serving throughout. Upgrade extra
servers' agents to the same version (set `INSTATICKIT_VERSION` and run their `up -d` again). Going back to an older version isn't supported once its migrations
have run; restore InstaticKit's database backup instead (below).

Upgrading from the previous release, with a real site on it, runs in CI before every release.

**Instatic updates.** InstaticKit checks GitHub's public list of Instatic releases (at most once an
hour, without credentials or anything about your workspace) to show which sites can update. If
the server can't reach GitHub, versions are typed by hand instead.

## Back up or move InstaticKit

**Settings → Back up & move → Export…** (owner only, with your password) downloads an `.instatickit` file:
accounts, sites, hosting accounts, every site's encryption key, and the history. It is encrypted
with a passphrase you choose, so it doesn't depend on `INSTATICKIT_MASTER_KEY`. Keep the file and the
passphrase safe, and apart: together they unlock every site. Export is refused while an
operation is running.

To move InstaticKit to another server, install it there as above and, on the first-run setup
page, choose **Restore from an export instead**: enter the setup code, the file and the
passphrase. The new install seals everything again under its own `INSTATICKIT_MASTER_KEY`, and everyone
signs in with their existing account. The sites keep running throughout; nothing about them
moves.

**Import into an install that's already in use.** **Settings → Back up & move →
Import…** (owner only) replaces everything in this install with an export: enter the file, its
passphrase, your password, and type `replace`. What the install held before is deleted and
everyone is signed out; sign in afterwards with an account from the export. Sites keep running
where they are. Docker hosts enrolled only in this install lose their connection (their sites
keep running, unmanaged). It's refused while an operation is running. To keep a way back,
export this install first.

Docker hosts' agents keep their identity. If InstaticKit's address is the same (you moved DNS
with it), nothing else is needed. If it changed, on each host run

```sh
docker compose -f deploy/agent-compose.yml exec agent instatickit-agent set-url --url https://new.example.com
docker compose -f deploy/agent-compose.yml restart agent
```

(on the server that also runs InstaticKit, use `deploy/docker-compose.yml` and `--env-file deploy/.env`).

For a database-level backup, `pg_dump` still works:

```sh
docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec postgres \
  pg_dump -U instatickit instatickit > instatickit-$(date +%F).sql
```

Keep `INSTATICKIT_MASTER_KEY` with that backup, but stored separately: without it the secrets in the dump
can't be read.

## Members

The person who set up InstaticKit is its **owner**. To add someone, open **Settings →
Members → Invite someone**, enter their email and a role, and send them the link you get;
InstaticKit doesn't send email. The link works once, for 7 days. They choose their name and
password and are signed in. Inviting the same email again replaces the earlier link, and
**Cancel** under **Waiting to join** stops one.

| Role | Can |
|---|---|
| Owner | Everything. There is one. |
| Admin | Everything except managing the owner or other admins: hosting, sites, members. |
| Developer | Create, update, restart and stop sites. Not delete them or change hosting. |
| Viewer | See everything, change nothing. |

Owners can invite and manage admins, developers and viewers; admins can invite and manage
developers and viewers. **Remove…** signs the person out everywhere; their past activity stays,
and they can be invited back.

## Passwords

Change your password in **Settings → Your account → Change password…**; your other sessions are signed out.

InstaticKit doesn't send email, so a forgotten password is reset with a one-time link that
works for 30 minutes:

- **A member**: an owner or admin opens **Settings → Members → Reset password…** and sends them
  the link. Admins can't make one for an owner.
- **The owner** (or anyone, if no one else can sign in): on the server, from the directory
  InstaticKit is installed in, run

  ```sh
  docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec app bun run apps/api/src/reset-password.ts you@example.com
  ```

  and open the link it prints. Reading it needs access to the server, like the setup code.

Using a link signs that account out everywhere.

## Postgres sites on Docker servers

Under **Database**, **New project** offers Postgres instead of SQLite for a Docker server too,
following Instatic's Compose setup (`compose.prod.yml` without `compose.sqlite.yml`). Next to
the site, the agent runs a database container, `instatickit-<instance id>-db`, from `postgres:16.15-alpine`:

- It is on the site's own private network only, with no published port. The site reaches it as
  `instatickit-<instance id>-db`; nothing else on the server can.
- Its data is in its own volume, `instatickit-<instance id>-postgres`. The site's container keeps only its
  uploads volume.
- The user and database are both `instatic`. The password is generated once, stored encrypted
  with `INSTATICKIT_MASTER_KEY` like the site's key, and sent to the agent only with the command that
  needs it, never in a command's stored payload.
- It starts before the site, **Stop** stops it after the site, and **Delete** removes the
  container. Deleting the site's data removes its volume too. It may use up to 512 MB of memory.

## Sites on Railway

Sites can also run in your own Railway account instead of on a Docker host.

1. In Railway, open **Workspace settings → Tokens** and create a **workspace token**.
2. In InstaticKit, open **Hosting**, choose **Railway → Add a Railway account**, paste it and choose **Connect**. InstaticKit
   checks it, stores it encrypted with `INSTATICKIT_MASTER_KEY`, and never shows it again. The card shows
   the plan and its limits.
3. **New project** now offers the Railway account under **Where it runs**.

Each site gets its own Railway project: one Instatic service from the pinned image, a volume at
`/app/storage` for the SQLite database and uploads, and a Railway address with HTTPS, following
Instatic's official Railway setup. Update, restart, stop, delete and recent logs work from the
project page. InstaticKit's worker needs outbound internet access to reach Railway's API; the
Compose file gives it that.

What the Railway plan decides, shown before you create anything:

- **FREE** allows one project, so one site. Its services sleep when nobody visits and take a
  few seconds to wake. It has no backups or custom domains.
- **Hobby** adds custom domains (2 per site). **Pro** adds more domains (20) and Railway's volume
  backups, which Railway offers only on Pro. After upgrading in Railway, choose **Check** on the
  account in **Hosting** so InstaticKit sees the new plan.
- Railway can't keep a new site private the way the Docker edge proxy does. **Finish Instatic's
  setup as soon as the site is created.** Its address is random, but anyone who finds it first
  could claim the site.
- **Delete** keeps the Railway project and its volume in your account by default (Railway keeps
  billing for them). Choose to delete the data to remove the Railway project too.

**Backups** (project page → **Backups**) are Railway's own backups of the site's volume, kept
in your Railway project and billed by Railway for the space they use. **Back up now** takes one;
**Automatic backups** turns on Railway's daily (kept 6 days), weekly (27 days) and monthly
(89 days) schedules, which run even when InstaticKit is offline. **Restore** puts the backup
into a new volume and redeploys the site on it, a short outage. Nothing is lost: the volume it
replaces stays in the Railway project, unmounted, until you delete it there (Railway bills for it
until then). InstaticKit refuses to restore while other changes are staged in the site's
Railway environment, because applying the restore would deploy them too.

**Custom domains** (project page → **Domains**) work as on Render, with one difference: Railway
gives each domain its own records, a CNAME and a TXT ownership record, shown under the domain
once added. Both are needed. A root domain needs a DNS host with CNAME flattening or ALIAS
records (Cloudflare has it). With Cloudflare's proxy on, set SSL/TLS to **Full**; otherwise use
DNS only. Once Railway routes the domain, the site is redeployed so Instatic accepts logins from
it, and Railway issues the HTTPS certificate, usually within the hour.

**Postgres.** Under **Database**, a Railway site can use Postgres instead of SQLite, following
Instatic's Railway Postgres setup: a second service named `Postgres`, made as Railway's own
PostgreSQL template makes it (`ghcr.io/railwayapp-templates/postgres-ssl:18`, with its own
volume), and the site's `DATABASE_URL` set to `${{Postgres.DATABASE_URL}}`. The site's volume
then holds only its uploads. The database starts before the site; **Stop** stops both and
**Start** starts the database first; **Delete** includes it. Its password is generated once and
kept only in Railway: the site reaches it through Railway's reference, and InstaticKit never
stores it. Railway bills the database as a second service. InstaticKit's **Backups** cover
SQLite sites only for now; for a Postgres site, back up both services in Railway.

If you revoke the token in Railway, the next action on a Railway site fails with a clear
message and the account shows as invalid; **Replace token** fixes it. The new token must belong
to the same Railway workspace.

## Sites on Render

Sites can also run in your own Render account.

1. In Render, open **Account settings → API keys** and create a key.
2. In InstaticKit, open **Hosting**, choose **Render → Add a Render account** and paste it
   and choose **Find workspaces**. A Render key reaches every workspace your Render account
   belongs to, so pick the one for InstaticKit's sites. InstaticKit only ever uses that workspace and
   only touches services it created, and it warns you when the key reaches more than one; a key
   from an account that belongs to just this workspace is safer.
3. **New project** now offers the Render account under **Where it runs**.

Each site is one Render web service from the pinned Instatic image, with a 1 GB disk at
`/app/storage` for the SQLite database and uploads, on Render's **Starter** instance type:
**disks need a paid instance type, so Render bills each site.** Its address is
`<slug>-<random>.onrender.com`. Update, restart, stop (Render's suspend), delete and recent logs
work from the project page.

- Render can't keep a new site private either. **Finish Instatic's setup as soon as the site is
  created.**
- Each update has a short outage: with a disk, Render stops the old instance before starting
  the new one.
- **Delete** suspends the service by default, keeping it and its disk in your Render account
  (Render keeps billing for the disk). Choose to delete the data to delete the service and disk.
- **Backups** on a Render site's page lists Render's own disk snapshots: Render takes one a day
  and keeps each for 7 days. **Restore…** puts the disk back to one of them, after you type the
  project's slug. Render can't take a snapshot on demand, so unlike a Docker site's restore,
  **no copy of the current state is kept**. The site's encryption key stays in InstaticKit.
- **Domains** works on Render sites too (below).

## Bring in a site you already run

Already run Instatic on Railway or Render? Connect that account in **Hosting**, then open
**Projects → New project → Bring it in** (`/projects/bring-in`). InstaticKit lists the
services in the account that run the `ghcr.io/corebunch/instatic` image and says, for each, whether
it can be brought in:

- It needs a volume (Railway) or disk (Render) holding the database, and an address.
- Its database is SQLite on that storage, or (Railway) a Postgres service in the same Railway
  project, referenced as `${{<service>.DATABASE_URL}}` or by its `.railway.internal` address.
  The Postgres service needs a volume. A database elsewhere, and Postgres on Render, aren't
  supported yet.
- On Render, only services in the workspace the account is connected to are listed.

Bringing a site in **changes nothing at the provider**. InstaticKit records the service, its
volume or disk and its address, keeps its `INSTATIC_SECRET_KEY` encrypted if it can read it, brings
its custom domains along, and checks that it answers. From then on its updates, restarts, backups
and domains work as for sites InstaticKit created. Two differences:

- **Remove project** asks what should happen at the provider: **leave it running** (the
  default; InstaticKit only stops managing it), **stop it and keep its data**, or **delete it
  and its data**. On Railway, when the project holds other services, you also choose between
  deleting only the site's own service and volume, or the whole Railway project.

Don't manage the same site from two InstaticKit installs.

## Changes made outside InstaticKit

InstaticKit checks every site's real resources every five minutes: the containers, volumes and
networks its agents report on each Docker host, the project, service, volume and deployment
in Railway, and the service, disk and latest deploy in Render. If something was deleted or changed outside InstaticKit (by hand on a server, or in
Railway's dashboard), the site's page says what is different and what to do: restart it,
recreate its container, or delete it when its data is gone. **Check again** on the site's page
checks at once. Set `WORKER_DRIFT_INTERVAL_MS` on the worker to change how often.

The same check reads each site's name from Instatic (`/admin/api/cms/public-site`, which its
login screen uses, so no login is needed) and renames the project to match. Only the main
environment's site counts, and only once its setup is finished and it's running. Until the site
has a name of its own, the project keeps the one it was created with; Instatic's suggested
"My Site" doesn't count. The slug, and the address made from it, never change.

## Custom domains

Every site keeps its default address (`<slug>.sites.example.com`). On a project's page,
**Domains** adds your own, for example `www.example.com`:

1. At your DNS provider, point the domain at the site's server: an `A` record to the server's
   address (shown in the panel), or a `CNAME` to the site's default address. With Cloudflare, set
   the record to **DNS only**; the check needs to see the server's own address.
2. Choose **Add domain**. InstaticKit checks the DNS first and changes nothing if it doesn't point
   at the server yet; fix it and choose **Check again**.
3. The site restarts for a few seconds so Instatic accepts logins from the new address, then the
   edge proxy routes the domain and Caddy gets its certificate from Let's Encrypt. Port 80 must
   be reachable on the domain for that.

**On Render**, point the domain at Render instead, as the panel shows: a `CNAME` to the site's
`onrender.com` address; for a root domain, an `ALIAS`/`ANAME` record to it if your DNS host has
one, or else an `A` record to `216.24.57.1`. Remove any `AAAA` records; with Cloudflare, use a
`CNAME` with the proxy off. Choose **Add domain**: Render verifies the DNS (if it can't yet, the
domain waits, nothing changes, and **Check again** asks Render again). Once verified, the site is
redeployed so Instatic accepts the address, and Render issues the certificate itself. Adding a
root domain also adds its `www` address at Render as a redirect, and the other way round.

**Make primary** puts a domain first: Instatic treats it as the site's main address, and
**Open site** and **Open admin** use it. The other addresses keep working; they don't redirect
to the primary yet. **Remove** takes a domain off the site.

## Back up sites

On a project's page, **Back up now** takes a backup while the site keeps serving: a consistent
database snapshot, then an archive of the uploads. For SQLite, the snapshot is Instatic's
documented `VACUUM INTO` method; for Postgres, it's a plain-SQL `pg_dump`, taken by a short-lived
container from the agent's Postgres image on the site's network. **Restore…** replaces the
site's database and uploads with a backup. InstaticKit backs up the current state first, so
a restore can be undone. A Postgres restore loads the dump into a new database first, and
replaces the site's database only once it has fully loaded, so a failed restore changes nothing.

- **Where backups live:** on the site's server, in the Docker volume `instatickit-<instance id>-backups`.
  They protect against mistakes, bad updates and corruption, not against losing the server.
  Until offsite copies are built, copy them somewhere else yourself, for example:

  ```sh
  docker run --rm -v instatickit-<instance id>-backups:/backups:ro -v "$PWD":/out busybox cp -r /backups /out/site-backups
  ```

- **The site's encryption key is not in the archive.** It stays in InstaticKit, so a restore needs
  InstaticKit's own database (above) and `INSTATICKIT_MASTER_KEY`. A backup can only be restored into the
  site it came from, while that site has the same key.
- **A stopped site can't be backed up.** Start it first. A stopped site can still be restored.
- Deleting a site keeps its backups, like its data, unless you also delete its data.

## Uninstall

`docker compose ... down` stops InstaticKit but deliberately leaves the edge proxy and every
site running. To remove everything, including all site data:

```sh
docker compose -f deploy/docker-compose.yml --env-file deploy/.env down -v
docker rm -f $(docker ps -aq --filter label=instatickit.managed=true)
docker network rm $(docker network ls -q --filter label=instatickit.managed=true) instatickit
docker volume rm $(docker volume ls -q --filter label=instatickit.managed=true)   # deletes site data
```

## Troubleshooting

| Symptom | Check |
|---|---|
| The setup page doesn't load | `docker compose ... logs agent` should say "edge proxy ready". Check DNS for `INSTATICKIT_HOSTNAME`, and that ports 80/443 are open. |
| "untrusted origin" errors | `INSTATICKIT_PUBLIC_ORIGIN` must match the address in the browser exactly (it defaults to `https://$INSTATICKIT_HOSTNAME`), or the address must be a live domain in **Settings → InstaticKit's address**. |
| Host stays "not connected" | Run `docker compose ... logs agent`. After enrolling it should say "agent started". |
| A site fails at "Check the host" | The check explains why. On ARM servers, the Instatic image can't run. |
| A site can't be deleted: its server's agent "has not connected recently" | If the server is gone for good, or now belongs to another InstaticKit (say, after moving InstaticKit to a new server), remove it under **Hosting**. Then **Delete** removes its sites from InstaticKit only, keeping their data and changing nothing on that server. |
| Certificates fail | Let's Encrypt must reach port 80 on each hostname. Check DNS and the firewall. |
| The agent won't start: "network ... not found" | The edge network was deleted while the agent was stopped. Recreate the container: `docker compose ... up -d --force-recreate agent`. |
