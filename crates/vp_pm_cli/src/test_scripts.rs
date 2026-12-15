//! Helpers for unit tests that run shell scripts.
//!
//! On Linux, `execve` fails with `ETXTBSY` while any process has the file open
//! for writing. A child that another test spawns while a script is written can
//! inherit that write descriptor and keep it until the child's own `exec`. So tests
//! do not execute a script that they wrote.

use std::{os::unix::fs::PermissionsExt, path::Path, process::Command};

/// Link the checked-in executable `tests/fixtures/<name>` at `link`.
pub(crate) fn link_fixture(name: &str, link: impl AsRef<Path>) {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name);
    assert!(fixture.is_file(), "missing fixture {}", fixture.display());
    std::os::unix::fs::symlink(fixture, link).unwrap();
}

/// A command that runs `script` through `/bin/sh`, for a script that the code
/// under test wrote. `sh` only reads the script, so `ETXTBSY` cannot occur.
/// A direct run needs the executable bits and the `#!/bin/sh` line, so the
/// function checks both.
pub(crate) fn sh_command(script: impl AsRef<Path>) -> Command {
    let script = script.as_ref();
    let mode = std::fs::metadata(script).unwrap().permissions().mode();
    assert_eq!(mode & 0o111, 0o111, "{} is not executable", script.display());
    let content = std::fs::read(script).unwrap();
    assert!(
        content.starts_with(b"#!/bin/sh\n"),
        "{} does not start with #!/bin/sh",
        script.display()
    );
    let mut command = Command::new("/bin/sh");
    command.arg(script);
    command
}
