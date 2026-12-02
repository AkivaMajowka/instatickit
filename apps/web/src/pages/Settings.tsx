import {
  assignableRoles,
  can,
  canManageMember,
  type CreateInvitationResponse,
  type InvitableRole,
  type InvitationDto,
  type ListResponse,
  type MemberDto,
  type PasswordResetLinkResponse,
  type Role,
  type WorkspaceDto,
} from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { NavLink, Navigate, useParams } from "react-router";
import { ChangePasswordForm } from "../components/AccountPanel";
import { ExportForm } from "../components/ExportPanel";
import { ImportForm } from "../components/ImportPanel";
import { InstaticKitAddress } from "../components/InstaticKitAddress";
import { Updates } from "../components/Updates";
import { ConfirmDialog, CopyField, Facts, Field, FormError, Modal, PageHeader, SelectField } from "../components/ui";
import { useResource, useSubmit } from "../hooks";
import { useSession } from "../session";

function WorkspaceForm() {
  const { me, setMe } = useSession();
  const canEdit = can(me.role, "workspace:update");
  const [saved, setSaved] = useState(false);

  const { submit, pending, error, fields } = useSubmit(
    useCallback(
      async (form: FormData) => {
        setSaved(false);
        const baseDomain = String(form.get("baseDomain") ?? "").trim();
        const workspace = await api.patch<WorkspaceDto>("/workspace", {
          name: form.get("name"),
          baseDomain: baseDomain || null,
        });
        setMe({ ...me, workspace });
        setSaved(true);
      },
      [me, setMe],
    ),
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit(new FormData(event.currentTarget));
  };

  return (
    <form className="panel tint-blue" onSubmit={onSubmit} noValidate>
      <h2>Workspace</h2>
      <fieldset disabled={!canEdit}>
        <Field label="Name" name="name" defaultValue={me.workspace.name} required error={fields.name} />
        <Field
          label="Base domain for sites"
          name="baseDomain"
          defaultValue={me.workspace.baseDomain ?? ""}
          placeholder="sites.example.com"
          autoCapitalize="none"
          spellCheck={false}
          hint="Point a wildcard DNS record for this domain at your Docker host."
          error={fields.baseDomain}
        />
      </fieldset>
      <FormError message={error} />
      {canEdit ? (
        <div className="form-actions">
          <button type="submit" className="button-primary" disabled={pending}>
            {pending ? "Saving…" : "Save changes"}
          </button>
          {saved && (
            <span className="muted" role="status">
              Saved
            </span>
          )}
        </div>
      ) : (
        <p className="field-hint">Only owners and admins can change workspace settings.</p>
      )}
    </form>
  );
}

const ROLE_LABELS: Record<Role, string> = { owner: "Owner", admin: "Admin", developer: "Developer", viewer: "Viewer" };
const ROLE_HINTS: Record<InvitableRole, string> = {
  admin: "Everything except changing the owner: hosting, sites, members.",
  developer: "Creates, updates and restarts sites. Can't delete them or change hosting.",
  viewer: "Sees everything, changes nothing.",
};

/** One-time link shown once after it is made, for the inviter to send themselves. */
function LinkDialog({ link, onClose }: { link: { title: string; text: string; url: string } | null; onClose: () => void }) {
  return (
    <ConfirmDialog open={link !== null} title={link?.title ?? ""} confirmLabel="Done" onConfirm={onClose} onClose={onClose}>
      <p>{link?.text}</p>
      {link && <CopyField label="Link" value={link.url} />}
    </ConfirmDialog>
  );
}

function Members() {
  const { me } = useSession();
  const [members, reloadMembers] = useResource<ListResponse<MemberDto>>("/members");
  const roles = assignableRoles(me.role);
  const canInvite = roles.length > 0;
  const [invites, reloadInvites] = useResource<ListResponse<InvitationDto>>(canInvite ? "/invitations" : null);
  const [link, setLink] = useState<{ title: string; text: string; url: string } | null>(null);
  const [inviting, setInviting] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InvitableRole>("developer");
  const [removing, setRemoving] = useState<MemberDto | null>(null);
  const canReset = (member: MemberDto) => member.userId !== me.user.id && (me.role === "owner" || (me.role === "admin" && member.role !== "owner"));
  const manageable = (member: MemberDto) => member.userId !== me.user.id && canManageMember(me.role, member.role);

  const makeLink = useSubmit(
    useCallback(async (member: MemberDto) => {
      const made = await api.post<PasswordResetLinkResponse>(`/members/${member.userId}/reset-link`);
      setLink({
        title: `Reset link for ${member.name}`,
        text: `Send this link to ${member.name} yourself. It works once, until ${new Date(made.expiresAt).toLocaleTimeString()}, and signs them out everywhere when used.`,
        url: made.url,
      });
    }, []),
  );
  const invite = useSubmit(
    useCallback(async () => {
      const made = await api.post<CreateInvitationResponse>("/invitations", { email, role });
      setInviting(false);
      setEmail("");
      setLink({
        title: `Invitation for ${made.invitation.email}`,
        text: `Send this link to ${made.invitation.email} yourself; InstaticKit doesn't send email. It works once, until ${new Date(made.invitation.expiresAt).toLocaleDateString()}, and makes them ${ROLE_LABELS[made.invitation.role].toLowerCase()}.`,
        url: made.url,
      });
      reloadInvites();
    }, [email, role, reloadInvites]),
  );
  const revoke = useSubmit(
    useCallback(
      async (invitation: InvitationDto) => {
        await api.post(`/invitations/${invitation.id}/revoke`);
        reloadInvites();
      },
      [reloadInvites],
    ),
  );
  const changeRole = useSubmit(
    useCallback(
      async (member: MemberDto, next: InvitableRole) => {
        await api.post(`/members/${member.userId}/role`, { role: next });
        reloadMembers();
      },
      [reloadMembers],
    ),
  );
  const remove = useSubmit(
    useCallback(async () => {
      if (!removing) return;
      await api.post(`/members/${removing.userId}/remove`);
      setRemoving(null);
      reloadMembers();
    }, [removing, reloadMembers]),
  );

  const pending = invites.state === "ready" ? invites.data.items : [];

  return (
    <>
      <section className="panel tint-peach">
        <div className="connection-head">
          <h2>Members</h2>
          {canInvite && (
            <button type="button" className="button-primary" onClick={() => setInviting(true)}>
              Invite someone
            </button>
          )}
        </div>
        {members.state === "loading" && <p className="muted">Loading members…</p>}
        {members.state === "error" && <FormError message={members.error.message} />}
        {members.state === "ready" && (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Role</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {members.data.items.map((member) => (
                <tr key={member.id}>
                  <td>
                    {member.name}
                    {member.userId === me.user.id && <span className="muted"> (you)</span>}
                  </td>
                  <td className="mono">{member.email}</td>
                  <td>
                    {manageable(member) ? (
                      <select
                        className="inline-select"
                        aria-label={`Role of ${member.name}`}
                        value={member.role}
                        disabled={changeRole.pending}
                        onChange={(event) => void changeRole.submit(member, event.target.value as InvitableRole)}
                      >
                        {roles.map((option) => (
                          <option key={option} value={option}>
                            {ROLE_LABELS[option]}
                          </option>
                        ))}
                      </select>
                    ) : (
                      ROLE_LABELS[member.role]
                    )}
                  </td>
                  <td className="row-actions">
                    {canReset(member) && (
                      <button type="button" className="button-quiet button-sm" disabled={makeLink.pending} onClick={() => void makeLink.submit(member)}>
                        Reset password…
                      </button>
                    )}
                    {manageable(member) && (
                      <button type="button" className="button-ghost-danger button-sm" onClick={() => setRemoving(member)}>
                        Remove…
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <FormError message={makeLink.error ?? changeRole.error} />
      </section>

      {canInvite && pending.length > 0 && (
        <section className="panel">
          <h2>Waiting to join</h2>
          <table className="table">
            <tbody>
              {pending.map((invitation) => (
                <tr key={invitation.id}>
                  <td className="mono">{invitation.email}</td>
                  <td>{ROLE_LABELS[invitation.role]}</td>
                  <td className="muted">Link works until {new Date(invitation.expiresAt).toLocaleDateString()}</td>
                  <td className="row-actions">
                    {(roles as readonly string[]).includes(invitation.role) && (
                      <button type="button" className="button-ghost-danger button-sm" disabled={revoke.pending} onClick={() => void revoke.submit(invitation)}>
                        Cancel
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <FormError message={revoke.error} />
        </section>
      )}

      <Modal open={inviting} title="Invite someone" onClose={() => setInviting(false)}>
        <form
          className="stack-form"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void invite.submit();
          }}
          noValidate
        >
          <Field label="Their email" type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} error={invite.fields.email} autoFocus />
          <SelectField label="Role" value={role} onChange={(event) => setRole(event.target.value as InvitableRole)} hint={ROLE_HINTS[role]} error={invite.fields.role}>
            {roles.map((option) => (
              <option key={option} value={option}>
                {ROLE_LABELS[option]}
              </option>
            ))}
          </SelectField>
          <p className="field-hint">You get a link to send them yourself. It works once, for 7 days.</p>
          <FormError message={invite.error} />
          <div className="form-actions">
            <button type="submit" className="button-primary" disabled={invite.pending || !email.trim()}>
              {invite.pending ? "Making link…" : "Make invitation link"}
            </button>
            <button type="button" className="button-quiet" onClick={() => setInviting(false)}>
              Cancel
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.name ?? ""}?`}
        confirmLabel="Remove from workspace"
        danger
        pending={remove.pending}
        onConfirm={() => void remove.submit()}
        onClose={() => setRemoving(null)}
      >
        <p>They're signed out everywhere and can't sign in again. What they did stays in Activity. You can invite them back later.</p>
        <FormError message={remove.error} />
      </ConfirmDialog>

      <LinkDialog link={link} onClose={() => setLink(null)} />
    </>
  );
}

/** Who you are, and your password behind a button: changing it is rare. */
function Account() {
  const { me } = useSession();
  const [changing, setChanging] = useState(false);
  const [changed, setChanged] = useState(false);
  return (
    <section className="panel tint-violet">
      <h2>Your account</h2>
      <Facts
        items={[
          ["Name", me.user.name],
          ["Email", <span className="mono">{me.user.email}</span>],
          ["Role", <span style={{ textTransform: "capitalize" }}>{me.role}</span>],
          ["Workspace", me.workspace.name],
        ]}
      />
      <div className="setting-row">
        <div>
          <strong>Password</strong>
          <p className="small subtle">{changed ? "Changed just now. Other devices were signed out." : "Changing it signs out your other devices."}</p>
        </div>
        <button type="button" className="button-quiet" onClick={() => setChanging(true)}>
          Change password…
        </button>
      </div>
      <Modal open={changing} title="Change password" onClose={() => setChanging(false)}>
        <ChangePasswordForm
          onDone={() => {
            setChanged(true);
            setChanging(false);
          }}
        />
      </Modal>
    </section>
  );
}

/** Export and import side by side; each opens its form in a dialog, since both are rare and import is destructive. */
function BackUpAndMove() {
  const { me } = useSession();
  const [open, setOpen] = useState<"export" | "import" | null>(null);
  if (me.role !== "owner") {
    return (
      <section className="panel">
        <h2>Back up or move</h2>
        <p className="muted">Only the owner can export or import InstaticKit: the file holds the keys to every site.</p>
      </section>
    );
  }
  return (
    <>
      <div className="tiles">
        <section className="widget tint-mint span-6">
          <h2 className="widget-title">Export</h2>
          <p>Download everything in this InstaticKit (accounts, sites, hosting accounts, every site's key and the history) as one encrypted file.</p>
          <p className="small subtle">Use it as a backup, or to move to another server: restore it during the new install's setup, or import it there.</p>
          <div className="form-actions">
            <button type="button" className="button-primary" onClick={() => setOpen("export")}>
              Export…
            </button>
          </div>
        </section>
        <section className="widget tint-red span-6">
          <h2 className="widget-title">Import</h2>
          <p>Replace everything here with an export from another InstaticKit.</p>
          <p className="small subtle">What this install holds now is deleted and everyone is signed out. Export first to keep a way back.</p>
          <div className="form-actions">
            <button type="button" className="button-danger-quiet" onClick={() => setOpen("import")}>
              Import…
            </button>
          </div>
        </section>
      </div>
      <Modal open={open === "export"} title="Export InstaticKit" onClose={() => setOpen(null)}>
        <p className="small">The file is encrypted with a passphrase you choose and holds the keys to every site. Keep the file and the passphrase safe, and apart.</p>
        <ExportForm />
      </Modal>
      <Modal open={open === "import"} title="Import from another InstaticKit" onClose={() => setOpen(null)} wide>
        <ImportForm />
      </Modal>
    </>
  );
}

const SECTIONS = [
  { id: "account", label: "Your account", description: "Who you're signed in as, and your password." },
  { id: "workspace", label: "Workspace", description: "The workspace's name and the base domain for Docker sites." },
  { id: "members", label: "Members", description: "The people who can use this workspace." },
  { id: "address", label: "InstaticKit's address", description: "The domain you open InstaticKit at." },
  { id: "updates", label: "Updates", description: "InstaticKit's own version, and how to update it." },
  { id: "backup", label: "Back up & move", description: "Export InstaticKit to a file, or import another one." },
] as const;

/** Settings, one section at a time with a side menu (like Instatic's settings), each at its own address. */
export function Settings() {
  const { section = "account" } = useParams();
  const current = SECTIONS.find((item) => item.id === section);
  if (!current) return <Navigate to="/settings" replace />;
  return (
    <>
      <PageHeader title="Settings" description={current.description} />
      <div className="settings-layout">
        <nav className="settings-rail" aria-label="Settings">
          {SECTIONS.map((item) => (
            <NavLink key={item.id} to={item.id === "account" ? "/settings" : `/settings/${item.id}`} end>
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="settings-grid">
          {current.id === "account" && <Account />}
          {current.id === "workspace" && <WorkspaceForm />}
          {current.id === "members" && <Members />}
          {current.id === "address" && <InstaticKitAddress />}
          {current.id === "updates" && <Updates />}
          {current.id === "backup" && <BackUpAndMove />}
        </div>
      </div>
    </>
  );
}
