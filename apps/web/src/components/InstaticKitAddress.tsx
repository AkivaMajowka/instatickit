import type { AcceptedOperationResponse, AddDomainResponse, DomainDto, InstaticKitAddressesResponse } from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { api } from "../api";
import { timeAgo } from "../format";
import { usePolledResource, useSubmit } from "../hooks";
import { useSession } from "../session";
import { OperationPanel } from "./OperationPanel";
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

/**
 * InstaticKit's own address. Domains are routed next to the install address, which always
 * keeps working; one becomes the main address only when confirmed from that address.
 */
export function InstaticKitAddress() {
  const { me } = useSession();
  const isOwner = me.role === "owner";
  const [list, reload] = usePolledResource<InstaticKitAddressesResponse>("/instatickit/addresses", (data) => data.items.some((domain) => CHANGING.has(domain.status)));
  const [hostname, setHostname] = useState("");
  const [operationId, setOperationId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<DomainDto | null>(null);
  const here = window.location.origin;

  const queued = useCallback(
    (id: string) => {
      setOperationId(id);
      reload();
    },
    [reload],
  );
  const add = useSubmit(
    useCallback(async () => {
      const { operationId: id } = await api.post<AddDomainResponse>("/instatickit/domains", { hostname });
      setHostname("");
      queued(id);
    }, [hostname, queued]),
  );
  const check = useSubmit(
    useCallback(
      async (domain: DomainDto) => {
        const { operationId: id } = await api.post<AcceptedOperationResponse>(`/instatickit/domains/${domain.id}/check`);
        queued(id);
      },
      [queued],
    ),
  );
  const makeMain = useSubmit(
    useCallback(
      async (domainId: string | null) => {
        await api.post<InstaticKitAddressesResponse>("/instatickit/primary-address", { domainId });
        reload();
      },
      [reload],
    ),
  );
  const remove = useSubmit(
    useCallback(async () => {
      if (!removing) return;
      const response = await api.post<AcceptedOperationResponse | undefined>(`/instatickit/domains/${removing.id}/remove`);
      setRemoving(null);
      if (response?.operationId) queued(response.operationId);
      else reload();
    }, [removing, queued, reload]),
  );

  const onAdd = (event: FormEvent) => {
    event.preventDefault();
    void add.submit();
  };

  if (list.state !== "ready") {
    return (
      <section className="panel">
        <h2>InstaticKit's address</h2>
        {list.state === "error" ? <FormError message={list.error.message} /> : <p className="muted">Loading…</p>}
      </section>
    );
  }
  const data = list.data;
  const busy = data.items.some((domain) => CHANGING.has(domain.status));
  const target = data.targetAddresses.length ? data.targetAddresses.join(" or ") : "this server's IP address";

  /** "Make main" works only from the address itself; elsewhere, offer to open it. */
  const mainAction = (origin: string, domainId: string | null) =>
    origin === here ? (
      <button type="button" className="button-quiet" disabled={makeMain.pending} onClick={() => void makeMain.submit(domainId)}>
        Make main address
      </button>
    ) : (
      <a className="button-quiet" href={`${origin}/settings/address`}>
        Open to make main
      </a>
    );

  return (
    <>
      <section className="panel tint-blue">
        <h2>InstaticKit's address</h2>
        <p className="small subtle">
          Where you and your team open InstaticKit. Invitation links, password reset links and server setup commands use the main address. Each
          address has its own sign-in.
        </p>
        <ul className="domain-list">
          <li className="domain-item">
            <div>
              <span className="mono">{data.install.hostname}</span>
              <span className="muted small">Install address. It always keeps working, as a way back in.</span>
            </div>
            <div className="domain-actions">
              {data.install.isPrimary ? <span className="badge badge-primary">Main</span> : isOwner && mainAction(data.install.origin, null)}
            </div>
          </li>
          {data.items.map((domain) => (
            <li key={domain.id} className="domain-item">
              <div>
                <span className="mono">{domain.hostname}</span>
                {certificateText(domain) && <p className="muted small">{certificateText(domain)}</p>}
                {domain.errorMessage && domain.status !== "active" && <p className="field-error small">{domain.errorMessage}</p>}
                {domain.errorMessage && domain.status === "active" && domain.certificateState !== "trusted" && <p className="muted small">{domain.errorMessage}</p>}
                {domain.lastCheckedAt && <p className="muted small">Checked {timeAgo(domain.lastCheckedAt)}</p>}
              </div>
              <div className="domain-actions">
                {domain.isPrimary ? <span className="badge badge-primary">Main</span> : domain.status !== "active" && <StatusBadge status={domain.status} />}
                {isOwner && domain.status === "active" && !domain.isPrimary && mainAction(`https://${domain.hostname}`, domain.id)}
                {isOwner && (domain.status === "failed" || (domain.status === "active" && domain.certificateState !== "trusted")) && (
                  <button type="button" className="button-quiet" disabled={busy || check.pending} onClick={() => void check.submit(domain)}>
                    Check again
                  </button>
                )}
                {isOwner && !CHANGING.has(domain.status) && (
                  <button type="button" className="button-quiet" disabled={busy} onClick={() => setRemoving(domain)}>
                    Remove
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
        <FormError message={makeMain.error ?? check.error} />

        {!isOwner ? (
          <p className="field-hint">Only the owner can change InstaticKit's address.</p>
        ) : !data.server ? (
          <p className="callout">
            To add a domain from here, the server InstaticKit runs on has to be connected: its agent is what routes the new address. It
            connects by itself shortly after setup. If it isn't listed under <Link to="/hosting">Hosting</Link> after a minute, choose{" "}
            <strong>Add a server</strong> there and run the second command it shows, in the folder InstaticKit is installed in.
          </p>
        ) : (
          <form className="inline-form" onSubmit={onAdd} noValidate>
            <Field
              label="Add a domain"
              value={hostname}
              onChange={(event) => setHostname(event.target.value)}
              placeholder="For example, studio.youragency.com"
              autoCapitalize="none"
              spellCheck={false}
              hint={
                <>
                  First create an A record for it to <span className="mono">{target}</span>, or a CNAME to{" "}
                  <span className="mono">{data.install.hostname}</span>. With Cloudflare, use DNS only. InstaticKit checks the DNS, routes the domain and gets
                  its HTTPS certificate.
                  {!data.server.online && ` The agent on ${data.server.name} hasn't connected recently, so this will wait for it.`}
                </>
              }
              error={add.fields.hostname}
            />
            <button type="submit" className="button-primary" disabled={busy || add.pending || !hostname.trim()}>
              Add domain
            </button>
          </form>
        )}
        <FormError message={add.error} />
      </section>

      {operationId && (
        <section className="panel">
          <OperationPanel operationId={operationId} onSettled={reload} />
        </section>
      )}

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
          InstaticKit stops answering on this domain.
          {removing?.isPrimary && ` The install address, ${data.install.hostname}, becomes the main address again.`}
          {removing && here === `https://${removing.hostname}` && " You're using it right now, so open InstaticKit at another address afterwards."}
        </p>
        <FormError message={remove.error} />
      </ConfirmDialog>
    </>
  );
}
