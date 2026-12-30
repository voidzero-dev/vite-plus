//! The `oxcNode` namespace: thin forwarders to the vendored oxc-node, which the binding
//! links with `default-features = false`, so it registers no NAPI exports of its own.
//! Only what the `vpx <script>` loader in `packages/cli/src/script-*.ts` uses is exported.
//! `enableWatchReport` and `takeWatchDependencies` feed watch mode the tsconfig files
//! oxc-node read and the paths a failed resolve looked for. `takeWatchGlobs` feeds it the
//! `import.meta.glob` calls oxc-node expanded, which `GlobMatcher` tests files against.

use ::oxc_node::{
    FrozenTsconfig, LoadContext, LoadFnOutput, OxcResolveOptions, RequireOutput, ResolveContext,
    ResolveFnOutput, WatchGlob,
};
use napi::{
    Either, Env, Result,
    bindgen_prelude::{FnArgs, Function, Object, PromiseRaw},
};
use napi_derive::napi;

/// What oxc-node's own module hooks do, which `default-features = false` leaves to the
/// host: honor `OXC_LOG`, and keep `using` native on Node.js 24 and later.
#[napi(module_exports)]
pub fn init_oxc_node(exports: Object, env: Env) -> Result<()> {
    ::oxc_node::init_tracing();
    ::oxc_node::detect_runtime_syntax(exports, env)
}

#[napi(namespace = "oxcNode")]
pub fn set_tsconfig_path(path: Option<String>) -> Result<()> {
    ::oxc_node::set_tsconfig_path(path)
}

/// Freeze the effective config before registering the off-thread ESM hooks.
#[napi(namespace = "oxcNode")]
pub fn freeze_tsconfig(env: Env, cwd: String) -> Result<FrozenTsconfig> {
    ::oxc_node::freeze_tsconfig_js(env, cwd)
}

/// Apply a frozen selection, including discovery without the receiving thread's env.
#[napi(namespace = "oxcNode")]
pub fn initialize_loader(path: Option<String>, source: Option<String>) -> Result<()> {
    ::oxc_node::initialize_loader_js(path, source)
}

#[napi(namespace = "oxcNode")]
pub fn set_transform_deps(mode: Option<String>) -> Result<()> {
    ::oxc_node::set_transform_deps(mode)
}

#[napi(namespace = "oxcNode")]
pub fn freeze_transform_deps() -> String {
    ::oxc_node::freeze_transform_deps()
}

#[napi(namespace = "oxcNode")]
pub fn transforms_dep(path: String) -> bool {
    ::oxc_node::transforms_dep(path)
}

/// Turn the expansion of `import.meta.glob` on or off for this thread; oxc-node's default
/// is off.
#[napi(namespace = "oxcNode")]
pub fn set_import_glob(enabled: bool) {
    ::oxc_node::set_import_glob(enabled);
}

#[napi(namespace = "oxcNode")]
pub fn enable_watch_report() {
    ::oxc_node::enable_watch_report();
}

#[napi(namespace = "oxcNode")]
pub fn take_watch_dependencies() -> Vec<String> {
    ::oxc_node::take_watch_dependencies()
}

/// The files a bare `specifier` may name through the tsconfig `paths` and `baseUrl` that
/// apply to `parent`, for the CommonJS resolver.
#[napi(namespace = "oxcNode")]
pub fn tsconfig_path_candidates(
    env: Env,
    cwd: String,
    parent: String,
    specifier: String,
) -> Result<Vec<String>> {
    ::oxc_node::tsconfig_path_candidates(env, cwd, parent, specifier)
}

/// The `import.meta.glob` calls expanded since the last call, while the report is on.
#[napi(namespace = "oxcNode")]
pub fn take_watch_globs() -> Vec<WatchGlob> {
    ::oxc_node::take_watch_globs()
}

/// Tests files and folders by the rules the transform listed the files of a `WatchGlob`
/// with. Paths are absolute, with `/` on every platform.
#[napi(namespace = "oxcNode")]
pub struct GlobMatcher {
    inner: ::oxc_node::GlobMatcher,
}

#[napi(namespace = "oxcNode")]
impl GlobMatcher {
    #[napi(constructor)]
    pub fn new(
        include: Vec<String>,
        exclude: Option<Vec<String>>,
        dot: Option<bool>,
        nocase: Option<bool>,
    ) -> Self {
        Self { inner: ::oxc_node::GlobMatcher::new(include, exclude, dot, nocase) }
    }

    /// Whether `file` counts for the glob.
    #[napi]
    pub fn matches(&self, file: String) -> bool {
        self.inner.matches(file)
    }

    /// Whether a file below the folder `dir` may count for the glob.
    #[napi]
    pub fn may_enter(&self, dir: String) -> bool {
        self.inner.may_enter(dir)
    }
}

#[napi(namespace = "oxcNode")]
#[allow(clippy::type_complexity)]
pub fn create_resolve<'env>(
    env: &'env Env,
    specifier: String,
    context: ResolveContext,
    next_resolve: Function<
        'env,
        FnArgs<(String, Option<ResolveContext>)>,
        Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>,
    >,
) -> Result<Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>> {
    // Only oxc-node's WASI build reads the options, so this addon passes none.
    let options = OxcResolveOptions { get_current_directory: None };
    ::oxc_node::create_resolve(env, options, specifier, context, next_resolve)
}

/// `createResolve` for the hook that runs last: a file that oxc-node finds is then the answer,
/// and Node.js does not resolve it a second time. See `isFirstPreload`.
#[napi(namespace = "oxcNode")]
#[allow(clippy::type_complexity)]
pub fn create_last_resolve<'env>(
    env: &'env Env,
    specifier: String,
    context: ResolveContext,
    next_resolve: Function<
        'env,
        FnArgs<(String, Option<ResolveContext>)>,
        Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>,
    >,
) -> Result<Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>> {
    let options = OxcResolveOptions { get_current_directory: None };
    ::oxc_node::create_last_resolve(env, options, specifier, context, next_resolve)
}

/// The path of the file that `createResolve` finds, for `require()`.
#[napi(namespace = "oxcNode")]
pub fn resolve_for_require(
    env: Env,
    cwd: String,
    parent: String,
    specifier: String,
    conditions: Vec<String>,
) -> Result<Option<String>> {
    ::oxc_node::resolve_for_require(env, cwd, parent, specifier, conditions)
}

/// `resolveForRequire`, but `null` when the file is not there anymore, so the caller does not have
/// to look at the file again.
#[napi(namespace = "oxcNode")]
pub fn find_for_require(
    env: Env,
    cwd: String,
    parent: String,
    specifier: String,
    conditions: Vec<String>,
) -> Result<Option<String>> {
    ::oxc_node::find_for_require(env, cwd, parent, specifier, conditions)
}

/// Whether one of `names`, each a way to name a module after `--require` or `--import`, is the
/// first module that Node.js preloads, so that no other code registered hooks before it. Only
/// for the main thread.
#[napi(namespace = "oxcNode")]
pub fn is_first_preload(env: Env, names: Vec<String>) -> bool {
    ::oxc_node::is_first_preload(env, names)
}

#[napi(namespace = "oxcNode")]
#[allow(clippy::type_complexity)]
pub fn load<'env>(
    url: String,
    context: LoadContext,
    next_load: Function<
        'env,
        FnArgs<(String, Option<LoadContext>)>,
        Either<LoadFnOutput, PromiseRaw<'env, LoadFnOutput>>,
    >,
    helper_module_name: Option<String>,
) -> Result<Either<LoadFnOutput, PromiseRaw<'env, LoadFnOutput>>> {
    ::oxc_node::load(url, context, next_load, helper_module_name)
}

/// The code that `load` returns for the ES module in the file of `url`. It reads the file, so the
/// source does not go through JavaScript. `null` if it cannot read the file.
#[napi(namespace = "oxcNode")]
pub fn load_module(
    env: Env,
    url: String,
    helper_module_name: Option<String>,
) -> Result<Option<String>> {
    ::oxc_node::load_module(env, url, helper_module_name)
}

#[napi(namespace = "oxcNode")]
pub struct OxcTransformer {
    inner: ::oxc_node::OxcTransformer,
}

#[napi(namespace = "oxcNode")]
impl OxcTransformer {
    #[napi(constructor)]
    pub fn new(cwd: Option<String>, helper_module_name: Option<String>) -> Self {
        Self { inner: ::oxc_node::OxcTransformer::new(cwd, helper_module_name) }
    }

    /// Compiles a file for the CommonJS loader. The source map leaves out the source where only
    /// Node.js reads the map.
    #[napi]
    pub fn transform_for_require(
        &self,
        env: Env,
        path: String,
        source: Either<String, &[u8]>,
    ) -> Result<RequireOutput> {
        self.inner.transform_for_require(env, path, source)
    }

    /// The code of `transformForRequire` for the file at `path`, with its source map appended. It
    /// reads the file, so the source does not go through JavaScript. `null` if it cannot read the
    /// file.
    #[napi]
    pub fn load_for_require(&self, env: Env, path: String) -> Result<Option<String>> {
        self.inner.load_for_require(env, path)
    }
}
