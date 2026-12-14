export class CliError extends Error {
  constructor(message, { code = 'CLI_ERROR', exitCode = 1, cause } = {}) {
    super(message, { cause });
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}
