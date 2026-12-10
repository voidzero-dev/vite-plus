use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use cp_r::CopyOptions;

/// The shared project and the optional input files for one named case.
#[derive(Clone)]
pub struct Fixture {
    pub root: Arc<Path>,
    case_files: Option<PathBuf>,
}

impl Fixture {
    pub fn new(root: Arc<Path>, name: &str) -> Self {
        let dir = root.join("cases").join(name);
        Self { root, case_files: dir.is_dir().then_some(dir) }
    }

    /// Look up an input before staging, e.g. for package-manager prewarming.
    pub fn input(&self, path: impl AsRef<Path>) -> PathBuf {
        let path = path.as_ref();
        if let Some(dir) = &self.case_files {
            let mut candidate = dir.clone();
            for part in path.components() {
                candidate.push(part);
                match candidate.symlink_metadata() {
                    Ok(meta) if meta.is_dir() => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        return self.root.join(path);
                    }
                    // A case file or symlink shadows the entire shared path.
                    _ => return dir.join(path),
                }
            }
            return candidate;
        }
        self.root.join(path)
    }

    pub fn stage(&self, dest: &Path) -> cp_r::Result<()> {
        if let Some(dir) = &self.case_files {
            CopyOptions::new().copy_tree(dir, dest)?;
        }
        // Copy shared files into the gaps left by this case. cp_r needs a
        // fresh destination for each directory, so visit merged directories separately.
        let mut dirs = vec![PathBuf::new()];
        while let Some(dir) = dirs.pop() {
            CopyOptions::new()
                .filter(|path, entry| {
                    if dir.as_os_str().is_empty()
                        && ["snapshots", "snapshots.toml", "cases"]
                            .iter()
                            .any(|name| path == Path::new(name))
                    {
                        return Ok(false);
                    }
                    if self.case_files.is_some() {
                        let relative = dir.join(path);
                        if let Ok(metadata) = dest.join(&relative).symlink_metadata() {
                            let kind = entry.file_type().map_err(|e| {
                                cp_r::Error::from_io_error(
                                    e,
                                    cp_r::ErrorKind::ReadDir,
                                    entry.path(),
                                )
                            })?;
                            if metadata.is_dir() && kind.is_dir() {
                                dirs.push(relative);
                            }
                            return Ok(false);
                        }
                    }
                    Ok(true)
                })
                .copy_tree(self.root.join(&dir), dest.join(&dir))?;
        }
        Ok(())
    }
}
