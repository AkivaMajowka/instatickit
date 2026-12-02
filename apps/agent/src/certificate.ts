import type { CommandResult } from "@instatickit/agent-protocol";
import { checkServerIdentity, connect, type PeerCertificate } from "node:tls";

export type CertificateCheck = (address: string, hostname: string, signal?: AbortSignal) => Promise<CommandResult<"check_certificate">>;

/**
 * Opens TLS to the edge proxy's own listener with `hostname` as SNI, and
 * reports the certificate it serves. Going to the proxy directly, not through
 * DNS, checks this server's certificate even before DNS changes are everywhere.
 *
 * `trusted` means what a browser would conclude: the chain leads to a CA in the
 * agent's trust store (so Caddy's internal CA reads as untrusted) and the
 * certificate covers `hostname` (so a fallback certificate for another name does not count).
 */
export const checkCertificate: CertificateCheck = (address, hostname, signal) =>
  new Promise((resolve) => {
    const separator = address.lastIndexOf(":");
    const result = (value: Omit<CommandResult<"check_certificate">, "served"> & { served?: boolean }) =>
      resolve({ served: value.served ?? false, ...value });
    const socket = connect({
      host: address.slice(0, separator),
      port: Number(address.slice(separator + 1)),
      servername: hostname,
      // Inspect whatever is served; `authorized` below says whether it is trusted.
      rejectUnauthorized: false,
      timeout: 10_000,
    });
    const finish = () => socket.destroy();
    signal?.addEventListener("abort", finish, { once: true });

    socket.once("secureConnect", () => {
      const certificate: PeerCertificate = socket.getPeerCertificate();
      const issuer = certificate.issuer ? (certificate.issuer.O ?? certificate.issuer.CN ?? null) : null;
      // With rejectUnauthorized off, `authorized` covers the chain only; the name is checked here.
      const nameError = certificate.subject ? checkServerIdentity(hostname, certificate) : new Error("No certificate");
      const chainError = socket.authorized ? null : String(socket.authorizationError ?? "The certificate is not trusted");
      const error = chainError ?? (nameError ? `The certificate does not cover ${hostname}: ${nameError.message}` : null);
      result({
        served: Boolean(certificate.subject),
        trusted: error === null,
        issuer: typeof issuer === "string" ? issuer.slice(0, 200) : null,
        notAfter: certificate.valid_to ? new Date(certificate.valid_to).toISOString() : null,
        error: error?.slice(0, 500) ?? null,
      });
      finish();
    });
    socket.once("timeout", () => {
      result({ trusted: false, issuer: null, notAfter: null, error: "The edge proxy did not complete a TLS handshake in time." });
      finish();
    });
    socket.once("error", (error: Error) => {
      // Caddy ends the handshake when it has no certificate for the name yet.
      result({ trusted: false, issuer: null, notAfter: null, error: `No certificate served yet: ${error.message}`.slice(0, 500) });
      finish();
    });
  });
