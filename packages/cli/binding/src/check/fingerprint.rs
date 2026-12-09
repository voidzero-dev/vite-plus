use std::{
    fs,
    hash::{DefaultHasher, Hasher},
};

use vt_path::AbsolutePath;

/// The length and content hash of each file named on the command line.
///
/// `oxlint --fix` prints the same summary with and without applied fixes, so
/// `vp check --fix` compares two of these to learn if the linter changed a file.
#[derive(Debug, Eq, PartialEq)]
pub(super) struct FileFingerprints(Vec<(usize, u64)>);

impl FileFingerprints {
    /// Read every argument as a file path relative to `cwd`.
    ///
    /// Returns `None` without arguments, and when an argument is not a readable
    /// file (an option, a directory, a glob). The tools then select the files,
    /// and the caller cannot know which ones they can change.
    pub(super) fn read(cwd: &AbsolutePath, paths: &[String]) -> Option<Self> {
        if paths.is_empty() {
            return None;
        }
        paths
            .iter()
            .map(|path| {
                let content = fs::read(cwd.join(path)).ok()?;
                let mut hasher = DefaultHasher::new();
                hasher.write(&content);
                Some((content.len(), hasher.finish()))
            })
            .collect::<Option<Vec<_>>>()
            .map(Self)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use vt_path::AbsolutePathBuf;

    use super::FileFingerprints;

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
}
