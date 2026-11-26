import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { useSubmit } from "../hooks";
import { Field, FormError } from "./ui";

/**
 * Replaces everything in this InstaticKit with an export from another one
 * (feasibility doc §27). Owner only. The confirmation is typed because it
 * can't be undone here: export this install first to keep a way back.
 */
export function ImportForm() {
  const [confirm, setConfirm] = useState("");
  const importer = useSubmit(
    useCallback(async (form: FormData) => {
      await api.upload<{ users: number; sites: number }>("/import", form);
      // Every session here ended with the old data: sign in with an imported account.
      window.location.assign("/?imported=1");
    }, []),
  );
  return (
    <>
      <p>
        Replace everything here with an export: its accounts, sites, hosting accounts, keys and history. What this InstaticKit holds now is
        deleted, and everyone is signed out; afterwards you sign in with an account from the export.
      </p>
      <ul className="steps-list small muted">
        <li>Sites keep running where they are; only who manages them changes.</li>
        <li>Docker hosts enrolled only here lose their connection. Their sites keep running, unmanaged.</li>
        <li>To keep a way back, export this InstaticKit first (the Export card, next to Import).</li>
      </ul>
      <form
        className="stack-form"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          void importer.submit(new FormData(event.currentTarget));
        }}
        noValidate
      >
        <div className="field">
          <label htmlFor="import-file">Export file</label>
          <input id="import-file" name="file" type="file" accept=".instatickit,.istudio,.studiohq" required className="input" style={{ paddingTop: 6 }} />
          {importer.fields.file && <p className="field-error">{importer.fields.file}</p>}
        </div>
        <Field label="Passphrase of the file" name="passphrase" type="password" autoComplete="off" error={importer.fields.passphrase} />
        <Field label="Your password" name="password" type="password" autoComplete="current-password" hint="To confirm it's you." error={importer.fields.password} />
        <Field label="Type replace to confirm" name="confirm" autoComplete="off" autoCapitalize="none" spellCheck={false} value={confirm} onChange={(event) => setConfirm(event.target.value)} error={importer.fields.confirm} />
        <FormError message={importer.error} />
        <div className="form-actions">
          <button type="submit" className="button-danger" disabled={importer.pending || confirm.trim().toLowerCase() !== "replace"}>
            {importer.pending ? "Importing…" : "Replace with this export"}
          </button>
        </div>
      </form>
    </>
  );
}
