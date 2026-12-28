use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CommandResolution {
    Run(ResolvedCommand),
    Noop,
    InvalidArgument(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedCommand {
    pub(crate) program: String,
    pub(crate) args: Vec<String>,
    pub(crate) env: BTreeMap<String, String>,
    pub(crate) pre_run: Vec<PreRunAction>,
    /// Run from the npm workspace root instead of the caller's directory.
    pub(crate) from_npm_workspace_root: bool,
}

impl ResolvedCommand {
    pub(crate) fn new(program: impl Into<String>) -> Self {
        let program = program.into();
        let mut env = BTreeMap::new();
        if matches!(program.as_str(), "npm" | "npx") {
            // Include npm/npx fallbacks: Vite+ manages their versions too.
            env.insert("npm_config_update_notifier".to_string(), "false".to_string());
            // `npx --package=vite-plus vp ...` exports `npm_config_package`. If inherited,
            // `npm exec -- <spec>` runs `<spec>` as a bin of that package instead.
            env.insert("npm_config_package".to_string(), String::new());
        }
        Self { program, args: Vec::new(), env, pre_run: Vec::new(), from_npm_workspace_root: false }
    }
}

impl From<CommandBuilder> for CommandResolution {
    fn from(builder: CommandBuilder) -> Self {
        Self::Run(builder.build())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PreRunAction {
    CreateDir { path: String },
}

#[derive(Debug, Clone)]
pub(crate) struct CommandBuilder {
    command: ResolvedCommand,
}

impl CommandBuilder {
    pub(crate) fn new(program: impl Into<String>) -> Self {
        Self { command: ResolvedCommand::new(program) }
    }

    pub(crate) fn arg(&mut self, arg: impl ToString) -> &mut Self {
        self.command.args.push(arg.to_string());
        self
    }

    pub(crate) fn arg_if(&mut self, arg: &str, condition: bool) -> &mut Self {
        if condition {
            self.arg(arg);
        }
        self
    }

    pub(crate) fn option<T>(&mut self, flag: &str, value: Option<T>) -> &mut Self
    where
        T: ToString,
    {
        if let Some(value) = value {
            self.arg(flag);
            self.arg(value.to_string());
        }
        self
    }

    pub(crate) fn repeated<'a, T, I>(&mut self, flag: &str, values: I) -> &mut Self
    where
        T: ToString + 'a,
        I: IntoIterator<Item = &'a T>,
    {
        for value in values {
            self.arg(flag);
            self.arg(value.to_string());
        }
        self
    }

    pub(crate) fn extend<'a, T, I>(&mut self, values: I) -> &mut Self
    where
        T: ToString + 'a,
        I: IntoIterator<Item = &'a T>,
    {
        for value in values {
            self.arg(value.to_string());
        }
        self
    }

    pub(crate) fn create_dir(&mut self, path: impl ToString) -> &mut Self {
        self.command.pre_run.push(PreRunAction::CreateDir { path: path.to_string() });
        self
    }

    /// Runs npm from the workspace root when `-w` or `-r` selects the packages.
    ///
    /// In a workspace member, npm selects that member by default. `--include-workspace-root` only
    /// adds the root to it, and `--workspaces` doesn't widen it.
    pub(crate) fn npm_workspace_scope(&mut self, root_or_recursive: bool) -> &mut Self {
        self.command.from_npm_workspace_root = root_or_recursive;
        self
    }

    pub(crate) fn build(mut self) -> ResolvedCommand {
        // An explicit `--workspace`, from `--filter` or forwarded to npm, replaces the default
        // selection and can be a relative path, so stay in the caller's directory.
        if self
            .command
            .args
            .iter()
            .take_while(|arg| *arg != "--")
            .any(|arg| arg == "-w" || arg == "--workspace" || arg.starts_with("--workspace="))
        {
            self.command.from_npm_workspace_root = false;
        }
        self.command
    }
}
