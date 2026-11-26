import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/** Everything the agent needs to reconnect after a restart. The private key never leaves this file. */
const stateSchema = z
  .object({
    version: z.literal(1),
    hostId: z.uuid(),
    instaticKitUrl: z.string(),
    publicKey: z.string(),
    privateKeyPem: z.string(),
  })
  .strict();
export type AgentState = z.infer<typeof stateSchema>;

const STATE_FILE = "agent.json";

export async function loadState(dir: string): Promise<AgentState | null> {
  let text: string;
  try {
    text = await readFile(join(dir, STATE_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return stateSchema.parse(JSON.parse(text));
}

/** Written atomically and readable by the agent's user only. */
export async function saveState(dir: string, state: AgentState): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const target = join(dir, STATE_FILE);
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(stateSchema.parse(state), null, 2), { mode: 0o600 });
  await rename(temp, target);
}
