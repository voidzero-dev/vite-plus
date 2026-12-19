use std::{fs::File, hash::Hasher, io::Read};

use rustc_hash::FxHasher;
use vt_path::AbsolutePath;

/// The most files that `vp check --fix` compares.
///
/// The comparison reads every file before and after `oxlint --fix`. On macOS
/// with 2 KB files, it saves about 50 ms at 4,000 files when lint changes no
/// file, and costs about the same when lint fixes one. With more files, the
/// cost grows and the saving shrinks.
pub(super) const MAX_FILES: usize = 4_000;

/// The most bytes that `vp check --fix` reads to compare files.
///
/// The default `vp staged` rule passes every staged file, which can include
/// images and videos that the tools skip. On macOS, one read and hash of
/// 16 MiB takes about 1.3 ms. The comparison holds one file in memory at a
/// time, so this also limits its memory use.
pub(super) const MAX_BYTES: u64 = 16 * 1024 * 1024;

/// The length and content hash of each file named on the command line.
///
/// `oxlint --fix` prints the same summary with and without applied fixes, so
/// `vp check --fix` compares the files with these to learn which ones the
/// linter changed.
#[derive(Debug, Eq, PartialEq)]
pub(super) struct FileFingerprints(Vec<(u64, u64)>);

impl FileFingerprints {
    /// Read every argument as a file path relative to `cwd`.
    ///
    /// Returns `None` without arguments, with more than [`MAX_FILES`]
    /// arguments, and when an argument is not a readable file (an option, a
    /// directory, a glob). The tools then select the files, and the caller
    /// cannot know which ones they can change. Also returns `None` when the
    /// files hold more than [`MAX_BYTES`] in total. It checks the length of
    /// each file before it reads the file, so it reads at most that many bytes.
    pub(super) fn read(cwd: &AbsolutePath, paths: &[String]) -> Option<Self> {
        if paths.is_empty() || paths.len() > MAX_FILES {
            return None;
        }
        let mut budget = MAX_BYTES;
        let mut buffer = Vec::new();
        paths
            .iter()
            .map(|path| {
                let (file, len) = open(cwd, path)?;
                budget = budget.checked_sub(len)?;
                fingerprint(file, len, &mut buffer)
            })
            .collect::<Option<Vec<_>>>()
            .map(Self)
    }

    /// Return the paths whose files no longer match these fingerprints.
    ///
    /// `paths` must be the list that `read` got. Returns `None` when a file is
    /// no longer readable, so the caller cannot know which files changed.
    pub(super) fn changed_paths(
        &self,
        cwd: &AbsolutePath,
        paths: &[String],
    ) -> Option<Vec<String>> {
        if paths.len() != self.0.len() {
            return None;
        }
        let mut buffer = Vec::new();
        let mut changed = Vec::new();
        for (path, before) in paths.iter().zip(&self.0) {
            let (file, len) = open(cwd, path)?;
            // A file with a new length changed, so it is not read. The other
            // files are as long as before, so `read` limited their total.
            if len != before.0 || fingerprint(file, len, &mut buffer)? != *before {
                changed.push(path.clone());
            }
        }
        Some(changed)
    }
}

/// Open a regular file and return its length.
fn open(cwd: &AbsolutePath, path: &str) -> Option<(File, u64)> {
    let file = File::open(cwd.join(path)).ok()?;
    let metadata = file.metadata().ok()?;
    metadata.is_file().then_some((file, metadata.len()))
}

/// Read a file into `buffer` and return its length and hash.
fn fingerprint(mut file: File, len: u64, buffer: &mut Vec<u8>) -> Option<(u64, u64)> {
    buffer.clear();
    buffer.reserve(usize::try_from(len).ok()?);
    file.read_to_end(buffer).ok()?;
    let mut hasher = FxHasher::default();
    hasher.write(buffer);
    Some((u64::try_from(buffer.len()).ok()?, hasher.finish()))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use vt_path::AbsolutePathBuf;

    use super::{FileFingerprints, MAX_BYTES, MAX_FILES};

    fn fixture() -> (tempfile::TempDir, AbsolutePathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().canonicalize().unwrap()).unwrap();
        fs::create_dir(cwd.join("src")).unwrap();
        fs::write(cwd.join("src/a.ts"), "const a = 1;\n").unwrap();
        fs::write(cwd.join("src/b.vue"), "<template></template>\n").unwrap();
        (temp, cwd)
    }

    fn paths(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn equal_until_a_file_changes() {
        let (_temp, cwd) = fixture();
        let files = paths(&["src/a.ts", "src/b.vue"]);
        let before = FileFingerprints::read(&cwd, &files).unwrap();
        assert_eq!(FileFingerprints::read(&cwd, &files), Some(before));

        // A rewrite with the same content keeps the fingerprint.
        fs::write(cwd.join("src/a.ts"), "const a = 1;\n").unwrap();
        let before = FileFingerprints::read(&cwd, &files).unwrap();

        // The same length with other content is a change.
        fs::write(cwd.join("src/a.ts"), "const a = 2;\n").unwrap();
        let after = FileFingerprints::read(&cwd, &files).unwrap();
        assert_ne!(before, after);

        fs::write(cwd.join("src/b.vue"), "<template><p /></template>\n").unwrap();
        assert_ne!(FileFingerprints::read(&cwd, &files), Some(after));
    }

    #[test]
    fn lists_only_the_changed_paths() {
        let (_temp, cwd) = fixture();
        let files = paths(&["src/a.ts", "src/b.vue"]);
        let before = FileFingerprints::read(&cwd, &files).unwrap();
        assert_eq!(before.changed_paths(&cwd, &files), Some(vec![]));

        // A rewrite with the same content is not a change.
        fs::write(cwd.join("src/b.vue"), "<template></template>\n").unwrap();
        assert_eq!(before.changed_paths(&cwd, &files), Some(vec![]));

        fs::write(cwd.join("src/b.vue"), "<template><p /></template>\n").unwrap();
        assert_eq!(before.changed_paths(&cwd, &files), Some(paths(&["src/b.vue"])));

        fs::write(cwd.join("src/a.ts"), "const a = 2;\n").unwrap();
        assert_eq!(before.changed_paths(&cwd, &files), Some(files.clone()));
    }

    #[test]
    fn changed_paths_unknown_when_a_file_is_gone() {
        let (_temp, cwd) = fixture();
        let files = paths(&["src/a.ts", "src/b.vue"]);
        let before = FileFingerprints::read(&cwd, &files).unwrap();
        fs::remove_file(cwd.join("src/a.ts")).unwrap();
        assert_eq!(before.changed_paths(&cwd, &files), None);
        assert_eq!(before.changed_paths(&cwd, &files[1..]), None);
    }

    #[test]
    fn reads_absolute_paths() {
        let (_temp, cwd) = fixture();
        let absolute = cwd.join("src/a.ts").as_path().to_str().unwrap().to_owned();
        assert_eq!(
            FileFingerprints::read(&cwd, &[absolute]),
            FileFingerprints::read(&cwd, &paths(&["src/a.ts"])),
        );
    }

    #[test]
    fn unknown_without_a_plain_file_list() {
        let (_temp, cwd) = fixture();
        for arguments in [
            &[][..],
            &["src"],
            &["src/a.ts", "src/missing.ts"],
            &["src/*.ts"],
            &["--quiet", "src/a.ts"],
            &["src/a.ts", "--", "src/b.vue"],
        ] {
            assert_eq!(FileFingerprints::read(&cwd, &paths(arguments)), None, "{arguments:?}");
        }
    }

    #[test]
    fn unknown_for_more_than_max_files() {
        let (_temp, cwd) = fixture();
        let files = vec!["src/a.ts".to_owned(); MAX_FILES + 1];
        assert!(FileFingerprints::read(&cwd, &files[..MAX_FILES]).is_some());
        assert_eq!(FileFingerprints::read(&cwd, &files), None);
    }

    #[test]
    fn unknown_for_more_than_max_bytes() {
        let (_temp, cwd) = fixture();
        // Sparse files, so the test writes no data.
        let sized = |name: &str, len: u64| {
            fs::File::create(cwd.join(name)).unwrap().set_len(len).unwrap();
            name.to_owned()
        };
        let half = sized("half.bin", MAX_BYTES / 2);
        let rest = sized("rest.bin", MAX_BYTES - MAX_BYTES / 2);
        assert!(FileFingerprints::read(&cwd, &[half.clone(), rest]).is_some());

        let video = sized("video.mp4", MAX_BYTES + 1);
        assert_eq!(FileFingerprints::read(&cwd, &paths(&["src/a.ts", &video])), None);
        let over = sized("over.bin", MAX_BYTES - MAX_BYTES / 2 + 1);
        assert_eq!(FileFingerprints::read(&cwd, &[half, over]), None);
    }
}
