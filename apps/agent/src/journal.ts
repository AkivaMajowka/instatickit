import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const FILE = "journal.json";
const MAX_ENTRIES = 500;

/**
 * Results of commands that already succeeded, keyed by command ID. If InstaticKit
 * delivers a command again (for example because the answer was lost when the
 * connection dropped), the agent replays the stored result instead of acting
 * twice.
 */
export class CommandJournal {
  private constructor(
    private readonly path: string | null,
    private readonly entries: Map<string, unknown>,
  ) {}

  static inMemory(): CommandJournal {
    return new CommandJournal(null, new Map());
  }

  static async open(dir: string): Promise<CommandJournal> {
    const path = join(dir, FILE);
    let entries = new Map<string, unknown>();
    try {
      entries = new Map(Object.entries(JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return new CommandJournal(path, entries);
  }

  get(commandId: string): { found: true; result: unknown } | { found: false } {
    return this.entries.has(commandId) ? { found: true, result: this.entries.get(commandId) } : { found: false };
  }

  async record(commandId: string, result: unknown): Promise<void> {
    this.entries.set(commandId, result);
    while (this.entries.size > MAX_ENTRIES) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    if (!this.path) return;
    await mkdir(join(this.path, ".."), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(Object.fromEntries(this.entries)), { mode: 0o600 });
    await rename(temp, this.path);
  }
}
