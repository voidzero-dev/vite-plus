//! Check for running executables before an explicit uninstall starts deleting files.

use std::{fs, io, os::windows::fs::MetadataExt, path::Path};

use crate::error::Error;

pub(super) fn check_executable(path: &Path) -> Result<(), Error> {
    // Windows denies write access to a mapped executable. Opening without
    // create or truncate probes the image without changing its contents.
    const ERROR_SHARING_VIOLATION: i32 = 32;
    match fs::OpenOptions::new().write(true).open(path) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION) => Err(Error::Other(
            format!("Cannot uninstall while {} is in use. Close it and try again.", path.display())
                .into(),
        )),
        Err(e) => Err(Error::Other(
            format!("Could not check {} before uninstall: {e}", path.display()).into(),
        )),
    }
}

/// Only inspect entries that will be removed. A legacy prefix can also hold
/// separate installations, and linked packages can point outside the prefix.
pub(super) fn check_tree(root: &Path, keep_at_root: impl Fn(&str) -> bool) -> Result<(), Error> {
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let metadata = match fs::symlink_metadata(root) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Ok(());
    }
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            if dir == root && entry.file_name().to_str().is_some_and(&keep_at_root) {
                continue;
            }
            let metadata = entry.metadata()?;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                continue;
            }
            if metadata.is_dir() {
                pending.push(entry.path());
            } else if entry.path().extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe")) {
                check_executable(&entry.path())?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn run_executable(path: &Path) -> std::process::Child {
    // The child stays mapped until Child::wait closes its stdin.
    let cmd =
        std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/cmd.exe");
    fs::copy(cmd, path).unwrap();
    std::process::Command::new(path)
        .args(["/D", "/Q"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap()
}
