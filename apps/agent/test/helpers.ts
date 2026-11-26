import { EdgeController, EdgeStateStore } from "../src/edge";
import type { ExecutorDeps } from "../src/executor";
import { CommandJournal } from "../src/journal";
import type { FakeDocker } from "./fake-docker";

/** Executor dependencies around a fake Docker, with the fake's simulated probe. */
export function deps(docker: FakeDocker, overrides: Partial<ExecutorDeps> = {}): ExecutorDeps {
  return {
    docker,
    journal: CommandJournal.inMemory(),
    edge: new EdgeController(docker, EdgeStateStore.inMemory(), undefined, { attempts: 3, delayMs: 10 }),
    probeFetch: docker.probeFetch,
    certificateCheck: docker.certificateCheck,
    probeIntervalMs: 10,
    ...overrides,
  };
}
