// Only these public errors (and HTTP errors) cross the desktop pipe.
export class McpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
