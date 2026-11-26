import { REDACTED } from "./redact";

const inspect = Symbol.for("nodejs.util.inspect.custom");

/**
 * Holds a plaintext secret so that logging or serializing it by accident
 * prints a placeholder. The only way to the value is an explicit `reveal()`.
 */
export class SecretValue {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [inspect](): string {
    return REDACTED;
  }
}
