# Docker host agent

`instatickit-agent` (`apps/agent`) runs on each Docker host and is the only part of InstaticKit
with Docker access. InstaticKit itself, both API and worker, never talks to a Docker engine.

## Why an agent

Docker socket access is equivalent to root on the host. With the agent:

- **No inbound port.** The agent connects out to InstaticKit and long-polls for work, so hosts
  need no open port and can sit behind NAT.
- **A closed command set.** InstaticKit can only ask for the commands the agent implements, with
  strictly validated payloads. It can never send Docker options, shell commands or file paths.
- **Agent-side policy.** The policy holds even if InstaticKit is compromised:
  - only pinned `ghcr.io/corebunch/instatic` images (semver tag or digest);
  - resource names derived by the agent from the instance ID;
  - every resource labelled `instatickit.managed=true`, and nothing unlabelled is ever touched.

## Enrollment

1. An owner or admin adds a host. InstaticKit returns a one-time token, prefixed `ike_`. It
   expires after 15 minutes, only its hash is stored, and re-issuing it invalidates the
   previous one.
2. On the host:

   ```sh
   instatickit-agent enroll --url https://instatickit.example.com --token ike_...
   instatickit-agent run
   ```

3. `enroll` generates an Ed25519 key pair and signs the enrollment request with the new key,
   which proves possession. InstaticKit binds the public key to the host. The private key stays
   in `$AGENT_STATE_DIR/agent.json` (mode `0600`).
4. Removing the host (**Remove** on its card, `revoke` in the API) locks the agent out on its
   next request and cancels its pending commands. An unused token stops working too. Nothing on
   the host is deleted.
5. **Reconnect:** an owner or admin can issue a token for an enrolled host too. Enrolling with
   it (`enroll --replace`, then a restart) binds a new key to the same host, so its sites stay
   attached; the old key stops working.

**InstaticKit's own server** needs no token. With `AGENT_LOCAL_SECRET_DIR` set, the agent writes
a random secret into that directory, a Docker volume that only the agent and the app mount (the
app read-only, as `INSTATICKIT_LOCAL_AGENT_SECRET_FILE`). Once the owner account exists, the agent sends
the secret with a request signed by its new key (`POST /agent/v1/local-enroll`); InstaticKit
checks it in constant time and that the agent reports InstaticKit's own hostname, then connects
the server, or reconnects it if it is already listed. Reading the volume needs root on the
server, which already grants everything the agent can do.

The InstaticKit URL must be `https`. The only exceptions are loopback addresses and single-label
Docker service names such as `http://app:8080`, because later commands carry instance secrets.

## Request authentication

Every agent request carries these headers: `x-instatickit-host`, `x-instatickit-timestamp`, `x-instatickit-nonce` and
`x-instatickit-signature`. The signature is Ed25519 over:

```
INSTATICKIT-AGENT-V1\n<METHOD>\n<path>\n<timestamp ms>\n<nonce>\n<sha256(body) hex>
```

InstaticKit rejects a request when any of these is true:
- the host is unknown, pending or revoked;
- the signature is bad;
- the timestamp is more than 60s off;
- the nonce was already seen within the window.

Every failure gets the same 401. The reason is logged for operators only.

## Commands

| Step | What happens |
|---|---|
| Dispatch | A worker step calls `dispatchAgentCommand`, keyed by operation and step. Retrying the step attaches to the same command. A failed or expired command is re-queued in place. |
| Claim | The agent long-polls `POST /agent/v1/commands/claim`. A claim increments `attempt` and leases the command for its time budget. A command is never delivered after its `not_after` deadline (10 minutes by default), so a host that comes back later can't act on stale work. |
| Result | The agent posts the result together with its attempt. A late answer from an earlier delivery gets a 409 and is discarded. Results are validated against the protocol on both sides. |
| Replay safety | The agent journals successful results by command ID. A redelivered command returns the stored result instead of running again. |

Commands:

| Command | What the agent does |
|---|---|
| `preflight` | Checks the Docker API version, Linux containers, the image's published platforms versus the host architecture (a hard failure, since Instatic crashes under emulation), free disk space, and other containers publishing 80/443. |
| `list_managed_resources` | Lists the containers, volumes and networks that carry the management label. |
| `ensure_edge_proxy` | Creates or starts the Caddy edge proxy (`caddy:2.10.2-alpine`, fixed in the agent) and loads the route table. |
| `pull_image` | Pulls the pinned image for this host's platform and returns its digest. It refuses an image built for another architecture. |
| `ensure_instance_network` / `ensure_instance_volumes` | Creates a per-site bridge network and the site's named volumes, labelled with the instance. |
| `ensure_instance_container` | Builds the container itself from a validated request: digest-pinned image, allowlisted environment, the site's own volumes at fixed paths, no published ports, `CapDrop: ALL`, `no-new-privileges`, and memory and PID limits. Any configuration change recreates the container on the same volumes. |
| `set_instance_route` | Routes the hostname to the site through the edge proxy, with the setup gate while the site is unclaimed. |
| `probe_instance` | Reports healthy only when the container is running, Docker's own healthcheck passes, and `/health` answers through the edge proxy. It can wait until healthy. |
| `restart_instance` / `stop_instance` | Restarts or stops the site's own container. |
| `remove_instance` | Removes the route, container and network. Volumes are kept unless both InstaticKit asks to destroy them and the host sets `ALLOW_DATA_DELETION=true`. |

Secrets such as the instance key and the claim token are never part of a stored command. A
payload carries `{ "secret": "INSTATIC_SECRET_KEY" }`. At claim time, InstaticKit resolves the
reference, but only for an instance placed on the claiming agent's own host.

## Edge proxy and setup gate

- **One Caddy container per host.** It publishes 80 and 443 and joins each site's network, so
  sites never publish ports and can't reach each other.
- **Admin API.** It listens on Caddy's own loopback, `127.0.0.1:2019`. The agent loads the
  whole configuration through `docker exec`, and other containers can't reach the API.
- **Survives InstaticKit outages.** `caddy run --resume` restores the last configuration if
  Caddy restarts, with no agent or InstaticKit involved.
- **Setup gate.** A new site answers 403 until the owner opens the one-time claim link from
  InstaticKit. That link sets an HttpOnly cookie. **Finish setup** removes the gate.
- **Probe listener.** A separate HTTP listener on port 8099, bound to the host's loopback,
  serves `/health` per hostname for the agent's probes. Unknown hosts and paths return 404,
  never Caddy's default empty 200.

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_STATE_DIR` | `/var/lib/instatickit-agent` | Key, enrollment state, command journal |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker Engine socket |
| `AGENT_DISK_PATH` | Docker's root dir | Filesystem to measure for free space. Mount it when running in a container. |

The container image and Compose service come in roadmap step 5.

## Testing

- `bun run test` runs the agent with a fake Docker, plus an in-process end-to-end test of
  API, worker and agent.
- `bun run test:docker` runs the read-only checks against a real engine, using
  `TEST_DOCKER_SOCKET`.

## Host hardening

The agent restricts what InstaticKit can ask of Docker. A few protections belong to the server
itself, and should be part of setting up a host:

- **Block cloud metadata from containers.** On most cloud servers, any container can reach
  the provider's metadata service at `169.254.169.254`. That service can hand out credentials
  for the server's cloud account. A compromised plugin in one site could use it. Block it for
  containers, for example:
  `iptables -I DOCKER-USER -d 169.254.169.254 -j REJECT`. Use your distribution's way to make
  the rule persistent.
- **Don't publish other services on `0.0.0.0`.** Site containers can reach ports published on
  the server's public interfaces through their network gateway. Bind admin tools and databases
  to `127.0.0.1`, or keep them on internal Docker networks. The edge proxy's probe port is
  already loopback-only.
- **Keep Docker access to the agent.** Membership of the `docker` group is equivalent to root.
  Don't add other users to it.
- **Leave `ALLOW_DATA_DELETION` unset** unless you want InstaticKit to be able to destroy site
  volumes. Without it, data is only ever kept.

Built-in limits: each site container is capped at 1 GiB of memory, 2 CPUs and 1,024
processes. It runs with no Linux capabilities and `no-new-privileges`, and it publishes no
ports.

What the agent protects in transit: claim tokens and site keys are delivered only at claim
time, over HTTPS. They are loaded into the edge proxy from a private file, never as a command
argument, because any user on the server can read another process's arguments.

