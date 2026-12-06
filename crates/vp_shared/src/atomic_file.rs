use std::io::{self, Read};

use vt_path::AbsolutePath;

/// Replace `target` with `content` so readers see the previous file or the
/// new one, never a truncated or partial file, even if the write fails or
/// the process stops midway.
///
/// The parent directory must exist.
pub fn write_atomic(target: &AbsolutePath, mut content: impl Read) -> io::Result<()> {
    let parent = target
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "File has no parent"))?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    io::copy(&mut content, &mut temporary)?;
    temporary.as_file().sync_all()?;
    #[expect(clippy::disallowed_methods, reason = "the shared atomic write itself")]
    temporary.persist(target)?;
    Ok(())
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

        for previous in [None, Some(b"previous".as_slice())] {
            let temp = tempfile::tempdir().unwrap();
            let directory = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
            let target = directory.join("state.json");
            if let Some(content) = previous {
                std::fs::write(&target, content).unwrap();
            }
            let partial = Cursor::new(b"partial").chain(FailedRead);
            assert!(write_atomic(&target, partial).is_err());
            assert_eq!(std::fs::read(&target).ok().as_deref(), previous);
            assert_eq!(
                std::fs::read_dir(&directory).unwrap().count(),
                usize::from(previous.is_some())
            );
            write_atomic(&target, b"complete".as_slice()).unwrap();
            assert_eq!(std::fs::read(target).unwrap(), b"complete");
        }
    }
}
