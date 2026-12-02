import { DEFAULT_INSTALL_DIR, INSTALL_SCRIPT_URL, type InstaticKitUpdateResponse } from "@instatickit/shared";
import { useResource } from "../hooks";
import { CopyField, Facts, FormError } from "./ui";

/** Settings → Updates: whether a newer InstaticKit is out, and how to install it on the server. */
export function Updates() {
  const [update] = useResource<InstaticKitUpdateResponse>("/instatickit/update");
  if (update.state === "loading") return null;
  if (update.state === "error") return <FormError message={update.error.message} />;
  const { current, latest, available, error } = update.data;
  return (
    <section className="panel">
      <h2>{available && latest ? `InstaticKit ${latest.version} is out` : latest ? "InstaticKit is up to date" : "InstaticKit"}</h2>
      <Facts
        items={[
          ["Installed", current],
          ["Newest", latest?.version ?? "Unknown"],
        ]}
      />
      {error && <p className="field-hint">{error}</p>}
      {available && latest && (
        <>
          <p>
            Read the{" "}
            <a href={latest.url} target="_blank" rel="noreferrer">
              release notes
            </a>{" "}
            first, for anything to do before updating. Sites keep serving during the update; the dashboard is away for a moment.
          </p>
          <CopyField label="On the server InstaticKit runs on, if you used the install script" value={`curl -fsSL ${INSTALL_SCRIPT_URL} | sudo sh`} />
          <p className="field-hint">
            It keeps your settings. If InstaticKit isn't in {DEFAULT_INSTALL_DIR}, end the command with{" "}
            <span className="mono">sudo sh -s -- --dir /your/path</span>. If you installed it by hand, or have agents on other servers, follow the{" "}
            <a href={`https://github.com/AkivaMajowka/instatickit/blob/v${latest.version}/docs/self-hosting.md#upgrade`} target="_blank" rel="noreferrer">
              upgrade steps
            </a>
            .
          </p>
        </>
      )}
    </section>
  );
}
