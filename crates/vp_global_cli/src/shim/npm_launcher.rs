//! Launchers that run the npm of the system on the `node` of PATH.
//!
//! npm usually starts through `#!/usr/bin/env node`, so the first `node` on PATH
//! runs it. Some npm installs start a fixed Node.js instead:
//!
//! - The launchers that npm ships for Windows (`npm.cmd`, and `npm` for Bash)
//!   prefer the `node` in their own directory.
//! - Fedora writes the path of one Node.js into the first line of `npm-cli.js`.
//!
//! That npm checks `devEngines.runtime` against the wrong Node.js, and
//! `npm_node_execpath` names it. A launcher from this module starts the same npm
//! on the `node` of PATH. It contains no Node.js version, so a nested command
//! that selects another Node.js can use it too.

use std::{
    hash::{Hash, Hasher},
    io::{self, Write},
};

use vp_pm_cli::PackageManagerType;
use vp_shared::EnvConfig;
use vt_path::{AbsolutePath, AbsolutePathBuf};

/// Create the launchers for the system `npm`, and return their directory.
///
/// Returns `None` when `npm` already runs on the `node` of PATH, or when it is
/// not a known npm launcher, such as the shim of another version manager.
pub(super) fn create(npm: &AbsolutePath) -> io::Result<Option<AbsolutePathBuf>> {
    let Some(source) = platform::find_source(npm) else {
        return Ok(None);
    };
    // The launchers depend only on `source`, so concurrent commands can share them.
    let mut hash = rustc_hash::FxHasher::default();
    source.as_path().hash(&mut hash);
    let dir =
        EnvConfig::get().dirs.cache.join("npm-launcher").join(format!("{:016x}", hash.finish()));
    std::fs::create_dir_all(&dir)?;
    for tool in PackageManagerType::Npm.bin_names() {
        platform::write_launchers(&source, &dir, tool)?;
    }
    Ok(Some(dir))
}

/// Whether `path` is a launcher script that npm ships.
///
/// Another script can wrap npm on purpose, so do not replace it.
fn is_npm_script(path: &AbsolutePath) -> bool {
    std::fs::read_to_string(path).is_ok_and(|content| content.contains("NPM_CLI_JS"))
}

/// Write an executable file, unless it has this content already.
fn write_script(path: &AbsolutePath, content: &str) -> io::Result<()> {
    if std::fs::read(path).is_ok_and(|current| current == content.as_bytes()) {
        return Ok(());
    }
    let dir = path.parent().expect("a launcher has a parent");
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::PermissionsExt;
        tempfile::Builder::new()
            .permissions(std::fs::Permissions::from_mode(0o755))
            .tempfile_in(dir)?
    };
    #[cfg(windows)]
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(content.as_bytes())?;
    // Close the file first: Linux does not run a file that is open for writes.
    file.into_temp_path().persist(path)?;
    Ok(())
}

#[cfg(unix)]
mod platform {
    use std::io::{self, BufRead, BufReader, Read};

    use vt_path::{AbsolutePath, AbsolutePathBuf};

    use super::{is_npm_script, write_script};

    /// The directory of `npm-cli.js`, when `npm` starts a fixed Node.js.
    pub(super) fn find_source(npm: &AbsolutePath) -> Option<AbsolutePathBuf> {
        let target = AbsolutePathBuf::new(npm.as_path().canonicalize().ok()?)?;
        if target.as_path().file_name()? == "npm-cli.js" {
            let cli_dir = target.parent()?.to_absolute_path_buf();
            return has_fixed_interpreter(&target).then_some(cli_dir);
        }
        let dir = npm.parent()?;
        let cli_dir = dir.join("node_modules/npm/bin");
        // In WSL, `node.exe` beside the launcher means an npm of Windows.
        (dir.join("node").as_path().is_file()
            && !dir.join("node.exe").as_path().exists()
            && cli_dir.join("npm-cli.js").as_path().is_file()
            && is_npm_script(&target))
        .then_some(cli_dir)
    }

    fn has_fixed_interpreter(script: &AbsolutePath) -> bool {
        let Ok(file) = std::fs::File::open(script) else { return false };
        let mut line = Vec::new();
        BufReader::new(file.take(512)).read_until(b'\n', &mut line).is_ok()
            && line.starts_with(b"#!")
            && !String::from_utf8_lossy(&line).contains("/env ")
    }

    pub(super) fn write_launchers(
        cli_dir: &AbsolutePath,
        dir: &AbsolutePath,
        tool: &str,
    ) -> io::Result<()> {
        let cli = cli_dir.join(format!("{tool}-cli.js"));
        if !cli.as_path().is_file() {
            return Ok(());
        }
        let cli = cli.as_path().to_str().ok_or(io::ErrorKind::InvalidData)?;
        let quoted = cli.replace('\'', r"'\''");
        write_script(&dir.join(tool), &format!("#!/bin/sh\nexec node '{quoted}' \"$@\"\n"))
    }
}

#[cfg(windows)]
mod platform {
    use std::io;

    use vt_path::{AbsolutePath, AbsolutePathBuf};

    use super::{is_npm_script, write_script};

    /// Link to the directory of the system npm. The scripts use it instead of a
    /// path, because cmd.exe does not read a batch file as UTF-8.
    const SYSTEM_DIR: &str = "system";

    /// As the launcher of npm does, prefer an npm in the global prefix: that is
    /// where `npm install -g npm` puts an update. The `node` beside the launcher
    /// reads the prefix, because its default depends on the Node.js that runs.
    /// Older versions of npm have no `npm-prefix.js`. The last line names `node.exe`,
    /// because `node` can also match a `node.js` file in the project.
    const CMD: &str = r#"@ECHO OFF
SETLOCAL
SET "NODE_EXE=%~dp0system\node.exe"
SET "NPM_BIN=%~dp0system\node_modules\npm\bin"
SET "NPM_CLI_JS=%NPM_BIN%\{tool}-cli.js"
SET "NPM_PREFIX_CLI_JS="
IF EXIST "%NPM_BIN%\npm-prefix.js" (
  FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_BIN%\npm-prefix.js"') DO (
    SET "NPM_PREFIX_CLI_JS=%%F\node_modules\npm\bin\{tool}-cli.js"
  )
) ELSE (
  FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_BIN%\npm-cli.js" prefix -g') DO (
    SET "NPM_PREFIX_CLI_JS=%%F\node_modules\npm\bin\{tool}-cli.js"
  )
)
IF EXIST "%NPM_PREFIX_CLI_JS%" (
  SET "NPM_CLI_JS=%NPM_PREFIX_CLI_JS%"
)
node.exe "%NPM_CLI_JS%" %*
"#;

    /// The same steps for Git Bash.
    const SH: &str = r#"#!/bin/sh
dir=$(dirname "$0")
case $(uname) in
  *CYGWIN*) dir=$(cygpath -w "$dir") ;;
esac
npm_bin="$dir/system/node_modules/npm/bin"
if [ -f "$npm_bin/npm-prefix.js" ]; then
  prefix=$("$dir/system/node.exe" "$npm_bin/npm-prefix.js")
else
  prefix=$("$dir/system/node.exe" "$npm_bin/npm-cli.js" prefix -g)
fi
cli="$prefix/node_modules/npm/bin/{tool}-cli.js"
if ! [ -f "$cli" ]; then
  cli="$npm_bin/{tool}-cli.js"
fi
exec node "$cli" "$@"
"#;

    /// The directory of the launcher, when `npm` starts the Node.js beside it.
    pub(super) fn find_source(npm: &AbsolutePath) -> Option<AbsolutePathBuf> {
        let dir = npm.parent()?;
        if !dir.join("node.exe").as_path().is_file()
            || !dir.join(r"node_modules\npm\bin\npm-cli.js").as_path().is_file()
            || !is_npm_script(npm)
        {
            return None;
        }
        // Version managers link to the active Node.js, some once per terminal.
        AbsolutePathBuf::new(dunce::canonicalize(dir).ok()?)
    }

    pub(super) fn write_launchers(
        system_dir: &AbsolutePath,
        dir: &AbsolutePath,
        tool: &str,
    ) -> io::Result<()> {
        if !system_dir.join(format!(r"node_modules\npm\bin\{tool}-cli.js")).as_path().is_file() {
            return Ok(());
        }
        let link = dir.join(SYSTEM_DIR);
        let is_linked = || link.join("node.exe").as_path().is_file();
        if !is_linked()
            && let Err(error) = junction::create(system_dir, &link)
            // Another command can create the same link at the same time.
            && !is_linked()
        {
            return Err(error);
        }
        let cmd = CMD.replace("{tool}", tool).replace('\n', "\r\n");
        write_script(&dir.join(format!("{tool}.cmd")), &cmd)?;
        write_script(&dir.join(tool), &SH.replace("{tool}", tool))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::{os::unix::fs::symlink, path::Path};

    use vp_shared::env_vars;

    use super::*;

    const NPM_SCRIPT: &str = "#!/usr/bin/env bash\nNPM_CLI_JS=\"$CLI_BASEDIR/npm-cli.js\"\n";

    fn write(path: &Path, content: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        write_script(&AbsolutePathBuf::new(path.to_path_buf()).unwrap(), content).unwrap();
    }

    /// Create the launchers for `<root>/bin/npm`. Return what each one starts
    /// with a `node` on PATH that prints its arguments, or `None` without launchers.
    fn run_launchers(root: &Path) -> Option<Vec<String>> {
        let npm = AbsolutePathBuf::new(root.join("bin/npm")).unwrap();
        let home = tempfile::tempdir().unwrap();
        let path_node = tempfile::tempdir().unwrap();
        write(&path_node.path().join("node"), "#!/bin/sh\necho \"$@\"\n");
        let dir = EnvConfig::with_vars([(env_vars::VP_HOME, home.path().as_os_str())], |_| {
            let dir = create(&npm).unwrap();
            assert_eq!(create(&npm).unwrap(), dir, "a second call keeps the launchers");
            dir
        })?;
        let run = |tool: &str| {
            let output = std::process::Command::new(dir.join(tool).as_path())
                .args(["run", "a b"])
                .env("PATH", path_node.path())
                .output()
                .unwrap();
            String::from_utf8(output.stdout).unwrap().trim_end().to_owned()
        };
        Some(vec![run("npm"), run("npx")])
    }

    #[test]
    fn npm_that_uses_node_from_path_needs_no_launcher() {
        let root = tempfile::tempdir().unwrap();
        write(&root.path().join("bin/node"), "");
        write(&root.path().join("lib/node_modules/npm/bin/npm-cli.js"), "#!/usr/bin/env node\n");
        symlink("../lib/node_modules/npm/bin/npm-cli.js", root.path().join("bin/npm")).unwrap();
        assert_eq!(run_launchers(root.path()), None);
    }

    #[test]
    fn npm_with_a_fixed_interpreter_gets_a_launcher() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("it's node");
        let cli_dir = root.join("lib/node_modules_24/npm/bin");
        write(&cli_dir.join("npm-cli.js"), "#!/usr/bin/node-24\n");
        write(&cli_dir.join("npx-cli.js"), "#!/usr/bin/node-24\n");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        symlink("../lib/node_modules_24/npm/bin/npm-cli.js", root.join("bin/npm")).unwrap();
        let cli_dir = cli_dir.display();
        assert_eq!(
            run_launchers(&root),
            Some(vec![
                format!("{cli_dir}/npm-cli.js run a b"),
                format!("{cli_dir}/npx-cli.js run a b"),
            ])
        );
    }

    #[test]
    fn npm_script_beside_node_gets_a_launcher() {
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join("bin");
        write(&bin.join("npm"), NPM_SCRIPT);
        write(&bin.join("node_modules/npm/bin/npm-cli.js"), "#!/usr/bin/env node\n");
        write(&bin.join("node_modules/npm/bin/npx-cli.js"), "#!/usr/bin/env node\n");
        // Without a `node` beside it, the script uses PATH.
        assert_eq!(run_launchers(temp.path()), None);

        write(&bin.join("node"), "");
        let cli_dir = bin.join("node_modules/npm/bin");
        let cli_dir = cli_dir.display();
        assert_eq!(
            run_launchers(temp.path()),
            Some(vec![
                format!("{cli_dir}/npm-cli.js run a b"),
                format!("{cli_dir}/npx-cli.js run a b"),
            ])
        );

        // A script of the user can do more than start npm.
        std::fs::write(bin.join("npm"), "#!/bin/sh\nexec real-npm \"$@\"\n").unwrap();
        assert_eq!(run_launchers(temp.path()), None);

        // In WSL, this is an npm of Windows.
        std::fs::write(bin.join("npm"), NPM_SCRIPT).unwrap();
        write(&bin.join("node.exe"), "");
        assert_eq!(run_launchers(temp.path()), None);
    }
}
