# Security

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: open the repository's **Security** tab
and choose **Report a vulnerability**. Don't open a public issue for a security problem.

Include what you found, how to reproduce it, and which version you ran. You'll get a first reply
within a week. Once a fix is released, the advisory is published with credit to you, unless
you'd rather not be named.

## Supported versions

InstaticKit is in beta. Only the latest release gets security fixes.

## What InstaticKit is trusted with

InstaticKit manages other people's websites, so it holds powerful credentials. Know these
before you install it.

- **The host agent is root on its host.** `instatickit-agent` holds the Docker socket, which is
  equivalent to root. It limits what InstaticKit can ask of it: a closed command set,
  validated payloads, only pinned `ghcr.io/corebunch/instatic` images, and only resources
  carrying its own label. The limits hold even if InstaticKit itself is compromised. It
  connects out and needs no open port. See [docs/host-agent.md](docs/host-agent.md).
- **The agent channel is signed.** Each agent has its own Ed25519 key, created on the host
  during enrollment. Every request is signed and carries a timestamp and a nonce, so a captured
  request can't be replayed. Enrollment tokens are single-use, expire after 15 minutes, and are
  stored only as hashes.
- **`INSTATICKIT_MASTER_KEY` protects every stored secret.** Each site's `INSTATIC_SECRET_KEY` and every
  Railway or Render credential is encrypted with AES-256-GCM under this key. Anyone who has both
  the database and the key can read them. Keep the key out of the database backups, and rotate it
  as described in [docs/self-hosting.md](docs/self-hosting.md#the-master-key).
- **Provider credentials are broad.** A Railway workspace token can manage everything in that
  workspace. A Render API key reaches every workspace your Render account belongs to. InstaticKit
  only acts on the services it created or that you brought in, but the key itself isn't
  scoped. Use a separate Render account or workspace if that matters to you.
- **New Railway and Render sites start open.** Instatic's setup screen is open to whoever
  reaches it first. Railway and Render sites get a public address straight away, so finish
  Instatic's setup as soon as InstaticKit reports the site is ready. Docker sites are gated
  at the edge proxy instead: until you confirm setup is done, only a browser that opened the
  one-time claim link from InstaticKit gets through.
- **Accounts.** Passwords are hashed with Argon2id. Sessions are random tokens stored as hashes
  in `HttpOnly`, `SameSite=Lax` cookies, and requests from other origins are rejected. Sign-in
  and token endpoints are rate-limited. Invitation and password-reset links are single-use,
  expire, and are stored only as hashes.
- **Logs.** Tokens, keys and passwords are redacted before anything is logged or shown in an
  operation's log.

## Out of scope

- Vulnerabilities in Instatic itself. Report those to
  [corebunch/instatic](https://github.com/corebunch/instatic).
- Attacks that need the master key, root on the InstaticKit server, or an owner's session.
