// © 2026 Yasuhiko Yokote

/**
 * Decryption (AES-256-GCM) of the files under the folder named by `gitRoot`.
 *
 * Encryption is done by the tool that writes the repositories (written in Go). **A file is stored in
 * one of two formats**, and both use the same key:
 *
 * The whole-file format (files written first):
 *
 *   nonce (12 bytes) + ciphertext + authentication tag (16 bytes)
 *
 * which is exactly 28 bytes longer than the plaintext.
 *
 * The chunked format, "GPCS" version 1 (files written later):
 *
 *   header (16 bytes): "GPCS" | version 0x01 | log2 of the chunk size = 16 | reserved 0x0000 | random prefix (8)
 *   body:              chunk 0 || chunk 1 || ... || last chunk
 *                      each chunk = AES-256-GCM of up to 64 KiB of plaintext || authentication tag (16)
 *
 * Chunk i is sealed with nonce = prefix || uint32_be(i) and additional data = header || 0x01 for the
 * last chunk, 0x00 otherwise. That catches a changed header, reordered chunks, a cut-off end and
 * appended data. Every chunk but the last holds exactly 64 KiB of plaintext.
 *
 * Files of the whole-file format are not rewritten, so **a repository can hold files of both formats.**
 * {@link decryptAny} tells them apart. Either way the whole file is fetched and decrypted at once.
 *
 * This module provides decryption only. Encryption is not implemented
 * (this server is read-only and has no means of writing).
 */
import { createDecipheriv } from "node:crypto";

export const NONCE_SIZE = 12;
export const TAG_SIZE = 16;
export const KEY_SIZE = 32;
/** Length added by encryption. Used to estimate the plaintext size from the encrypted size. */
export const ENCRYPT_OVERHEAD = NONCE_SIZE + TAG_SIZE;

export class GitDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitDecryptError";
  }
}

function checkKey(key: Buffer): void {
  if (key.length !== KEY_SIZE) {
    throw new GitDecryptError(`Unexpected key length (${key.length} bytes; it must be 32 bytes)`);
  }
}

/** Decrypts the whole-file format. Throws `GitDecryptError` if the authentication tag does not verify. */
export function decrypt(key: Buffer, data: Buffer): Buffer {
  checkKey(key);
  // An empty plaintext is 28 bytes, and the tool that writes the files accepts it
  if (data.length < ENCRYPT_OVERHEAD) {
    throw new GitDecryptError(`The encrypted file is too short (${data.length} bytes)`);
  }
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, NONCE_SIZE));
  decipher.setAuthTag(data.subarray(data.length - TAG_SIZE));
  try {
    return Buffer.concat([
      decipher.update(data.subarray(NONCE_SIZE, data.length - TAG_SIZE)),
      decipher.final(),
    ]);
  } catch {
    throw new GitDecryptError("Decryption failed. The key is wrong or the file is corrupted");
  }
}

// ---------------------------------------------------------------- the chunked format

const STREAM_MAGIC = Buffer.from("GPCS", "latin1");
const STREAM_VERSION = 0x01;
const STREAM_CHUNK_LOG2 = 16;
const STREAM_HEADER_SIZE = 16;
const STREAM_PREFIX_SIZE = 8;
/** Plaintext per chunk, except the last chunk. */
const STREAM_CHUNK_SIZE = 1 << STREAM_CHUNK_LOG2;
const STREAM_SEALED_CHUNK_SIZE = STREAM_CHUNK_SIZE + TAG_SIZE;

/** Which format a file was stored in. */
export type EncryptionFormat = "legacy" | "stream";

/** Whether the first 16 bytes are a header of the chunked format, version 1. */
function hasStreamHeader(data: Buffer): boolean {
  return (
    data.length >= STREAM_HEADER_SIZE &&
    data.subarray(0, 4).equals(STREAM_MAGIC) &&
    data[4] === STREAM_VERSION &&
    data[5] === STREAM_CHUNK_LOG2 &&
    data[6] === 0 &&
    data[7] === 0
  );
}

/** Opens one sealed chunk. Undefined when it does not authenticate. */
function openChunk(key: Buffer, header: Buffer, index: number, last: boolean, sealed: Buffer): Buffer | undefined {
  if (sealed.length < TAG_SIZE) return undefined;
  const nonce = Buffer.alloc(NONCE_SIZE);
  header.copy(nonce, 0, STREAM_HEADER_SIZE - STREAM_PREFIX_SIZE, STREAM_HEADER_SIZE);
  nonce.writeUInt32BE(index, STREAM_PREFIX_SIZE);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.concat([header, Buffer.from([last ? 1 : 0])]));
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG_SIZE));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_SIZE)), decipher.final()]);
  } catch {
    return undefined;
  }
}

/**
 * Decrypts a file stored in either format, and says which one it was.
 * Throws `GitDecryptError` when it cannot be decrypted.
 *
 * The whole-file format has no byte that marks it: it begins with a random nonce. So the format is
 * decided in the same order as the tool that writes the files:
 *
 * 1. If the first 16 bytes are not a chunked header, the file is in the whole-file format
 * 2. If they are, the first chunk is opened. **If it opens, the file is in the chunked format**, and
 *    a failure further on means the file is damaged; the whole-file format is not tried then
 * 3. If the first chunk does not open, the file is read in the whole-file format. This covers a
 *    whole-file object whose random nonce happens to begin like a chunked header
 */
export function decryptAny(key: Buffer, data: Buffer): { plain: Buffer; format: EncryptionFormat } {
  checkKey(key);
  if (!hasStreamHeader(data)) return { plain: decrypt(key, data), format: "legacy" };

  const header = data.subarray(0, STREAM_HEADER_SIZE);
  const body = data.subarray(STREAM_HEADER_SIZE);
  // The chunk count follows from the length: every chunk but the last is full
  const count = Math.max(1, Math.ceil(body.length / STREAM_SEALED_CHUNK_SIZE));
  const chunk = (i: number) =>
    body.subarray(i * STREAM_SEALED_CHUNK_SIZE, Math.min((i + 1) * STREAM_SEALED_CHUNK_SIZE, body.length));

  const first = openChunk(key, header, 0, count === 1, chunk(0));
  if (first === undefined) {
    // Not the chunked format after all, or a wrong key. The whole-file format decides which
    try {
      return { plain: decrypt(key, data), format: "legacy" };
    } catch {
      throw new GitDecryptError(
        "Decryption failed in both storage formats. The key is wrong or the file is corrupted",
      );
    }
  }
  const parts = [first];
  for (let i = 1; i < count; i++) {
    const plain = openChunk(key, header, i, i === count - 1, chunk(i));
    if (plain === undefined) {
      throw new GitDecryptError(
        `The file is damaged: chunk ${i + 1} of ${count} did not verify (chunked storage format)`,
      );
    }
    parts.push(plain);
  }
  return { plain: Buffer.concat(parts), format: "stream" };
}

// ---------------------------------------------------------------- fetching the key

/** Describes only the part of the Secrets Manager SDK that is used (same shape as in handler.ts). */
interface SecretsManagerModule {
  SecretsManagerClient: new (config: { region: string }) => {
    send(command: unknown): Promise<{ SecretString?: string }>;
  };
  GetSecretValueCommand: new (input: { SecretId: string }) => unknown;
}

/** The means of obtaining the decryption key. Tests replace it with a fixed key. */
export interface KeyProvider {
  get(): Promise<Buffer>;
}

/** Turns 64 hexadecimal characters into a 32-byte key. Throws `GitDecryptError` if the format is wrong. */
export function parseKeyHex(hex: string): Buffer {
  const trimmed = hex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new GitDecryptError("Unexpected key format (it must be 64 hexadecimal characters)");
  }
  return Buffer.from(trimmed, "hex");
}

/**
 * Reads from Secrets Manager.
 *
 * Handled the same way as the token (`secretsManagerTokenProvider` in handler.ts):
 * **kept in memory only for the lifetime of the execution environment**, with no re-fetch on expiry.
 * When the key is replaced, `set-git-encrypt-key` recreates the execution environment as well.
 */
export function secretsManagerKeyProvider(secretArn: string, region: string): KeyProvider {
  let cached: Buffer | undefined;
  return {
    async get(): Promise<Buffer> {
      if (cached !== undefined) return cached;
      const specifier = "@aws-sdk/client-secrets-manager";
      const sdk = (await import(specifier).catch(() => {
        throw new Error(`Could not load ${specifier}`);
      })) as SecretsManagerModule;
      const client = new sdk.SecretsManagerClient({ region });
      const res = await client.send(new sdk.GetSecretValueCommand({ SecretId: secretArn }));
      const raw = res.SecretString;
      if (raw === undefined || raw === "") {
        throw new Error("The secret holds no value. Register it with set-git-encrypt-key");
      }
      // Accepts either {"encrypt_key":"..."} or the bare hexadecimal string
      let hex = raw.trim();
      if (hex.startsWith("{")) {
        const parsed = JSON.parse(hex) as Record<string, unknown>;
        const v = parsed["encrypt_key"];
        if (typeof v !== "string" || v === "") {
          throw new Error("The secret has no encrypt_key");
        }
        hex = v;
      }
      cached = parseKeyHex(hex);
      return cached;
    },
  };
}
