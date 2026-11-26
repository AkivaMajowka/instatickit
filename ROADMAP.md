# Roadmap

What InstaticKit does today, what comes next, and what is planned further out. Plans change
with what people running it actually need: if something here matters to you, or something
missing does, say so in [Discussions](https://github.com/AkivaMajowka/instatickit/discussions) or
an issue.

Nothing below has a date. "Soon" means it's the next thing being worked on.

## Available now (0.1, beta)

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

Also: a one-line install, the server InstaticKit runs on connecting by itself, a one-line agent
install for more servers, owners, admins, developers and viewers with invitation links, an
activity log, InstaticKit's own domain with HTTPS, and export and import to move InstaticKit to
another server.

## Soon after launch

- **Two-factor sign-in** (TOTP).
- **Better Docker backups:** on a schedule, copied off the server (S3-compatible storage), and
  taken automatically before each update.
- **Uptime checks and notifications** when a site goes down or changes outside InstaticKit.
- **Email delivery** for invitations and password resets. Today InstaticKit shows the link for
  you to send.
- **Updating InstaticKit from the dashboard**, in Settings, once there are published releases to
  update to. Today you run the install script again.
- **Automated UI tests** for the dashboard's main flows.

## Planned

- **Cost per site:** what each site costs on its server or hosting account, from the providers'
  billing APIs.
- **Postgres sites on Render.**
- **One-click installs** from the DigitalOcean, Vultr and Akamai marketplaces.
- **A plugin library across sites:** install and update the same Instatic plugins on many sites.
  Needs a plugin API in Instatic first.
- **Metrics:** CPU, memory and disk per site over time.
- **API tokens and a CLI**, for scripts and CI.
- **Single sign-on** (OIDC).
- **arm64 servers**, once Instatic publishes arm64 images.
- **More than one workspace** per install.

## Not planned

- **Serving sites.** InstaticKit creates and manages sites; each one keeps running on its own if
  InstaticKit is down. It won't become a proxy or host in front of them.
- **Arbitrary commands on servers.** The host agent runs a closed set of checked commands. There
  won't be a remote shell or "run any container".
