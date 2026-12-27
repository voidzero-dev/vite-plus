// Importing this module consumes the global CLI's directory markers, so `bin.ts` must import
// it before it changes the directory or runs any user code.

/** Whether the global CLI already changed to the directory of `-C` or of the selected app. */
export const globalCliFixedDir = process.env.VP_EXPLICIT_CHDIR === '1';

/**
 * The directory of the user's shell, which `-C` does not change. A command to copy must be
 * relative to it. Undefined if the global CLI changed the directory without giving the original.
 */
export const invocationDir = globalCliFixedDir ? process.env.VP_DEV_INVOCATION_DIR : process.cwd();

delete process.env.VP_EXPLICIT_CHDIR;
delete process.env.VP_DEV_INVOCATION_DIR;
