/** Writes one diagnostic line to stderr; shared by the settings and profile paths. */
export const warnToStderr = (line: string) => process.stderr.write(`${line}\n`);
