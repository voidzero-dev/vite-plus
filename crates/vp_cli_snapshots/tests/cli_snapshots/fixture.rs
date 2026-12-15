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

    /// Relative links can cross between shared and case files. Read pins from the merged tree.
    pub fn prewarm_root(&self, scratch: PathBuf) -> cp_r::Result<PathBuf> {
        if self.case_files.is_none() {
            return Ok(self.root.to_path_buf());
        }
        self.stage(&scratch)?;
        Ok(scratch)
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
