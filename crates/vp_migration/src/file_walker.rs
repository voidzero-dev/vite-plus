use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use ignore::{
    DirEntry, IncrementalIgnore, WalkBuilder,
    gitignore::{Gitignore, GitignoreBuilder},
};
use vp_error::Error;

/// File extensions to process for import rewriting.
///
/// Includes CommonJS (`.cjs`/`.cts`) variants in addition to ESM, because
/// the legacy reverse-migration rules also cover `require('vite-plus/test/browser-*')`
/// calls that are most commonly found in `.cjs` / `vitest.config.cjs` files.
const TS_JS_EXTENSIONS: &[&str] = &["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];

/// Dot directories where projects keep source files. Tools write build output to others, such
/// as `.output/` and `.vercel/`, so those stay hidden.
const SOURCE_DOT_DIRS: &[&str] = &[".changeset", ".config", ".github", ".storybook", ".vitepress"];

/// Framework components whose code can import a package. The import rewrite does not parse them.
const COMPONENT_EXTENSIONS: &[&str] = &["astro", "svelte", "vue"];

/// Version control metadata, never project source.
const VCS_DIRS: &[&str] = &[".git", ".hg", ".svn"];

/// Whether `path` lies in one of the [`SOURCE_DOT_DIRS`] below `root`.
pub fn is_in_source_dot_dir(root: &Path, path: &Path) -> bool {
    path.strip_prefix(root).is_ok_and(|path| {
        path.iter().any(|name| SOURCE_DOT_DIRS.iter().any(|source_dir| name == *source_dir))
    })
}

/// Result of walking TypeScript/JavaScript files
#[derive(Debug)]
pub struct WalkResult {
    /// List of file paths found
    pub files: Vec<PathBuf>,
}

/// Check a possibly nonexistent directory against repository-owned `.gitignore`
/// files from `root` down to its parent. Do not use machine-local Git excludes:
/// migration must produce ignore rules that also work for other contributors.
pub fn is_directory_gitignored(root: &Path, directory: &Path) -> Result<bool, Error> {
    let relative = directory
        .strip_prefix(root)
        .map_err(|_| Error::InvalidArgument("Ignore target must be inside the root".into()))?;
    match (directory.parent(), directory.file_name()) {
        (Some(parent), Some(name)) if relative.components().next().is_some() => {
            Ok(GitignoreMatcher::new(root).gitignored_children(parent, &[name])?[0])
        }
        _ => Ok(false),
    }
}

/// Applies the same rules as [`is_directory_gitignored`], but compiles each
/// `.gitignore` file once. Create one per traversal so later edits are seen.
pub struct GitignoreMatcher {
    root: PathBuf,
    ignore_files: HashMap<PathBuf, Option<Arc<Gitignore>>>,
}

impl GitignoreMatcher {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into(), ignore_files: HashMap::new() }
    }

    /// Return the child directory names of `parent` that are not gitignored.
    pub fn unignored_child_directories(
        &mut self,
        parent: &Path,
        names: Vec<String>,
    ) -> Result<Vec<String>, Error> {
        if names.is_empty() {
            return Ok(names);
        }
        let ignored = self.gitignored_children(parent, &names)?;
        Ok(names
            .into_iter()
            .zip(ignored)
            .filter(|(_, ignored)| !ignored)
            .map(|(name, _)| name)
            .collect())
    }

    fn gitignored_children(
        &mut self,
        parent: &Path,
        names: &[impl AsRef<Path>],
    ) -> Result<Vec<bool>, Error> {
        let relative = parent
            .strip_prefix(&self.root)
            .map_err(|_| Error::InvalidArgument("Ignore target must be inside the root".into()))?;
        let mut current = self.root.clone();
        let mut matchers = Vec::new();
        for component in relative.components() {
            matchers.extend(self.ignore_file(&current)?);
            current.push(component);
            // Check each directory before descending: a negation cannot
            // re-include an ignored parent directory.
            if is_ignored(&matchers, &current) {
                return Ok(vec![true; names.len()]);
            }
        }
        matchers.extend(self.ignore_file(&current)?);
        Ok(names.iter().map(|name| is_ignored(&matchers, &current.join(name))).collect())
    }

    fn ignore_file(&mut self, directory: &Path) -> Result<Option<Arc<Gitignore>>, Error> {
        if let Some(matcher) = self.ignore_files.get(directory) {
            return Ok(matcher.clone());
        }
        let ignore_file = directory.join(".gitignore");
        let matcher = if ignore_file.is_file() {
            let mut builder = GitignoreBuilder::new(directory);
            let _ = builder.add(&ignore_file);
            Some(Arc::new(builder.build()?))
        } else {
            None
        };
        self.ignore_files.insert(directory.to_path_buf(), matcher.clone());
        Ok(matcher)
    }
}

/// Deeper ignore files take precedence.
fn is_ignored(matchers: &[Arc<Gitignore>], directory: &Path) -> bool {
    matchers
        .iter()
        .rev()
        .map(|matcher| matcher.matched(directory, true))
        .find(|matched| !matched.is_none())
        .is_some_and(|matched| matched.is_ignore())
}

/// Find all TypeScript/JavaScript files in a directory, respecting gitignore
///
/// This function walks the directory tree starting from `root` and finds all files
/// with TypeScript or JavaScript extensions (.ts, .tsx, .mts, .cts, .js, .jsx, .mjs, .cjs).
///
/// The walk respects:
/// - `.gitignore` files in the directory tree
/// - Global gitignore configuration
/// - `.git/info/exclude` files
/// - Hidden files and directories are skipped, except [`SOURCE_DOT_DIRS`] and paths that an
///   ignore file re-includes; `.vitepress/cache` and `.vitepress/dist` are always skipped
/// - `node_modules` directories below `root` are skipped, because installed
///   packages are not project sources even when `.gitignore` omits them
///
/// # Arguments
///
/// * `root` - The root directory to start searching from
///
/// # Returns
///
/// Returns a `WalkResult` containing the list of found files, or an error if
/// the directory walk fails.
///
/// # Example
///
/// ```ignore
/// use std::path::Path;
/// use vp_migration::find_ts_files;
///
/// let result = find_ts_files(Path::new("./src"))?;
/// for file in result.files {
///     println!("Found: {}", file.display());
/// }
/// ```
pub fn find_ts_files(root: &Path) -> Result<WalkResult, Error> {
    let scope = RewriteScope::new(root);
    let mut builder = walk_builder(root);
    builder.filter_entry(move |entry| is_project_entry(entry) && scope.covers(entry));

    let mut files = Vec::new();
    for entry in builder.build() {
        let entry = entry?;
        if has_extension(entry.path(), TS_JS_EXTENSIONS) && !is_directory(&entry) {
            files.push(entry.into_path());
        }
    }
    Ok(WalkResult { files })
}

/// A file whose code can import a package.
#[derive(Debug)]
pub struct ImportingFile {
    pub path: PathBuf,
    /// Whether [`find_ts_files`] also finds this file, so the import rewrite can cover it.
    pub rewritable: bool,
}

#[derive(Debug, Default)]
pub struct ImportingFiles {
    pub files: Vec<ImportingFile>,
    /// Paths in hidden directories that the walk could not read.
    pub unreadable: Vec<PathBuf>,
}

/// Find the files whose code can import a package: the result of [`find_ts_files`], plus
/// hidden files, files in every hidden directory such as `.oxlint/`, and framework components.
pub fn find_importing_files(root: &Path) -> Result<ImportingFiles, Error> {
    let scope = RewriteScope::new(root);
    let mut builder = walk_builder(root);
    builder.filter_entry(is_project_entry);

    let mut result = ImportingFiles::default();
    // The walk reaches a directory before its content, so the last path that the rewrite
    // skips identifies everything below it.
    let mut skipped: Option<PathBuf> = None;
    for entry in builder.build() {
        let entry = match entry {
            Ok(entry) => entry,
            // The rewrite never reads this path, so its error must not stop the migration.
            Err(ignore::Error::WithPath { path, .. })
                if skipped.as_ref().is_some_and(|skipped| path.starts_with(skipped)) =>
            {
                result.unreadable.push(path);
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        if !skipped.as_ref().is_some_and(|skipped| entry.path().starts_with(skipped)) {
            skipped = (!scope.covers(&entry)).then(|| entry.path().to_path_buf());
        }
        let is_module = has_extension(entry.path(), TS_JS_EXTENSIONS);
        if (is_module || has_extension(entry.path(), COMPONENT_EXTENSIONS)) && !is_directory(&entry)
        {
            let rewritable = is_module && skipped.is_none();
            result.files.push(ImportingFile { path: entry.into_path(), rewritable });
        }
    }
    Ok(result)
}

fn has_extension(path: &Path, extensions: &[&str]) -> bool {
    path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| extensions.contains(&ext))
}

/// The walk already knows the type of an entry, except for the target of a symbolic link.
fn is_directory(entry: &DirEntry) -> bool {
    entry
        .file_type()
        .is_none_or(|kind| kind.is_dir() || (kind.is_symlink() && entry.path().is_dir()))
}

fn walk_builder(root: &Path) -> WalkBuilder {
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false) // `RewriteScope` skips hidden files/dirs, with exceptions
        .git_ignore(true) // Respect .gitignore
        .git_global(true) // Respect global gitignore
        .git_exclude(true) // Respect .git/info/exclude
        .require_git(false); // Work even if not a git repo
    builder
}

/// Whether an entry can hold project source: not an installed package, version control
/// metadata, or VitePress output.
fn is_project_entry(entry: &DirEntry) -> bool {
    // The root itself may be named node_modules, for example a package being tested in place.
    if entry.depth() == 0 {
        return true;
    }
    match entry.file_name().to_string_lossy().as_ref() {
        "node_modules" => false,
        "cache" | "dist" => !entry.path().parent().is_some_and(|dir| dir.ends_with(".vitepress")),
        name => !VCS_DIRS.contains(&name),
    }
}

/// Decides whether the import rewrite reads an entry of a directory that it reads.
struct RewriteScope {
    root: PathBuf,
    rules: Mutex<IncrementalIgnore>,
}

impl RewriteScope {
    fn new(root: &Path) -> Self {
        let rules = Mutex::new(walk_builder(root).build_matchers().remove(0));
        Self { root: root.to_path_buf(), rules }
    }

    /// Hidden entries need an exception: [`SOURCE_DOT_DIRS`] or an ignore file.
    fn covers(&self, entry: &DirEntry) -> bool {
        let name = entry.file_name().to_string_lossy();
        if entry.depth() == 0 || !name.starts_with('.') || SOURCE_DOT_DIRS.contains(&name.as_ref())
        {
            return true;
        }
        let is_dir = entry.file_type().is_some_and(|kind| kind.is_dir());
        entry.path().strip_prefix(&self.root).is_ok_and(|path| {
            self.rules.lock().is_ok_and(|mut rules| rules.matched(path, is_dir).is_whitelist())
        })
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use super::*;

    #[test]
    fn test_inherited_directory_gitignore() {
        for (root_rules, package_rules, expected) in [
            (".vitest/\n", "", true),
            (".vitest\n", "", true),
            ("**/.vitest/\n", "", true),
            ("/.vitest/\n", "", false),
            ("/packages/unit/.vitest/\n", "", true),
            (".vitest-reports/\n", "", false),
            ("# .vitest/\n", "", false),
            ("\\!.vitest/\n", "", false),
            (".vitest/\n!/packages/unit/.vitest/\n", "", false),
            (".vitest/\n", "!/.vitest/\n", false),
            ("!**/.vitest/\n", "/.vitest/\n", true),
            ("packages/\n", "!/.vitest/\n", true),
            ("packages/*\n!packages/unit/\n", "", false),
        ] {
            let temp = tempdir().unwrap();
            let package = temp.path().join("packages/unit");
            fs::create_dir_all(&package).unwrap();
            fs::write(temp.path().join(".gitignore"), root_rules).unwrap();
            fs::write(package.join(".gitignore"), package_rules).unwrap();
            // Neither a Git repository nor the target directory needs to exist.
            assert_eq!(
                is_directory_gitignored(temp.path(), &package.join(".vitest")).unwrap(),
                expected,
                "root: {root_rules:?}, package: {package_rules:?}"
            );
            // Warm the cache with the root before checking the package.
            let mut matcher = GitignoreMatcher::new(temp.path());
            matcher.unignored_child_directories(temp.path(), vec!["packages".into()]).unwrap();
            assert_eq!(
                matcher
                    .unignored_child_directories(&package, vec![".vitest".into()])
                    .unwrap()
                    .is_empty(),
                expected,
                "batch root: {root_rules:?}, package: {package_rules:?}"
            );
        }
    }

    #[test]
    fn test_invalid_gitignore_lines_are_skipped() {
        let temp = tempdir().unwrap();
        fs::write(temp.path().join(".gitignore"), "{a,b\n.vitest/\n").unwrap();
        assert!(is_directory_gitignored(temp.path(), &temp.path().join(".vitest")).unwrap());
        assert_eq!(
            GitignoreMatcher::new(temp.path())
                .unignored_child_directories(temp.path(), vec![".vitest".into(), "src".into()])
                .unwrap(),
            vec!["src".to_string()]
        );
    }

    #[test]
    fn test_directory_gitignore_boundary() {
        let temp = tempdir().unwrap();
        let package = temp.path().join("packages/unit");
        fs::create_dir_all(&package).unwrap();
        fs::write(temp.path().join(".gitignore"), ".vitest/\n").unwrap();
        assert!(!is_directory_gitignored(&package, &package.join(".vitest")).unwrap());
        assert!(is_directory_gitignored(&package, &temp.path().join(".vitest")).is_err());
    }

    #[test]
    fn test_find_ts_files_basic() {
        let temp = tempdir().unwrap();

        // Create test files
        fs::write(temp.path().join("app.ts"), "").unwrap();
        fs::write(temp.path().join("utils.tsx"), "").unwrap();
        fs::write(temp.path().join("config.js"), "").unwrap();
        fs::write(temp.path().join("readme.md"), "").unwrap();

        let result = find_ts_files(temp.path()).unwrap();

        // Should find ts, tsx, js but not md
        assert_eq!(result.files.len(), 3);
    }

    #[test]
    fn test_find_ts_files_nested() {
        let temp = tempdir().unwrap();

        // Create nested directory
        fs::create_dir(temp.path().join("src")).unwrap();
        fs::write(temp.path().join("src/index.ts"), "").unwrap();
        fs::write(temp.path().join("src/utils.tsx"), "").unwrap();

        // Create deeper nesting
        fs::create_dir_all(temp.path().join("src/components")).unwrap();
        fs::write(temp.path().join("src/components/Button.tsx"), "").unwrap();

        let result = find_ts_files(temp.path()).unwrap();

        assert_eq!(result.files.len(), 3);
    }

    #[test]
    fn test_find_ts_files_respects_gitignore() {
        let temp = tempdir().unwrap();

        // Create test files
        fs::write(temp.path().join("app.ts"), "").unwrap();

        // Create node_modules (should be ignored via gitignore)
        fs::create_dir(temp.path().join("node_modules")).unwrap();
        fs::write(temp.path().join("node_modules/pkg.ts"), "").unwrap();

        // Create dist (should be ignored via gitignore)
        fs::create_dir(temp.path().join("dist")).unwrap();
        fs::write(temp.path().join("dist/bundle.js"), "").unwrap();

        // Create .gitignore
        fs::write(temp.path().join(".gitignore"), "node_modules/\ndist/").unwrap();

        let result = find_ts_files(temp.path()).unwrap();

        // Should only find app.ts, not node_modules or dist files
        assert_eq!(result.files.len(), 1);
        assert!(result.files[0].ends_with("app.ts"));
    }

    #[test]
    fn skips_node_modules_without_gitignore() {
        let temp = tempdir().unwrap();
        let root = temp.path().join("node_modules/project");
        fs::create_dir_all(root.join("node_modules/lib")).unwrap();
        fs::write(root.join("app.ts"), "").unwrap();
        fs::write(root.join("node_modules/lib/index.ts"), "").unwrap();

        let result = find_ts_files(&root).unwrap();

        // The root is walked even though its name is node_modules.
        assert_eq!(result.files, vec![root.join("app.ts")]);
    }

    #[test]
    fn test_find_ts_files_all_extensions() {
        let temp = tempdir().unwrap();

        // Create files with all supported extensions
        fs::write(temp.path().join("a.ts"), "").unwrap();
        fs::write(temp.path().join("b.tsx"), "").unwrap();
        fs::write(temp.path().join("c.mts"), "").unwrap();
        fs::write(temp.path().join("d.cts"), "").unwrap();
        fs::write(temp.path().join("e.js"), "").unwrap();
        fs::write(temp.path().join("f.jsx"), "").unwrap();
        fs::write(temp.path().join("g.mjs"), "").unwrap();
        fs::write(temp.path().join("h.cjs"), "").unwrap();

        // Create non-matching files
        fs::write(temp.path().join("i.json"), "").unwrap();
        fs::write(temp.path().join("j.css"), "").unwrap();
        fs::write(temp.path().join("k.html"), "").unwrap();

        let result = find_ts_files(temp.path()).unwrap();

        assert_eq!(result.files.len(), 8);
    }

    #[test]
    fn test_find_ts_files_empty_directory() {
        let temp = tempdir().unwrap();

        let result = find_ts_files(temp.path()).unwrap();

        assert!(result.files.is_empty());
    }

    #[test]
    fn test_find_ts_files_in_dot_directories() {
        let temp = tempdir().unwrap();
        let sources = [
            ".changeset/changelog.test.ts",
            ".config/vitest.config.ts",
            ".github/scripts/release.spec.ts",
            ".tooling/build.ts",
            "docs/.vitepress/config.ts",
            "packages/web/.storybook/.preview.ts",
            "packages/web/.storybook/vitest.setup.ts",
            "src/.opt-in.ts",
        ];
        let skipped = [
            ".git/hooks/pre-commit.js",
            ".output/server/index.mjs",
            ".pnp.cjs",
            ".storybook/ignored.ts",
            ".storybook/node_modules/dep/index.js",
            "docs/.vitepress/cache/deps.js",
            "docs/.vitepress/dist/index.js",
            "src/.local.test.ts",
        ];
        for file in sources.iter().chain(&skipped) {
            let path = temp.path().join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "").unwrap();
        }
        fs::write(
            temp.path().join(".gitignore"),
            ".storybook/ignored.ts\n!.tooling/\n!src/.opt-in.ts\n!**/.storybook/.preview.ts\n",
        )
        .unwrap();

        let mut files = find_ts_files(temp.path()).unwrap().files;
        files.sort();

        assert_eq!(files, sources.map(|file| temp.path().join(file)));
    }
}
