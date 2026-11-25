import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../../generated/prisma/client.js";
import { config } from "../config/index.js";

/**
 * 앱 전체에서 공유하는 PrismaClient (하나만 만든다).
 * 다른 곳에서 new PrismaClient()를 하지 말고 이걸 import 해서 쓸 것.
 */
const adapter = new PrismaBetterSqlite3({ url: config.DATABASE_URL });

export const prisma = new PrismaClient({ adapter });

export type { Prisma } from "../../generated/prisma/client.js";
