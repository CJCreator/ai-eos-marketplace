// Error types that map to aieos exit codes: UsageError -> 2, RuleError -> 1.
export class UsageError extends Error {}

export class RuleError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}
