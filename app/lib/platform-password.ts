import { promisify } from "node:util";
import { createHash, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

const scrypt = promisify(scryptCallback);

function decodedHex(value: string, expectedBytes?: number) {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized.length % 2 !== 0 || !/^[a-f0-9]+$/.test(normalized)) return null;
  const decoded = Buffer.from(normalized, "hex");
  return expectedBytes === undefined || decoded.length === expectedBytes ? decoded : null;
}

function equalBuffers(left: Buffer | null, right: Buffer | null) {
  return Boolean(left && right && left.length === right.length && timingSafeEqual(left, right));
}

export function matchesRecoveryPassword(password: string, expectedSha256: string) {
  const supplied = createHash("sha256").update(password, "utf8").digest();
  return equalBuffers(supplied, decodedHex(expectedSha256, 32));
}

export async function matchesStoredPassword(password: string, salt: string, expectedHash: string, bootstrap: boolean) {
  const expected = decodedHex(expectedHash, bootstrap ? 32 : 64);
  if (!expected) return false;
  if (bootstrap) return equalBuffers(createHash("sha256").update(password, "utf8").digest(), expected);
  if (!salt.trim()) return false;
  try {
    return equalBuffers(Buffer.from(await scrypt(password, salt, 64) as Buffer), expected);
  } catch {
    return false;
  }
}
