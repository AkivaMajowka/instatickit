# 2. Docker access only through an outbound host agent with a closed command set

**Status:** accepted, 2026-11-10 · [log §2, §3.2](../history/feasibility-reconciliation.md#32-docker-host-agent) · [host-agent.md](../host-agent.md)

## Context
The first design held Docker TLS credentials in InstaticKit and talked to remote Docker engines
directly. Docker API access is root on the host, so a compromised InstaticKit would have been
root on every server, and every host would need an open Docker port.

## Decision
A small agent runs on each host and is the only component with the Docker socket. It connects
**out** to InstaticKit and long-polls for commands, so hosts need no open port. Each agent has
an Ed25519 identity created at enrollment; every request is signed with a timestamp and nonce.
The agent accepts only a closed set of schema-validated commands and enforces its own policy:
only pinned `ghcr.io/corebunch/instatic` images, resource names derived from the instance ID,
only resources carrying its label, no bind mounts or privileges, and data deletion only when
also allowed locally.

## Consequences
- A compromised InstaticKit can only ask for what the agent's command set allows.
- New Docker features need a new agent command and an agent release.
- The API and worker have no Docker access at all, which keeps them simple to deploy.
