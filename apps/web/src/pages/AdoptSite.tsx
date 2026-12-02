import { slugify, type CreateProjectResponse, type ExistingSiteDto, type ExistingSitesResponse, type ListResponse, type ProviderConnectionDto } from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { api } from "../api";
import { providerName } from "../format";
import { Checkbox, EmptyState, Field, FormError, PageHeader, ProviderChip } from "../components/ui";
import { useResource, useSubmit } from "../hooks";

/**
 * Bring an Instatic site that already runs in a connected Railway or Render
 * account into InstaticKit (feasibility doc §30). Nothing changes at the
 * provider when it's brought in.
 */
export function AdoptSite() {
  const navigate = useNavigate();
  const [connections] = useResource<ListResponse<ProviderConnectionDto>>("/provider-connections");
  const accounts =
    connections.state === "ready"
      ? connections.data.items.filter((connection) => (connection.providerId === "railway" || connection.providerId === "render") && connection.status === "valid")
      : [];
  const [accountId, setAccountId] = useState<string | null>(null);
  const account = accounts.find((candidate) => candidate.id === accountId) ?? accounts[0];
  const [sites, reloadSites] = useResource<ExistingSitesResponse>(account ? `/provider-connections/${account.id}/existing-sites` : null);
  const [ref, setRef] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [setupFinished, setSetupFinished] = useState(true);

  const list = sites.state === "ready" ? sites.data.items : [];
  const usable = list.filter((site) => site.blockers.length === 0);
  const site = list.find((candidate) => candidate.ref === ref && candidate.blockers.length === 0) ?? usable[0];
  const effectiveName = nameEdited ? name : site ? displayName(site.name) : "";
  const where = account ? providerName(account.providerId) : "the provider";

  const { submit, pending, error, fields } = useSubmit(
    useCallback(
      async (body: Record<string, unknown>) => {
        const created = await api.post<CreateProjectResponse>("/projects/adopt", body);
        navigate(`/projects/${created.project.id}`);
      },
      [navigate],
    ),
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!account || !site) return;
    void submit({ providerConnectionId: account.id, ref: site.ref, name: effectiveName, slug: slugify(effectiveName), setupFinished });
  };

  const header = (
    <PageHeader
      title="Bring in a site"
      crumbs={
        <>
          <Link to="/projects">Projects</Link>
          <span aria-hidden="true">›</span>
          <span>Bring in</span>
        </>
      }
      description="Manage an Instatic site you already run on Railway or Render from here, without moving or redeploying it."
    />
  );

  if (connections.state === "ready" && accounts.length === 0) {
    return (
      <>
        {header}
        <EmptyState title="Connect the account the site runs in" action={<Link to="/hosting" className="button button-primary">Open Hosting</Link>}>
          <p>InstaticKit looks for Instatic sites in your connected Railway and Render accounts. Connect the one your site runs in, then come back.</p>
        </EmptyState>
      </>
    );
  }

  return (
    <>
      {header}
      <form className="panel wizard" onSubmit={onSubmit} noValidate>
        <fieldset>
          <legend>1 · Account</legend>
          <div className="choice-list" role="group" aria-label="Account">
            {accounts.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                className="choice"
                aria-pressed={account?.id === candidate.id}
                onClick={() => {
                  setAccountId(candidate.id);
                  setRef(null);
                }}
              >
                <span className="project-card-head">
                  <strong className="truncate">{candidate.displayName.replace(/^(Railway|Render) · /, "")}</strong>
                  <ProviderChip providerId={candidate.providerId} />
                </span>
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset>
          <legend>2 · Site</legend>
          {sites.state === "loading" && <p className="muted">Looking for Instatic sites in {where}…</p>}
          <FormError message={sites.state === "error" ? sites.error.message : null} />
          {sites.state === "ready" && list.length === 0 && (
            <p className="muted">
              No Instatic services in this account. InstaticKit looks for services running the <span className="mono">ghcr.io/corebunch/instatic</span> image.
            </p>
          )}
          {list.length > 0 && (
            <div className="choice-list" role="group" aria-label="Site">
              {list.map((candidate) => (
                <SiteChoice key={candidate.ref} site={candidate} selected={site?.ref === candidate.ref} onSelect={() => setRef(candidate.ref)} />
              ))}
            </div>
          )}
          {sites.state === "ready" && (
            <p className="field-hint">
              Changed something in {where}?{" "}
              <button type="button" className="button-ghost button-sm" onClick={reloadSites}>
                Look again
              </button>
            </p>
          )}
        </fieldset>

        {site && (
          <fieldset>
            <legend>3 · Name</legend>
            <Field
              label="Project name"
              value={effectiveName}
              onChange={(event) => {
                setNameEdited(true);
                setName(event.target.value);
              }}
              error={fields.name ?? fields.slug}
            />
            <Checkbox
              label="Instatic's setup is finished on this site"
              checked={setupFinished}
              onChange={(event) => setSetupFinished(event.target.checked)}
              hint="If not, the site is shown as open to anyone until you finish it and confirm here."
            />
          </fieldset>
        )}

        {site && (
          <section className="review" aria-label="Review">
            <h2>What will happen</h2>
            <ul>
              <li>
                <strong>Nothing changes in {where}.</strong> InstaticKit records the service, its {account?.providerId === "render" ? "disk" : "volume"} and its address, and
                checks that it answers.
              </li>
              {site.holdsKey ? (
                <li>Its encryption key is stored encrypted, as for sites InstaticKit creates.</li>
              ) : (
                <li>InstaticKit can't read its encryption key, so it won't hold one for this site.</li>
              )}
              {site.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
              <li>From then on, updates, restarts, backups and domains here act on this service. Don't also manage it from another InstaticKit.</li>
              <li>If you remove it from InstaticKit later, you choose whether it keeps running in {where}, is stopped, or is deleted.</li>
            </ul>
          </section>
        )}

        <FormError message={error} />
        <div className="form-actions">
          <button type="submit" className="button-primary" disabled={pending || !site || !effectiveName.trim()}>
            {pending ? "Bringing it in…" : "Bring it in"}
          </button>
          <Link to="/projects/new" className="button button-quiet">
            Create a new site instead
          </Link>
        </div>
      </form>
    </>
  );
}

/** A service name like "harbor-coffee" as a project name: "Harbor Coffee". */
const displayName = (service: string) => service.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()).trim();

function SiteChoice({ site, selected, onSelect }: { site: ExistingSiteDto; selected: boolean; onSelect: () => void }) {
  const blocked = site.blockers.length > 0;
  return (
    <button type="button" className="choice" aria-pressed={selected} disabled={blocked} onClick={onSelect}>
      <span className="project-card-head">
        <strong className="truncate">{site.name}</strong>
        <span className="muted small">{site.version ? `Instatic ${site.version}` : site.image.split("/").at(-1)}</span>
      </span>
      <span className="muted small truncate">{site.location}</span>
      {site.hostname && <span className="mono small truncate">{site.hostname}</span>}
      {blocked ? (
        <span className="small" style={{ color: "var(--warning-text)" }}>
          {site.blockers[0]}
        </span>
      ) : (
        <ul className="choice-features">
          <li>
            {site.databaseType === "postgres"
              ? `Postgres database service${site.storagePath ? `; uploads on ${site.storagePath}` : ""}`
              : site.storagePath
                ? `Data on ${site.storagePath}`
                : "No storage"}
          </li>
          <li className={site.holdsKey ? undefined : "warn"}>{site.holdsKey ? "Encryption key readable" : "Encryption key not readable"}</li>
          {site.customDomains.length > 0 && <li>{site.customDomains.join(", ")}</li>}
        </ul>
      )}
    </button>
  );
}
