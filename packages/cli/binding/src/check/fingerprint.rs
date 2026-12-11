use std::{fs, hash::Hasher};

use rustc_hash::FxHasher;
use vt_path::AbsolutePath;

/// The most files that `vp check --fix` compares.
///
/// The comparison reads every file before and after `oxlint --fix`. On macOS
/// with 2 KB files, it saves about 50 ms at 4,000 files when lint changes no
/// file, and costs about the same when lint fixes one. With more files, the
/// cost grows and the saving shrinks.
pub(super) const MAX_FILES: usize = 4_000;

/// The length and content hash of each file named on the command line.
///
/// `oxlint --fix` prints the same summary with and without applied fixes, so
/// `vp check --fix` compares the files with these to learn which ones the
/// linter changed.
#[derive(Debug, Eq, PartialEq)]
pub(super) struct FileFingerprints(Vec<(usize, u64)>);

impl FileFingerprints {
    /// Read every argument as a file path relative to `cwd`.
    ///
    /// Returns `None` without arguments, with more than [`MAX_FILES`]
    /// arguments, and when an argument is not a readable file (an option, a
    /// directory, a glob). The tools then select the files, and the caller
    /// cannot know which ones they can change.
    pub(super) fn read(cwd: &AbsolutePath, paths: &[String]) -> Option<Self> {
        if paths.is_empty() || paths.len() > MAX_FILES {
            return None;
        }
        paths.iter().map(|path| fingerprint(cwd, path)).collect::<Option<Vec<_>>>().map(Self)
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
        let mut changed = Vec::new();
        for (path, before) in paths.iter().zip(&self.0) {
            if fingerprint(cwd, path)? != *before {
                changed.push(path.clone());
            }
        }
        Some(changed)
    }
}

fn fingerprint(cwd: &AbsolutePath, path: &str) -> Option<(usize, u64)> {
    let content = fs::read(cwd.join(path)).ok()?;
    let mut hasher = FxHasher::default();
    hasher.write(&content);
    Some((content.len(), hasher.finish()))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use vt_path::AbsolutePathBuf;

    use super::{FileFingerprints, MAX_FILES};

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
}
