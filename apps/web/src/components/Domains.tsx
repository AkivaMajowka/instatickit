import { can, type AcceptedOperationResponse, type AddDomainResponse, type DomainDto, type DomainsResponse, type InstanceDto } from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { timeAgo } from "../format";
import { usePolledResource, useSubmit } from "../hooks";
import { useSession } from "../session";
import { ConfirmDialog, Field, FormError, StatusBadge } from "./ui";

const CHANGING = new Set<DomainDto["status"]>(["activating", "removing"]);

function certificateText(domain: DomainDto): string | null {
  if (domain.status !== "active") return null;
  switch (domain.certificateState) {
    case "trusted":
      return `HTTPS certificate from ${domain.certificateIssuer ?? "a public CA"}${domain.certificateNotAfter ? `, valid until ${new Date(domain.certificateNotAfter).toLocaleDateString()}` : ""}.`;
    case "pending":
      return "Waiting for an HTTPS certificate.";
    case "untrusted":
      return `The HTTPS certificate isn't publicly trusted${domain.certificateIssuer ? ` (issued by ${domain.certificateIssuer})` : ""}.`;
    default:
      return null;
  }
}

/** The DNS records a provider asked for (Railway: a CNAME and a TXT per domain), and whether it sees each yet. */
function DnsRecords({ records }: { records: DomainDto["dnsRecords"] }) {
  return (
    <table className="dns-records">
      <thead>
        <tr>
          <th scope="col">Type</th>
          <th scope="col">Name</th>
          <th scope="col">Value</th>
          <th scope="col">
            <span className="visually-hidden">Seen</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {records.map((record) => (
          <tr key={`${record.type}:${record.host}`}>
            <td>{record.type}</td>
            <td className="mono">{record.host}</td>
            <td className="mono">{record.value}</td>
            <td className={record.ok ? "dns-ok" : "dns-missing"}>{record.ok ? "Seen" : "Not yet"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Custom domains on top of a site's default address. Docker: DNS is checked
 * first, then the site restarts for a few seconds so Instatic accepts logins
 * from the new address. Render and Railway verify DNS and issue the certificate
 * themselves; once a domain routes, the site is redeployed for the same reason.
 */
export function Domains({ instance, onQueued }: { instance: InstanceDto; onQueued: (operationId: string) => void }) {
  const { me } = useSession();
  const canChange = can(me.role, "projects:deploy");
  const [list, reload] = usePolledResource<DomainsResponse>(`/instances/${instance.id}/domains`, (data) =>
    data.items.some((domain) => CHANGING.has(domain.status)),
  );
  const [hostname, setHostname] = useState("");
  const [removing, setRemoving] = useState<DomainDto | null>(null);
  const busy = instance.activeOperationId !== null;

  const queued = useCallback(
    (operationId: string) => {
      onQueued(operationId);
      reload();
    },
    [onQueued, reload],
  );
  const add = useSubmit(
    useCallback(async () => {
      const { operationId } = await api.post<AddDomainResponse>(`/instances/${instance.id}/domains`, { hostname });
      setHostname("");
      queued(operationId);
    }, [instance.id, hostname, queued]),
  );
  const act = useSubmit(
    useCallback(
      async (path: string, body?: unknown) => {
        const { operationId } = await api.post<AcceptedOperationResponse>(path, body);
        queued(operationId);
      },
      [queued],
    ),
  );
  const remove = useSubmit(
    useCallback(async () => {
      if (!removing) return;
      const { operationId } = await api.post<AcceptedOperationResponse>(`/domains/${removing.id}/remove`);
      setRemoving(null);
      queued(operationId);
    }, [removing, queued]),
  );

  const onAdd = (event: FormEvent) => {
    event.preventDefault();
    void add.submit();
  };

  const data = list.state === "ready" ? list.data : null;
  const items = data?.items ?? [];
  const defaultIsPrimary = !items.some((domain) => domain.isPrimary);
  const target = data?.target;

  return (
    <section className="panel">
      <h2>Domains</h2>
      <ul className="domain-list">
        <li className="domain-item">
          <div>
            <span className="mono">{instance.hostname}</span>
            <span className="muted small">Default address</span>
          </div>
          <div className="domain-actions">
            {defaultIsPrimary ? (
              <span className="badge badge-primary">Primary</span>
            ) : (
              canChange && (
                <button type="button" className="button-quiet" disabled={busy || act.pending} onClick={() => void act.submit(`/instances/${instance.id}/primary-address`, { domainId: null })}>
                  Make primary
                </button>
              )
            )}
          </div>
        </li>
        {items.map((domain) => (
          <li key={domain.id} className="domain-item">
            <div>
              <span className="mono">{domain.hostname}</span>
              {certificateText(domain) && <p className="muted small">{certificateText(domain)}</p>}
              {domain.errorMessage && domain.status !== "active" && <p className="field-error small">{domain.errorMessage}</p>}
              {domain.errorMessage && domain.status === "active" && domain.certificateState !== "trusted" && (
                <p className="muted small">{domain.errorMessage}</p>
              )}
              {domain.lastCheckedAt && <p className="muted small">Checked {timeAgo(domain.lastCheckedAt)}</p>}
            </div>
            <div className="domain-actions">
              {domain.isPrimary ? <span className="badge badge-primary">Primary</span> : domain.status !== "active" && <StatusBadge status={domain.status} />}
              {canChange && domain.status === "active" && !domain.isPrimary && (
                <button type="button" className="button-quiet" disabled={busy || act.pending} onClick={() => void act.submit(`/instances/${instance.id}/primary-address`, { domainId: domain.id })}>
                  Make primary
                </button>
              )}
              {canChange && (domain.status === "failed" || domain.status === "pending_dns" || (domain.status === "active" && domain.certificateState !== "trusted")) && (
                <button type="button" className="button-quiet" disabled={busy || act.pending} onClick={() => void act.submit(`/domains/${domain.id}/check`)}>
                  Check again
                </button>
              )}
              {canChange && !CHANGING.has(domain.status) && (
                <button type="button" className="button-quiet" disabled={busy} onClick={() => setRemoving(domain)}>
                  Remove
                </button>
              )}
            </div>
            {domain.dnsRecords.length > 0 && domain.status !== "active" && <DnsRecords records={domain.dnsRecords} />}
          </li>
        ))}
      </ul>
      <FormError message={act.error ?? (list.state === "error" ? list.error.message : null)} />

      {canChange && data?.blocked && <p className="callout">{data.blocked}</p>}
      {canChange && !data?.blocked && (
        <form className="inline-form" onSubmit={onAdd} noValidate>
          <Field
            label="Add a domain"
            value={hostname}
            onChange={(event) => setHostname(event.target.value)}
            placeholder="For example, www.example.com"
            autoCapitalize="none"
            spellCheck={false}
            hint={
              target?.kind === "render" ? (
                <>
                  First point it at Render: a CNAME to <span className="mono">{target.hostname}</span>. For a root domain (example.com), use an
                  ALIAS or ANAME record to it if your DNS host has one, or else an A record to <span className="mono">{target.apexAddress}</span>.{" "}
                  {target.notes.join(" ")} Once Render verifies it, the site is redeployed so Instatic accepts the new address.
                </>
              ) : target?.kind === "railway" ? (
                <>
                  Railway shows the DNS records for it once added: a CNAME and a TXT record, both needed. {target.notes.slice(1).join(" ")} Once Railway
                  routes it, the site is redeployed so Instatic accepts the new address.
                </>
              ) : target ? (
                <>
                  First point it at this site's server: an A record to{" "}
                  <span className="mono">{target.addresses.length ? target.addresses.join(" or ") : "the server's address"}</span>, or a CNAME to{" "}
                  <span className="mono">{target.hostname}</span>. With Cloudflare, use DNS only. Adding a domain restarts the site for a few seconds.
                </>
              ) : undefined
            }
            error={add.fields.hostname}
          />
          <button type="submit" className="button-primary" disabled={busy || add.pending || !hostname.trim()}>
            Add domain
          </button>
        </form>
      )}
      <FormError message={add.error} />

      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.hostname ?? "this domain"}?`}
        confirmLabel="Remove domain"
        danger
        pending={remove.pending}
        onConfirm={() => void remove.submit()}
        onClose={() => setRemoving(null)}
      >
        <p>
          The site stops answering on this domain and {instance.providerId === "docker" ? "restarts for a few seconds" : "is redeployed"}. It keeps working on its other addresses. Remove the DNS
          record afterwards if you no longer need it.
        </p>
        <FormError message={remove.error} />
      </ConfirmDialog>
    </section>
  );
}
