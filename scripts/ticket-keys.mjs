// Makes the Ed25519 key pair that signs sync tickets and writes it into the
// two local settings files, without ever printing a key:
//   SYNC_TICKET_PRIVATE_KEY -> apps/web/.env.local  (the web app signs)
//   SYNC_TICKET_PUBLIC_KEY  -> apps/sync/.dev.vars  (the sync server checks)
//
//   node scripts/ticket-keys.mjs            write a pair if neither file has one
//   node scripts/ticket-keys.mjs --replace  write a new pair over the old one
//   node scripts/ticket-keys.mjs --check    say what is set; change nothing
//
// Every other line of both files is left exactly as it was. Output names
// variables and files only.
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "apps", "web", ".env.local");
const SYNC = join(ROOT, "apps", "sync", ".dev.vars");
const PRIVATE = "SYNC_TICKET_PRIVATE_KEY";
const PUBLIC = "SYNC_TICKET_PUBLIC_KEY";

const mode = process.argv[2] ?? "";
if (!["", "--replace", "--check"].includes(mode)) {
  console.error("Usage: node scripts/ticket-keys.mjs [--replace | --check]");
  process.exit(2);
}

const show = (file) => relative(ROOT, file).replaceAll("\\", "/");

function readText(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function readLines(file) {
  return readText(file).split(/\r?\n/);
}

/** A file's own line endings, kept when it is written. */
const eolOf = (file) => (readText(file).includes("\r\n") ? "\r\n" : "\n");

/** The value of `name` in an env file, or null. Never printed. */
function valueOf(lines, name) {
  for (const line of lines) {
    const match = line.match(
      /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/,
    );
    if (match && match[1] === name) {
      return match[2].trim().replace(/^(['"])(.*)\1$/, "$2") || null;
    }
  }
  return null;
}

function withValue(lines, name, value) {
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  const kept = lines.filter((line) => !pattern.test(line));
  while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
  return [...kept, `${name}=${value}`, ""];
}

/** Whether a private and a public key (base64 DER) belong together. */
function pairMatches(privateBase64, publicBase64) {
  try {
    const privateKey = createPrivateKey({
      key: Buffer.from(privateBase64, "base64"),
      format: "der",
      type: "pkcs8",
    });
    if (privateKey.asymmetricKeyType !== "ed25519") return false;
    const derived = createPublicKey(privateKey)
      .export({ format: "der", type: "spki" })
      .toString("base64");
    return derived === publicBase64;
  } catch {
    return false;
  }
}

function report() {
  const privateValue = valueOf(readLines(WEB), PRIVATE);
  const publicValue = valueOf(readLines(SYNC), PUBLIC);
  console.log(
    `${PRIVATE} in ${show(WEB)}: ${privateValue ? "set" : "not set"}`,
  );
  console.log(`${PUBLIC} in ${show(SYNC)}: ${publicValue ? "set" : "not set"}`);
  if (privateValue && publicValue) {
    console.log(
      `The two keys ${pairMatches(privateValue, publicValue) ? "match" : "DO NOT match"}.`,
    );
  }
  return { privateValue, publicValue };
}

if (mode === "--check") {
  report();
  process.exit(0);
}

const webLines = readLines(WEB);
const syncLines = readLines(SYNC);
const hasPrivate = valueOf(webLines, PRIVATE) !== null;
const hasPublic = valueOf(syncLines, PUBLIC) !== null;

if (mode !== "--replace" && (hasPrivate || hasPublic)) {
  report();
  console.log(
    "Nothing written: a key is already set. Run with --replace to make a new pair for both files.",
  );
  process.exit(hasPrivate && hasPublic ? 0 : 1);
}

const pair = generateKeyPairSync("ed25519");
const privateBase64 = pair.privateKey
  .export({ format: "der", type: "pkcs8" })
  .toString("base64");
const publicBase64 = pair.publicKey
  .export({ format: "der", type: "spki" })
  .toString("base64");

const webEol = eolOf(WEB);
const syncEol = eolOf(SYNC);
writeFileSync(WEB, withValue(webLines, PRIVATE, privateBase64).join(webEol));
writeFileSync(SYNC, withValue(syncLines, PUBLIC, publicBase64).join(syncEol));
console.log("Wrote a new key pair.");
report();
