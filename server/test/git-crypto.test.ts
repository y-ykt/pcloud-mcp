// © 2026 Yasuhiko Yokote

/**
 * Tests of git decryption (`src/git/crypto.ts`).
 *
 * The ciphertext is built inside the tests, in both storage formats:
 *   - the whole-file format: nonce(12) + ciphertext + authentication tag(16)
 *   - the chunked format ("GPCS" v1): a 16-byte header, then the plaintext sealed in 64 KiB chunks
 * **No real key and no real data is used.**
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  ENCRYPT_OVERHEAD,
  GitDecryptError,
  decrypt,
  decryptAny,
  parseKeyHex,
} from "../src/git/crypto.ts";

const KEY = Buffer.alloc(32, 7);

/** Encrypts in the storage format (test only). */
function encrypt(key: Buffer, plaintext: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

describe("decrypt - round trip", () => {
  it("restores what was encrypted", () => {
    const plain = Buffer.from("ref: refs/heads/main\n");
    assert.deepEqual(decrypt(KEY, encrypt(KEY, plain)), plain);
  });

  it("encryption adds exactly 28 bytes", () => {
    const plain = Buffer.from("x");
    assert.equal(encrypt(KEY, plain).length, plain.length + ENCRYPT_OVERHEAD);
  });

  it("restores an empty plaintext (28 bytes)", () => {
    assert.deepEqual(decrypt(KEY, encrypt(KEY, Buffer.alloc(0))), Buffer.alloc(0));
  });

  it("restores binary data too (including NUL)", () => {
    const plain = Buffer.from([0x74, 0x72, 0x65, 0x65, 0x00, 0xff, 0x00, 0x01]);
    assert.deepEqual(decrypt(KEY, encrypt(KEY, plain)), plain);
  });
});

describe("decrypt - reporting failures", () => {
  it("throws GitDecryptError for a wrong key", () => {
    const other = Buffer.alloc(32, 8);
    assert.throws(() => decrypt(other, encrypt(KEY, Buffer.from("a"))), GitDecryptError);
  });

  it("throws GitDecryptError when a single byte of the body changes (authentication tag)", () => {
    const data = encrypt(KEY, Buffer.from("hello"));
    data.writeUInt8(data.readUInt8(14) ^ 0x01, 14);
    assert.throws(() => decrypt(KEY, data), GitDecryptError);
  });

  it("throws GitDecryptError for input that is too short", () => {
    assert.throws(() => decrypt(KEY, Buffer.alloc(ENCRYPT_OVERHEAD - 1)), GitDecryptError);
  });

  it("throws GitDecryptError when the key is not 32 bytes long", () => {
    assert.throws(() => decrypt(Buffer.alloc(16), Buffer.alloc(64)), GitDecryptError);
  });
});

describe("parseKeyHex - key format", () => {
  it("turns 64 hexadecimal characters (surrounding whitespace allowed) into 32 bytes", () => {
    const hex = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    assert.deepEqual(parseKeyHex(` ${hex}\n`), Buffer.from(hex, "hex"));
  });

  it("throws GitDecryptError for a wrong length or non-hexadecimal input", () => {
    assert.throws(() => parseKeyHex("abcd"), GitDecryptError);
    assert.throws(() => parseKeyHex("g".repeat(64)), GitDecryptError);
  });
});

// ---------------------------------------------------------------- the chunked format (GPCS v1)

const CHUNK = 64 * 1024;

/** The 16-byte header: "GPCS", version 1, log2 of the chunk size (16), two reserved bytes, an 8-byte prefix. */
function gpcsHeader(prefix: Buffer = randomBytes(8)): Buffer {
  return Buffer.concat([Buffer.from("GPCS"), Buffer.from([0x01, 16, 0x00, 0x00]), prefix]);
}

/** Seals one chunk: nonce = prefix || uint32_be(index), AAD = header || (0x01 if last, else 0x00). */
function sealChunk(key: Buffer, header: Buffer, index: number, last: boolean, plain: Buffer): Buffer {
  const nonce = Buffer.alloc(12);
  header.copy(nonce, 0, 8, 16);
  nonce.writeUInt32BE(index, 8);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.concat([header, Buffer.from([last ? 1 : 0])]));
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/**
 * Encrypts in the chunked format (test only).
 * Every chunk but the last holds exactly 64 KiB of plaintext; the last holds 0 to 64 KiB.
 */
function encryptStream(key: Buffer, plaintext: Buffer, header: Buffer = gpcsHeader()): Buffer {
  const parts: Buffer[] = [header];
  let index = 0;
  let offset = 0;
  for (;;) {
    const rest = plaintext.length - offset;
    const last = rest <= CHUNK;
    const size = last ? rest : CHUNK;
    parts.push(sealChunk(key, header, index, last, plaintext.subarray(offset, offset + size)));
    if (last) return Buffer.concat(parts);
    offset += size;
    index++;
  }
}

/** The sealed chunks of a file in the chunked format, without the header. */
function chunksOf(data: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let o = 16; o < data.length; o += CHUNK + 16) out.push(data.subarray(o, Math.min(o + CHUNK + 16, data.length)));
  return out;
}

const filled = (n: number): Buffer => {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
};

describe("decryptAny - the chunked format", () => {
  for (const n of [0, 1, 100, CHUNK - 1, CHUNK, CHUNK + 1, 140_000]) {
    it(`restores ${n} bytes and reports the format`, () => {
      const plain = filled(n);
      const r = decryptAny(KEY, encryptStream(KEY, plain));
      assert.equal(r.format, "stream");
      assert.deepEqual(r.plain, plain);
    });
  }

  it("the encrypted length is 16 + plaintext + 16 per chunk (an empty plaintext is one chunk)", () => {
    assert.equal(encryptStream(KEY, filled(0)).length, 16 + 0 + 16);
    assert.equal(encryptStream(KEY, filled(CHUNK)).length, 16 + CHUNK + 16);
    assert.equal(encryptStream(KEY, filled(CHUNK + 1)).length, 16 + CHUNK + 1 + 2 * 16);
  });

  it("throws GitDecryptError for a wrong key", () => {
    assert.throws(() => decryptAny(Buffer.alloc(32, 8), encryptStream(KEY, filled(10))), GitDecryptError);
  });

  it("throws GitDecryptError when the random prefix in the header is changed (the header is in every chunk's AAD)", () => {
    const data = encryptStream(KEY, filled(10));
    data[15] = (data[15] ?? 0) ^ 0x01;
    assert.throws(() => decryptAny(KEY, data), GitDecryptError);
  });

  it("throws GitDecryptError when a byte of a later chunk is changed", () => {
    const data = encryptStream(KEY, filled(CHUNK + 10));
    const at = 16 + CHUNK + 16 + 3;
    data[at] = (data[at] ?? 0) ^ 0x01;
    assert.throws(() => decryptAny(KEY, data), GitDecryptError);
  });

  it("throws GitDecryptError when two chunks are swapped (the counter is in the nonce)", () => {
    const header = gpcsHeader();
    const data = encryptStream(KEY, filled(3 * CHUNK + 5), header);
    const [c0, c1, c2, c3] = chunksOf(data);
    assert.throws(() => decryptAny(KEY, Buffer.concat([header, c1!, c0!, c2!, c3!])), GitDecryptError);
  });

  it("throws GitDecryptError when the final chunk is cut off (the last flag is in the AAD)", () => {
    const data = encryptStream(KEY, filled(2 * CHUNK + 5));
    assert.throws(() => decryptAny(KEY, data.subarray(0, 16 + 2 * (CHUNK + 16))), GitDecryptError);
  });

  it("throws GitDecryptError when bytes are appended after the final chunk", () => {
    const data = encryptStream(KEY, filled(10));
    assert.throws(() => decryptAny(KEY, Buffer.concat([data, Buffer.from([0])])), GitDecryptError);
  });

  it("throws GitDecryptError for a header alone, with no chunk", () => {
    assert.throws(() => decryptAny(KEY, gpcsHeader()), GitDecryptError);
  });

  it("does not take a file with another version number for the chunked format", () => {
    const header = gpcsHeader();
    const data = encryptStream(KEY, filled(10), header);
    data[4] = 0x02;
    assert.throws(() => decryptAny(KEY, data), GitDecryptError);
  });
});

describe("decryptAny - the whole-file format and telling the two apart", () => {
  it("restores the whole-file format and reports it", () => {
    const plain = Buffer.from("ref: refs/heads/main\n");
    const r = decryptAny(KEY, encrypt(KEY, plain));
    assert.equal(r.format, "legacy");
    assert.deepEqual(r.plain, plain);
  });

  it("reads a whole-file object whose random nonce happens to begin like a chunked header", () => {
    // The nonce is random, so it can begin with "GPCS", version 1 and chunk size 16.
    // The first chunk then does not authenticate, and the file is read in the whole-file format
    const nonce = Buffer.concat([Buffer.from("GPCS"), Buffer.from([0x01, 16, 0x00, 0x00]), randomBytes(4)]);
    const plain = filled(200);
    const cipher = createCipheriv("aes-256-gcm", KEY, nonce);
    const data = Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    const r = decryptAny(KEY, data);
    assert.equal(r.format, "legacy");
    assert.deepEqual(r.plain, plain);
  });

  it("throws GitDecryptError when neither format opens the data", () => {
    assert.throws(() => decryptAny(KEY, randomBytes(100)), GitDecryptError);
  });

  it("throws GitDecryptError when the key is not 32 bytes long", () => {
    assert.throws(() => decryptAny(Buffer.alloc(16), encryptStream(KEY, filled(10))), GitDecryptError);
  });
});
