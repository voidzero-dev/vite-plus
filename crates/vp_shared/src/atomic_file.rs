use std::io::{self, Read};

use tempfile::NamedTempFile;
use vt_path::AbsolutePath;

/// Replace `target` with `content` so readers see the previous file or the
/// new one, never a truncated or partial file, even if the write fails or
/// the process stops midway.
///
/// After a power loss the previous content may come back, so use this only
/// for files that can be rebuilt, such as caches. The parent directory must
/// exist.
pub fn replace_file(target: &AbsolutePath, content: impl Read) -> io::Result<()> {
    let temporary = write_temporary(target, content)?;
    temporary.persist(target)?;
    Ok(())
}

/// Like [`replace_file`], but syncs the new content to disk before the
/// rename, so it also survives a power loss. Use this for state that cannot
/// be rebuilt, such as user configuration and installation records.
pub fn replace_file_durably(target: &AbsolutePath, content: impl Read) -> io::Result<()> {
    stage_file_durably(target, content)?.persist(target)?;
    Ok(())
}

/// Prepare a synced replacement next to `target`. Persist it to commit the
/// change, or drop it to leave the original file untouched.
pub fn stage_file_durably(target: &AbsolutePath, content: impl Read) -> io::Result<NamedTempFile> {
    let temporary = write_temporary(target, content)?;
    temporary.as_file().sync_all()?;
    Ok(temporary)
}

fn write_temporary(target: &AbsolutePath, mut content: impl Read) -> io::Result<NamedTempFile> {
    let parent = target
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "File has no parent"))?;
    let mut temporary = NamedTempFile::new_in(parent)?;
    io::copy(&mut content, &mut temporary)?;
    Ok(temporary)
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use vt_path::AbsolutePathBuf;

    use super::*;

    #[test]
    fn failed_writes_preserve_the_previous_file_and_allow_retry() {
        struct FailedRead;
        impl Read for FailedRead {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("interrupted archive"))
            }
        }

        let writers: [fn(&AbsolutePath, &mut dyn Read) -> io::Result<()>; 2] = [
            |target, content| replace_file(target, content),
            |target, content| replace_file_durably(target, content),
        ];
        for write in writers {
            for previous in [None, Some(b"previous".as_slice())] {
                let temp = tempfile::tempdir().unwrap();
                let directory = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
                let target = directory.join("state.json");
                if let Some(content) = previous {
                    std::fs::write(&target, content).unwrap();
                }
                let mut partial = Cursor::new(b"partial").chain(FailedRead);
                assert!(write(&target, &mut partial).is_err());
                assert_eq!(std::fs::read(&target).ok().as_deref(), previous);
                assert_eq!(
                    std::fs::read_dir(&directory).unwrap().count(),
                    usize::from(previous.is_some())
                );
                write(&target, &mut b"complete".as_slice()).unwrap();
                assert_eq!(std::fs::read(target).unwrap(), b"complete");
            }
        }
    }
}
