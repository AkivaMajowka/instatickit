import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { Field, FormError } from "./ui";
import { useSubmit } from "../hooks";

const MIN_PASSPHRASE = 12;

/**
 * Downloads a passphrase-encrypted export of InstaticKit itself: to back it up,
 * or to move it to another server. Owner only; it holds every site's key.
 */
export function ExportForm() {
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [password, setPassword] = useState("");
  const [done, setDone] = useState(false);
  const mismatch = confirm.length > 0 && confirm !== passphrase;
  const exporter = useSubmit(
    useCallback(async () => {
      const { blob, filename } = await api.download("/export", { password, passphrase });
      const url = URL.createObjectURL(blob);
      const link = Object.assign(document.createElement("a"), { href: url, download: filename });
      link.click();
      URL.revokeObjectURL(url);
      setPassword("");
      setPassphrase("");
      setConfirm("");
      setDone(true);
    }, [password, passphrase]),
  );
  return (
      <form
        className="stack-form"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          setDone(false);
          void exporter.submit();
        }}
        noValidate
      >
        <Field label="Passphrase for the file" type="password" autoComplete="new-password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} hint={`At least ${MIN_PASSPHRASE} characters.`} error={exporter.fields.passphrase} />
        <Field label="Passphrase again" type="password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} error={mismatch ? "The passphrases don't match" : undefined} />
        <Field label="Your password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} hint="To confirm it's you." error={exporter.fields.password} />
        <FormError message={exporter.error} />
        {done && <p className="muted small">Downloaded. Store it somewhere other than this server.</p>}
        <div className="form-actions">
          <button type="submit" className="button-primary" disabled={exporter.pending || passphrase.length < MIN_PASSPHRASE || passphrase !== confirm || !password}>
            {exporter.pending ? "Preparing…" : "Download export"}
          </button>
        </div>
      </form>
  );
}
