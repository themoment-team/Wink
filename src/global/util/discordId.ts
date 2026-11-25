/**
 * 디스코드 ID(snowflake) 변환.
 * - 코드(discord.js)에서는 string
 * - DB(Prisma)에서는 BigInt
 * number로 바꾸면 2^53을 넘어서 끝자리가 틀어지므로 절대 Number()를 쓰지 말 것.
 */
const SNOWFLAKE_PATTERN = /^\d{1,20}$/;

export function isDiscordId(value: string): boolean {
  return SNOWFLAKE_PATTERN.test(value);
}

/** "123456789012345678" → 123456789012345678n (DB에 넣을 때) */
export function toBigIntId(id: string): bigint {
  if (!isDiscordId(id)) {
    throw new Error(`올바른 디스코드 ID가 아닙니다: ${id}`);
  }
  return BigInt(id);
}

/** 123456789012345678n → "123456789012345678" (DB에서 꺼내서 discord.js에 넘길 때) */
export function toStringId(id: bigint): string {
  return id.toString();
}
