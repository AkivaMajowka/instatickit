import { createDb, users } from "@instatickit/db";
import { eq } from "drizzle-orm";
import { RESET_LINK_TTL_MS, createResetLink } from "./password-reset";

/**
 * Prints a one-time link to set a new password, for someone locked out
 * (feasibility doc §27). Run on the server, where reading this output already
 * requires access to the machine:
 *
 *   docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec app bun run apps/api/src/reset-password.ts you@example.com
 */
const email = process.argv[2]?.trim().toLowerCase();
const { DATABASE_URL, INSTATICKIT_PUBLIC_ORIGIN } = process.env;
if (!email || !DATABASE_URL || !INSTATICKIT_PUBLIC_ORIGIN) {
  console.error("Usage: bun run apps/api/src/reset-password.ts <email>   (needs DATABASE_URL and INSTATICKIT_PUBLIC_ORIGIN, as in the app container)");
  process.exit(2);
}
const { db, close } = createDb(DATABASE_URL);
try {
  const [user] = await db.select({ id: users.id, name: users.name, isActive: users.isActive }).from(users).where(eq(users.email, email));
  if (!user || !user.isActive) {
    console.error(`No active InstaticKit account uses ${email}.`);
    process.exitCode = 1;
  } else {
    const link = await createResetLink(db, { userId: user.id, publicOrigin: INSTATICKIT_PUBLIC_ORIGIN, createdBy: null });
    console.log(["", `  Password reset link for ${user.name} (${email}):`, `  ${link.url}`, `  It works once, for ${RESET_LINK_TTL_MS / 60_000} minutes.`, ""].join("\n"));
  }
} finally {
  await close();
}
