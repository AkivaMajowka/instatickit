# Architecture decision records

Each record states one decision: the situation, what was decided, and what it costs. They were
extracted from the [working log](../history/feasibility-reconciliation.md), which has the evidence and the full discussion; the
section is linked from each record. New significant decisions get a new record, numbered next.

| # | Decision | Status |
|---|---|---|
| [0001](0001-control-plane-not-host.md) | InstaticKit is a control plane; sites never depend on it | Accepted |
| [0002](0002-host-agent.md) | Docker access only through an outbound host agent with a closed command set | Accepted |
| [0003](0003-setup-gate.md) | Gate new Docker sites at the edge proxy until setup is confirmed | Accepted |
| [0004](0004-operations-in-postgres.md) | Durable operations in Postgres, with leases and fencing | Accepted |
| [0005](0005-instatickit-holds-site-keys.md) | InstaticKit generates and holds each site's secret key | Accepted |
| [0006](0006-deployment-profiles.md) | One deployment profile per provider, following Instatic's official setups | Accepted |
| [0007](0007-railway-workspace-token.md) | Railway through a workspace token, OAuth later | Accepted |
| [0008](0008-docker-backups-on-host.md) | Docker backups on the site's own server first | Accepted |
| [0009](0009-drift-observe-only.md) | Notice changes made outside InstaticKit; never repair on its own | Accepted |
| [0010](0010-passphrase-export.md) | Move InstaticKit with a passphrase-encrypted export | Accepted |
| [0011](0011-bring-in-without-changes.md) | Bring in existing sites without changing them | Accepted |
| [0012](0012-apache-2.md) | Licence: Apache-2.0 | Accepted |
| [0013](0013-update-from-dashboard.md) | Update InstaticKit from the dashboard, through the agent on its own server | Proposed |
