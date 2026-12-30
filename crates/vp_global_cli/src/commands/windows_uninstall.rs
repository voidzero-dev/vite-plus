//! Check for running executables before uninstall or cleanup starts deleting files.

use std::{
    fs, io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
    ptr,
};

use windows_sys::Win32::{
    Foundation::{
        ERROR_ACCESS_DENIED, ERROR_MORE_DATA, ERROR_SHARING_VIOLATION, ERROR_SUCCESS, GENERIC_WRITE,
    },
    Storage::FileSystem::DELETE,
    System::RestartManager::{
        CCH_RM_SESSION_KEY, RmEndSession, RmGetList, RmRegisterResources, RmStartSession,
    },
};

use crate::error::Error;

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

pub(super) fn check_executable(path: &Path) -> Result<(), Error> {
    let busy = executable_in_use(path).map_err(|e| {
        Error::Other(format!("Could not check {} before uninstall: {e}", path.display()).into())
    })?;
    if busy {
        return Err(Error::Other(
            format!("Cannot uninstall while {} is in use. Close it and try again.", path.display())
                .into(),
        ));
    }
    Ok(())
}

pub(super) fn executable_in_use(path: &Path) -> io::Result<bool> {
    // A launcher can be a symlink to the running vp.exe. Only the link is removed.
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 => return Ok(false),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    }
    // Mapped images deny writes. Other handles can share writes but deny deletion.
    // Request both rights without modifying the file or marking it for deletion.
    match fs::OpenOptions::new().access_mode(GENERIC_WRITE | DELETE).open(path) {
        Ok(_) => Ok(false),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION.cast_signed()) => Ok(true),
        // A read-only file or ACL can deny writes even when deletion is allowed.
        Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED.cast_signed()) => in_use(path),
        Err(e) => Err(e),
    }
}

/// Ask Restart Manager for the number of processes using this file. Never
/// request shutdown or restart, and release the session even if registration fails.
fn in_use(path: &Path) -> io::Result<bool> {
    let name = dunce::simplified(path).as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let mut key = [0; CCH_RM_SESSION_KEY as usize + 1];
    let (mut session, mut needed, mut count, mut reasons) = (0, 0, 0, 0);
    // SAFETY: name is a live, nul-terminated UTF-16 string. The session key
    // includes space for the terminator. All null arrays have a count of zero.
    unsafe {
        let status = RmStartSession(&raw mut session, 0, key.as_mut_ptr());
        if status != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(status.cast_signed()));
        }
        let name_ptr = name.as_ptr();
        let status =
            RmRegisterResources(session, 1, &raw const name_ptr, 0, ptr::null(), 0, ptr::null());
        let status = if status == ERROR_SUCCESS {
            RmGetList(session, &raw mut needed, &raw mut count, ptr::null_mut(), &raw mut reasons)
        } else {
            status
        };
        RmEndSession(session);
        match status {
            ERROR_SUCCESS | ERROR_MORE_DATA => Ok(needed != 0),
            _ => Err(io::Error::from_raw_os_error(status.cast_signed())),
        }
    }
}

/// Only inspect entries that will be removed. A legacy prefix can also hold
/// separate installations, and linked packages can point outside the prefix.
pub(super) fn check_tree(root: &Path, keep_at_root: impl Fn(&str) -> bool) -> Result<(), Error> {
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
            } else if entry.path().extension().is_some_and(|ext| {
                // A running JS CLI can map a native addon from the package
                // even when node.exe itself is installed elsewhere.
                ext.eq_ignore_ascii_case("exe") || ext.eq_ignore_ascii_case("node")
            }) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_executable_is_blocked_only_while_running() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("tool.exe");
        let mut child = run_executable(&path);
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions).unwrap();
        let error = check_executable(&path).unwrap_err();
        assert!(error.to_string().contains("tool.exe is in use"), "{error}");
        child.wait().unwrap();
        check_executable(&path).unwrap();
    }

    #[test]
    fn launcher_link_does_not_probe_its_target() {
        let temp = tempfile::tempdir().unwrap();
        let link = temp.path().join("tool.exe");
        let target = temp.path().join("vp.exe");
        let mut child = run_executable(&target);
        match std::os::windows::fs::symlink_file(&target, &link) {
            Ok(()) => {}
            // Without symlink privileges, exercise the same guard with a junction.
            Err(e) if e.raw_os_error() == Some(1314) => {
                let dir = temp.path().join("other");
                fs::create_dir(&dir).unwrap();
                junction::create(&dir, &link).unwrap();
            }
            Err(e) => panic!("{e}"),
        }
        check_executable(&link).unwrap();
        assert!(child.try_wait().unwrap().is_none());
        child.wait().unwrap();
    }
}
