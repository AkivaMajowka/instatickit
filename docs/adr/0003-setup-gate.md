# 3. Gate new Docker sites at the edge proxy until setup is confirmed

**Status:** accepted, 2026-11-10 · [log D11, §3.2](../history/feasibility-reconciliation.md#32-docker-host-agent)

## Context
On a fresh Instatic site, the first person to complete setup becomes its owner. InstaticKit
publishes new sites on predictable hostnames, and each certificate appears in Certificate
Transparency logs, which scanners watch. A new site could be claimed by a stranger within
minutes.

## Decision
The edge proxy refuses all requests to a new Docker site unless they carry a claim cookie. The
cookie is set by a one-time link that InstaticKit opens for the user. When the user confirms
"I've finished Instatic setup", the gate is removed. It lives entirely in proxy configuration and
uses no Instatic API.

## Consequences
- Docker sites can't be taken over during setup.
- Railway and Render can't be gated this way; the dashboard warns and asks the user to finish setup
  straight away.
- Setup confirmation is manual, because Instatic's setup-status endpoint is undocumented and
  internal.
