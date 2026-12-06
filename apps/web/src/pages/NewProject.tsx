import { slugify, type CreateProjectResponse, type HostDto, type ListResponse, type ProjectDto, type ProviderConnectionDto } from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { api } from "../api";
import { EmptyState, Field, FormError, PageHeader, ProviderChip, SelectField } from "../components/ui";
import { useResource, useSubmit } from "../hooks";
import { useReleases } from "../releases";
import { useSession } from "../session";

const RELEASES_URL = "https://github.com/corebunch/instatic/releases";

type Target = { kind: "host"; host: HostDto } | { kind: "railway" | "render"; connection: ProviderConnectionDto };

type Choice = { target: Target; key: string; title: string; providerId: "docker" | "railway" | "render"; features: { text: string; tone?: "no" | "warn" }[]; disabledReason: string | null };

export function NewProject() {
  const { me } = useSession();
  const navigate = useNavigate();
  const [hosts] = useResource<ListResponse<HostDto>>("/hosts");
  const [connections] = useResource<ListResponse<ProviderConnectionDto>>("/provider-connections");
  const [projects] = useResource<ListResponse<ProjectDto>>("/projects");
  const releases = useReleases();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [targetKey, setTargetKey] = useState("");
  const [version, setVersion] = useState<string | null>(null);
  const [databaseChoice, setDatabaseChoice] = useState<"sqlite" | "postgres">("sqlite");

  const baseDomain = me.workspace.baseDomain;
  const hostList = hosts.state === "ready" ? hosts.data.items.filter((host) => host.status !== "revoked" && host.status !== "pending_enrollment") : [];
  const accounts =
    connections.state === "ready"
      ? connections.data.items.filter((connection) => (connection.providerId === "railway" || connection.providerId === "render") && connection.status !== "disconnected")
      : [];

  // Every place a site could go, with what it offers and, if it can't be used now, why.
  const choices: Choice[] = [
    ...hostList.map((host): Choice => ({
      target: { kind: "host", host },
      key: `host:${host.id}`,
      title: host.name,
      providerId: "docker",
      features: [
        { text: "Private until Instatic's setup is finished" },
        { text: "Backups and restore in InstaticKit" },
        { text: "Custom domains with HTTPS" },
      ],
      disabledReason: !baseDomain ? "Set a base domain in Settings first." : host.status !== "online" || !host.connected ? "The host's agent is offline." : null,
    })),
    ...accounts.map((connection): Choice => {
      const render = connection.providerId === "render";
      return {
        target: { kind: connection.providerId as "railway" | "render", connection },
        key: `${connection.providerId}:${connection.id}`,
        title: connection.displayName.replace(/^(Railway|Render) · /, ""),
        providerId: connection.providerId as "railway" | "render",
        features: render
          ? [{ text: "Custom domains with HTTPS" }, { text: "Daily disk snapshots, restorable here" }, { text: "Billed by Render: paid instance and disk", tone: "warn" }, { text: "Open to anyone until setup is finished", tone: "warn" }]
          : [
              connection.limits?.backups
                ? { text: "Railway volume backups, restorable here" }
                : { text: `No backups on the ${connection.plan ?? "current"} plan`, tone: "no" as const },
              connection.limits?.customDomains ? { text: "Custom domains with HTTPS" } : { text: `No custom domains on the ${connection.plan ?? "current"} plan`, tone: "no" as const },
              ...(connection.sitesSleepWhenIdle ? [{ text: "Sleeps when idle (FREE plan)", tone: "warn" as const }] : []),
              { text: "Open to anyone until setup is finished", tone: "warn" },
            ],
        disabledReason: connection.status === "invalid" ? "The account's key was rejected. Replace it in Hosting." : !connection.hasRoom ? "No room for another site on this plan." : null,
      };
    }),
  ];
  const usableChoices = choices.filter((choice) => !choice.disabledReason);
  const choice = choices.find((candidate) => candidate.key === targetKey && !candidate.disabledReason) ?? usableChoices[0];
  const target = choice?.target;
  // Postgres is offered on Railway only, for now.
  const postgresAvailable = target?.kind === "railway" || target?.kind === "host";
  const database = postgresAvailable ? databaseChoice : "sqlite";

  const effectiveSlug = slugEdited ? slug : slugify(name);
  // Default to the newest Instatic release; without GitHub, the version the most recent project uses.
  const lastVersion = projects.state === "ready" ? projects.data.items.find((project) => project.instance)?.instance?.instaticVersion : undefined;
  const effectiveVersion = version ?? releases?.latest ?? lastVersion ?? "";

  const { submit, pending, error, fields } = useSubmit(
    useCallback(
      async (body: Record<string, unknown>) => {
        const created = await api.post<CreateProjectResponse>("/projects", body);
        navigate(`/projects/${created.project.id}`);
      },
      [navigate],
    ),
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!target) return;
    void submit({
      name,
      slug: effectiveSlug,
      ...(target.kind === "host" ? { hostId: target.host.id } : { providerConnectionId: target.connection.id }),
      instaticVersion: effectiveVersion,
      databaseType: database,
    });
  };

  const header = (
    <PageHeader
      title="New project"
      crumbs={<><Link to="/projects">Projects</Link><span aria-hidden="true">›</span><span>New</span></>}
      description={
        <>
          Create an Instatic site on one of your Docker hosts or hosting accounts. Already run one on Railway or Render?{" "}
          <Link to="/projects/bring-in">Bring it in</Link>.
        </>
      }
    />
  );
  const loading = hosts.state === "loading" || connections.state === "loading";
  if (!loading && choices.length === 0) {
    return (
      <>
        {header}
        <EmptyState title="There's nowhere to run a site yet" action={<Link to="/hosting" className="button button-primary">Open Hosting</Link>}>
          <p>Add a Docker server you control, or connect a Railway or Render account. Then come back to create the site.</p>
        </EmptyState>
      </>
    );
  }

  return (
    <>
      {header}
      <form className="panel wizard" onSubmit={onSubmit} noValidate>
        <fieldset>
          <legend>1 · Name</legend>
          <Field label="Project name" name="name" value={name} onChange={(event) => setName(event.target.value)} required error={fields.name} autoFocus placeholder="For example, Aurora Bakery" hint="Once the site is set up, the project takes the name you give it in Instatic." />
          <Field
            label="Slug"
            name="slug"
            value={effectiveSlug}
            onChange={(event) => {
              setSlugEdited(true);
              setSlug(event.target.value.toLowerCase());
            }}
            autoCapitalize="none"
            spellCheck={false}
            hint={
              target?.kind === "host" && effectiveSlug ? (
                <>
                  Its address: <span className="mono">{`${effectiveSlug}.${baseDomain}`}</span>
                </>
              ) : (
                "A short name, used in its address."
              )
            }
            error={fields.slug}
          />
        </fieldset>

        <fieldset>
          <legend>2 · Where it runs</legend>
          <div className="choice-list" role="group" aria-label="Where it runs">
            {choices.map((candidate) => (
              <button
                key={candidate.key}
                type="button"
                className="choice"
                aria-pressed={choice?.key === candidate.key}
                disabled={Boolean(candidate.disabledReason)}
                onClick={() => setTargetKey(candidate.key)}
              >
                <span className="project-card-head">
                  <strong className="truncate">{candidate.title}</strong>
                  <ProviderChip providerId={candidate.providerId} />
                </span>
                {candidate.disabledReason ? (
                  <span className="small" style={{ color: "var(--warning-text)" }}>
                    {candidate.disabledReason}
                  </span>
                ) : (
                  <ul className="choice-features">
                    {candidate.features.map((feature) => (
                      <li key={feature.text} className={feature.tone}>
                        {feature.text}
                      </li>
                    ))}
                  </ul>
                )}
              </button>
            ))}
          </div>
          {fields.hostId && <p className="field-error">{fields.hostId}</p>}
          <p className="field-hint">
            Hosting costs are on your own account. <Link to="/hosting">Add a host or account</Link>
          </p>
        </fieldset>

        <fieldset>
          <legend>3 · Database</legend>
          <div className="choice-list" role="group" aria-label="Database">
            <button type="button" className="choice" aria-pressed={database === "sqlite"} onClick={() => setDatabaseChoice("sqlite")}>
              <span className="project-card-head">
                <strong>SQLite</strong>
              </span>
              <ul className="choice-features">
                <li>The simplest: a file on the site's own storage</li>
                <li>Backed up with the site</li>
              </ul>
            </button>
            <button type="button" className="choice" aria-pressed={database === "postgres"} disabled={!postgresAvailable} onClick={() => setDatabaseChoice("postgres")}>
              <span className="project-card-head">
                <strong>Postgres</strong>
              </span>
              {!postgresAvailable ? (
                <span className="small" style={{ color: "var(--warning-text)" }}>
                  Available for sites on Railway and on your own servers, for now.
                </span>
              ) : target?.kind === "host" ? (
                <ul className="choice-features">
                  <li>A Postgres container next to the site, on its private network</li>
                  <li>Better when several people edit at once</li>
                  <li>Backed up with the site</li>
                  <li className="warn">Uses up to 512 MB more memory on the server</li>
                </ul>
              ) : (
                <ul className="choice-features">
                  <li>A separate Postgres service next to the site</li>
                  <li>Better when several people edit at once</li>
                  <li className="warn">Billed by Railway as a second service</li>
                  <li className="no">Backups in Railway, not here yet</li>
                </ul>
              )}
            </button>
          </div>
          {fields.databaseType && <p className="field-error">{fields.databaseType}</p>}
        </fieldset>

        <fieldset>
          <legend>4 · Instatic version</legend>
          {releases && releases.items.length > 0 ? (
            <SelectField label="Version" value={effectiveVersion} onChange={(event) => setVersion(event.target.value)} error={fields.instaticVersion} hint="A pinned release; updating later is one click.">
              {releases.items.slice(0, 12).map((release, index) => (
                <option key={release.version} value={release.version}>
                  {release.version}
                  {index === 0 ? " (latest)" : ""} · {new Date(release.publishedAt).toLocaleDateString()}
                </option>
              ))}
            </SelectField>
          ) : (
            <Field
              label="Version"
              name="instaticVersion"
              value={effectiveVersion}
              onChange={(event) => setVersion(event.target.value)}
              placeholder="0.0.21"
              autoCapitalize="none"
              spellCheck={false}
              hint={
                <>
                  A pinned release, never "latest". See{" "}
                  <a href={RELEASES_URL} target="_blank" rel="noopener noreferrer">
                    Instatic releases
                  </a>
                  .
                </>
              }
              error={fields.instaticVersion}
            />
          )}
        </fieldset>

        <section className="review" aria-label="Review">
          <h2>What will happen</h2>
          {target?.kind === "render" ? (
            <ul>
              <li>
                Create a Render web service in <strong>{target.connection.displayName}</strong> running Instatic {effectiveVersion || "…"}, following
                Instatic's Render setup: a 1 GB disk for the SQLite database and uploads, and an <span className="mono">onrender.com</span> address
                with HTTPS.
              </li>
              <li>
                <strong>Render bills it:</strong> disks need a paid instance type, so the site runs on Render's Starter instance, charged to your
                Render account along with the disk.
              </li>
              <li>Generate the site's encryption key. InstaticKit stores it encrypted and keeps it across every update.</li>
              <li>Each update has a short outage: with a disk, Render stops the old instance before starting the new one.</li>
              <li>
                <strong>Render can't keep a new site private.</strong> Finish Instatic's setup as soon as it is created, before anyone else finds its
                address.
              </li>
            </ul>
          ) : target?.kind === "railway" ? (
            <ul>
              <li>
                {database === "postgres" ? (
                  <>
                    Create a Railway project in <strong>{target.connection.displayName}</strong> following Instatic's official Railway Postgres setup:
                    an Instatic {effectiveVersion || "…"} service with a volume for uploads and a Railway address with HTTPS, and a Postgres service
                    for the database, with its own volume.
                  </>
                ) : (
                  <>
                    Create a Railway project in <strong>{target.connection.displayName}</strong> with one Instatic {effectiveVersion || "…"} service,
                    following Instatic's official Railway setup: a {target.connection.limits?.volumeMaxSizeMB ?? "…"} MB volume for the SQLite
                    database and uploads, and a Railway address with HTTPS.
                  </>
                )}
              </li>
              {database === "postgres" && (
                <li>
                  The database password is generated in Railway and stays there: the site reaches the database through Railway's own reference.
                  Back up both services in Railway; InstaticKit's backups cover SQLite sites only, for now.
                </li>
              )}
              <li>Generate the site's encryption key. InstaticKit stores it encrypted and keeps it across every update.</li>
              {target.connection.sitesSleepWhenIdle && (
                <li>
                  On Railway's FREE plan the site sleeps when nobody visits and takes a few seconds to wake. The plan allows{" "}
                  {target.connection.limits?.projects ?? 1} site{target.connection.limits?.projects === 1 ? "" : "s"}.
                </li>
              )}
              <li>
                <strong>Railway can't keep a new site private.</strong> Finish Instatic's setup as soon as it is created, before anyone else
                finds its address.
              </li>
            </ul>
          ) : (
            <ul>
              <li>
                Check that <strong>{target?.kind === "host" ? target.host.name : "the host"}</strong> can run Instatic {effectiveVersion || "…"}{" "}
                (its CPU architecture must be supported by the published image).
              </li>
              {database === "postgres" ? (
                <li>
                  Pull the pinned image and create a private network, a volume for uploads, and a Postgres 16 container for the database with its own
                  volume, following Instatic's Compose setup. Only the site can reach the database; its password is generated and stored encrypted.
                </li>
              ) : (
                <li>Pull the pinned image and create a private network and two volumes: one for the SQLite database, one for uploads.</li>
              )}
              <li>Generate the site's encryption key. InstaticKit stores it encrypted and keeps it across every update.</li>
              <li>
                Route <span className="mono">{effectiveSlug || "slug"}.{baseDomain}</span> through the host's edge proxy, with HTTPS.
              </li>
              <li>Keep the site private until you complete Instatic's own setup: until then, only you can open it, from InstaticKit.</li>
            </ul>
          )}
        </section>

        <FormError message={error} />
        <div className="form-actions">
          <button type="submit" className="button-primary" disabled={pending || !name || !effectiveVersion || !target}>
            {pending ? "Creating…" : "Create project"}
          </button>
          <Link to="/projects" className="button button-quiet">
            Cancel
          </Link>
        </div>
      </form>
    </>
  );
}
