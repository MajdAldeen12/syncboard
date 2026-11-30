import {
  exportJWK,
  exportPKCS8,
  exportSPKI,
  generateKeyPair,
  importJWK,
  importPKCS8,
  importSPKI,
  type CryptoKey,
} from "jose";

/**
 * The key pair that signs sync tickets (Ed25519, "EdDSA" in JOSE terms).
 *
 * The web app holds the private key and signs; the sync server holds only
 * the public key and verifies, so a compromised sync server cannot make
 * tickets. Both keys travel as settings: base64 of the standard binary
 * forms (PKCS #8 for the private key, SPKI for the public one), one line
 * each, so that they fit in an `.env` file without quoting.
 */

export const TICKET_ALGORITHM = "EdDSA";

export const PRIVATE_KEY_SETTING = "SYNC_TICKET_PRIVATE_KEY";
export const PUBLIC_KEY_SETTING = "SYNC_TICKET_PUBLIC_KEY";

/** Checks signatures. All the sync server has. */
export interface VerifyingKey {
  readonly key: CryptoKey;
}

/** Makes signatures, and carries its public half for checking them. */
export interface SigningKey {
  readonly key: CryptoKey;
  readonly verifying: VerifyingKey;
}

export interface TicketKeyPair {
  /** Base64 PKCS #8. Goes in the web app's settings only. */
  readonly privateKey: string;
  /** Base64 SPKI. Goes in the sync server's settings. */
  readonly publicKey: string;
}

function armor(base64: string, label: string): string {
  return `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----`;
}

function unarmor(pem: string): string {
  return pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
}

function requireSetting(value: string | undefined, setting: string): string {
  const text = value?.trim() ?? "";
  if (text === "") throw new Error(`${setting} is not set.`);
  return text;
}

/** A fresh key pair, as the settings hold it. */
export async function generateTicketKeys(): Promise<TicketKeyPair> {
  const pair = await generateKeyPair(TICKET_ALGORITHM, {
    crv: "Ed25519",
    extractable: true,
  });
  return {
    privateKey: unarmor(await exportPKCS8(pair.privateKey)),
    publicKey: unarmor(await exportSPKI(pair.publicKey)),
  };
}

/**
 * The private key from its setting, with the public key worked out from it.
 * The error names the setting and never repeats its value.
 */
export async function importSigningKey(
  base64: string | undefined,
): Promise<SigningKey> {
  const text = requireSetting(base64, PRIVATE_KEY_SETTING);
  try {
    const pem = armor(text, "PRIVATE KEY");
    // Extractable only long enough to read the public half out of it.
    const { crv, x } = await exportJWK(
      await importPKCS8(pem, TICKET_ALGORITHM, { extractable: true }),
    );
    if (crv !== "Ed25519" || typeof x !== "string") throw new Error();

    const key = await importPKCS8(pem, TICKET_ALGORITHM);
    const verifying = await importJWK(
      { kty: "OKP", crv: "Ed25519", x },
      TICKET_ALGORITHM,
    );
    return { key, verifying: { key: verifying as CryptoKey } };
  } catch {
    throw new Error(
      `${PRIVATE_KEY_SETTING} is not a base64 PKCS #8 Ed25519 private key.`,
    );
  }
}

/** The public key from its setting. The error never repeats its value. */
export async function importVerifyingKey(
  base64: string | undefined,
): Promise<VerifyingKey> {
  const text = requireSetting(base64, PUBLIC_KEY_SETTING);
  try {
    const key = await importSPKI(armor(text, "PUBLIC KEY"), TICKET_ALGORITHM);
    const { crv } = await exportJWK(key);
    if (crv !== "Ed25519") throw new Error();
    return { key };
  } catch {
    throw new Error(
      `${PUBLIC_KEY_SETTING} is not a base64 SPKI Ed25519 public key.`,
    );
  }
}
