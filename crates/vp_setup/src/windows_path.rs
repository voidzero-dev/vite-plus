//! Persist the Windows user PATH independently of any installed shell.

use std::{ffi::OsString, io};

use winreg::{
    HKCU, RegKey,
    enums::{KEY_QUERY_VALUE, KEY_SET_VALUE, REG_EXPAND_SZ, REG_SZ},
    types::{FromRegValue, ToRegValue},
};

/// New installations put the shim directory first and the fallback directory last.
/// Legacy releases only need their original bin directory on PATH.
pub fn add_to_user_path(bin: &str, fallback: Option<&str>) -> io::Result<()> {
    let (environment, _) =
        HKCU.create_subkey_with_flags("Environment", KEY_QUERY_VALUE | KEY_SET_VALUE)?;
    if update_path(&environment, bin, fallback)? {
        broadcast_settings_change();
    }
    Ok(())
}

fn update_path(environment: &RegKey, bin: &str, fallback: Option<&str>) -> io::Result<bool> {
    // Read without expanding variables. A lossy string conversion could corrupt
    // unrelated entries when writing the value back.
    let (current, kind) = match environment.get_raw_value("Path") {
        Ok(value) => {
            let invalid =
                || io::Error::new(io::ErrorKind::InvalidData, "Invalid user PATH registry value");
            if !matches!(value.vtype, REG_SZ | REG_EXPAND_SZ)
                || !value.bytes.len().is_multiple_of(2)
            {
                return Err(invalid());
            }
            let path = OsString::from_reg_value(&value)?.into_string().map_err(|_| invalid())?;
            if path.contains('\0') {
                return Err(invalid());
            }
            (path, value.vtype)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => (String::new(), REG_EXPAND_SZ),
        Err(error) => return Err(error),
    };

    let matches = |entry: &str, dir: &str| {
        entry.trim_end_matches(['\\', '/']).eq_ignore_ascii_case(dir.trim_end_matches(['\\', '/']))
    };
    let mut entries = vec![bin];
    if !current.is_empty() {
        for entry in current.split(';') {
            // Compare the directory Windows will see, but keep unrelated entries verbatim.
            let expanded;
            let resolved = if kind == REG_EXPAND_SZ && entry.contains('%') {
                expanded = winsafe::ExpandEnvironmentStrings(entry).map_err(io::Error::other)?;
                expanded.as_str()
            } else {
                entry
            };
            if matches(resolved, bin) {
                if fallback.is_none() {
                    // Legacy setup leaves an existing bin entry in place.
                    return Ok(false);
                }
            } else if !fallback.is_some_and(|dir| matches(resolved, dir)) {
                entries.push(entry);
            }
        }
    }
    entries.extend(fallback);
    let updated = entries.join(";");
    if updated == current {
        return Ok(false);
    }
    let mut value = updated.to_reg_value();
    value.vtype = kind;
    environment.set_raw_value("Path", &value)?;
    Ok(true)
}

/// Broadcast `WM_SETTINGCHANGE` so other processes pick up the PATH change.
fn broadcast_settings_change() {
    const HWND_BROADCAST: isize = 0xFFFF;
    const WM_SETTINGCHANGE: u32 = 0x001A;
    const SMTO_ABORTIFHUNG: u32 = 0x0002;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn SendMessageTimeoutW(
            hWnd: isize,
            Msg: u32,
            wParam: usize,
            lParam: isize,
            fuFlags: u32,
            uTimeout: u32,
            lpdwResult: *mut usize,
        ) -> isize;
    }

    let env_wide: Vec<u16> = "Environment".encode_utf16().chain(std::iter::once(0)).collect();
    // The UTF-16 string stays alive for the synchronous broadcast.
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            env_wide.as_ptr() as isize,
            SMTO_ABORTIFHUNG,
            5000,
            std::ptr::null_mut(),
        );
    }
}

#[cfg(test)]
mod tests {
    use winreg::{
        RegValue,
        enums::{KEY_READ, REG_BINARY, REG_MULTI_SZ},
    };

    use super::*;

    fn test_key() -> (tempfile::TempDir, RegKey) {
        let dir = tempfile::tempdir().unwrap();
        let key = RegKey::load_app_key(dir.path().join("user.dat"), true).unwrap();
        (dir, key)
    }

    fn value(path: &str, kind: winreg::enums::RegType) -> RegValue<'static> {
        RegValue {
            vtype: kind,
            bytes: path.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect(),
        }
    }

    #[test]
    fn preserves_variables_empty_entries_and_registry_type() {
        let (_dir, key) = test_key();
        for kind in [REG_EXPAND_SZ, REG_SZ] {
            let before = "%PNPM_HOME%;;C:\\工具\\bin";
            key.set_raw_value("Path", &value(before, kind.clone())).unwrap();
            assert!(update_path(&key, r"C:\Vite+\bin", Some(r"C:\Vite+\fallback-bin")).unwrap());
            assert_eq!(
                key.get_raw_value("Path").unwrap(),
                value(&format!("C:\\Vite+\\bin;{before};C:\\Vite+\\fallback-bin"), kind)
            );
            assert!(!update_path(&key, r"C:\Vite+\bin", Some(r"C:\Vite+\fallback-bin")).unwrap());
        }
    }

    #[test]
    fn creates_missing_path_and_handles_empty_path() {
        let (_dir, key) = test_key();
        for initial in [None, Some(value("", REG_EXPAND_SZ))] {
            if let Some(initial) = initial {
                key.set_raw_value("Path", &initial).unwrap();
            }
            update_path(&key, r"C:\bin", Some(r"C:\fallback")).unwrap();
            assert_eq!(
                key.get_raw_value("Path").unwrap(),
                value(r"C:\bin;C:\fallback", REG_EXPAND_SZ)
            );
        }
    }

    #[test]
    fn moves_existing_entries_to_opposite_ends_without_duplicates() {
        let (_dir, key) = test_key();
        key.set_value("Path", &r"C:\tools;c:\BIN\;C:\fallback;C:\bin;C:\other").unwrap();
        update_path(&key, r"C:\bin", Some(r"C:\fallback")).unwrap();
        assert_eq!(
            key.get_value::<String, _>("Path").unwrap(),
            r"C:\bin;C:\tools;C:\other;C:\fallback"
        );
    }

    #[test]
    fn expanded_fallback_follows_system_tools() {
        let (_dir, key) = test_key();
        vp_shared::EnvConfig::with_vars([("LOCALAPPDATA", r"C:\Local")], |_| {
            let bin = r"C:\Local\vite-plus\bin";
            let fallback = r"C:\Local\vite-plus\data\fallback-bin";
            let before = r"%LOCALAPPDATA%\vite-plus\data\fallback-bin;C:\tools";
            key.set_raw_value("Path", &value(before, REG_EXPAND_SZ)).unwrap();
            update_path(&key, bin, Some(fallback)).unwrap();

            let path: String = key.get_value("Path").unwrap();
            let expanded = winsafe::ExpandEnvironmentStrings(&path).unwrap();
            assert_eq!(expanded.split(';').collect::<Vec<_>>(), [bin, r"C:\tools", fallback]);
            assert_eq!(key.get_raw_value("Path").unwrap().vtype, REG_EXPAND_SZ);
        });
    }

    #[test]
    fn only_expands_managed_entries_for_comparison() {
        let (_dir, key) = test_key();
        vp_shared::EnvConfig::with_vars([("LOCALAPPDATA", r"C:\Local")], |_| {
            let before = r"%LOCALAPPDATA%\tools;;%localappdata%\BIN\";
            let bin = r"C:\Local\bin";
            let fallback = r"C:\fallback";
            for (kind, preserved) in [(REG_EXPAND_SZ, r"%LOCALAPPDATA%\tools;"), (REG_SZ, before)] {
                key.set_raw_value("Path", &value(before, kind.clone())).unwrap();
                update_path(&key, bin, Some(fallback)).unwrap();
                assert_eq!(
                    key.get_raw_value("Path").unwrap(),
                    value(&format!("{bin};{preserved};{fallback}"), kind)
                );
                assert!(!update_path(&key, bin, Some(fallback)).unwrap());
            }
        });
    }

    #[test]
    fn refuses_invalid_values_without_overwriting_them() {
        let (_dir, key) = test_key();
        for original in [
            RegValue { vtype: REG_BINARY, bytes: vec![1, 2].into() },
            value("first\0second", REG_MULTI_SZ),
            RegValue { vtype: REG_SZ, bytes: vec![1].into() },
            RegValue { vtype: REG_SZ, bytes: vec![0, 0xd8, 0, 0].into() },
            value("first\0second", REG_SZ),
        ] {
            key.set_raw_value("Path", &original).unwrap();
            assert_eq!(
                update_path(&key, r"C:\bin", Some(r"C:\fallback")).unwrap_err().kind(),
                io::ErrorKind::InvalidData
            );
            assert_eq!(key.get_raw_value("Path").unwrap(), original);
        }
    }

    #[test]
    fn legacy_setup_only_adds_a_missing_bin() {
        let (_dir, key) = test_key();
        assert!(update_path(&key, r"C:\bin", None).unwrap());
        assert_eq!(key.get_value::<String, _>("Path").unwrap(), r"C:\bin");
        key.set_value("Path", &r"C:\tools;c:\BIN\").unwrap();
        assert!(!update_path(&key, r"C:\bin", None).unwrap());
    }

    #[test]
    fn propagates_write_errors() {
        let (_dir, key) = test_key();
        key.set_value("Path", &r"C:\tools").unwrap();
        let readonly = key.open_subkey_with_flags("", KEY_READ).unwrap();
        assert_eq!(
            update_path(&readonly, r"C:\bin", Some(r"C:\fallback")).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        assert_eq!(key.get_value::<String, _>("Path").unwrap(), r"C:\tools");
    }
}
