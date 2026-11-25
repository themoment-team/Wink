import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { config } from "../config/index.js";

/**
 * AES-256-GCM 암호화.
 * 저장 형식: "v1:<iv>:<authTag>:<ciphertext>" (각 부분은 base64)
 * → DB의 String 컬럼 하나에 그대로 저장할 수 있다.
 */
const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";
const IV_LENGTH = 12; // GCM 권장 IV 길이
const TAG_LENGTH = 16;

const key = Buffer.from(config.ENCRYPTION_KEY, "base64");

export function encrypt(plainText: string): string {
  const iv = randomBytes(IV_LENGTH); // 매번 새 IV
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), encrypted.toString("base64")].join(":");
}

export function decrypt(payload: string): string {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("암호화된 값의 형식이 올바르지 않습니다.");
  }
  const [, ivB64, tagB64, dataB64] = parts as [string, string, string, string];

  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, "base64"), {
    authTagLength: TAG_LENGTH,
  });
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  // 키가 다르거나 값이 변조되면 final()에서 에러가 난다
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}
