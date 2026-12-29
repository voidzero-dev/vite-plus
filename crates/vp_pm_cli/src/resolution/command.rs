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
    /// Pass the npm workspace root as `--prefix` when run from another directory.
    pub(crate) npm_workspace_prefix: bool,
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
        Self { program, args: Vec::new(), env, pre_run: Vec::new(), npm_workspace_prefix: false }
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

    /// Stops npm from selecting the current workspace member when `-w` or `-r` selects the packages.
    ///
    /// `--include-workspace-root` only adds the root to that member, and `--workspaces` doesn't
    /// widen it. An explicit `--workspace` already replaces it.
    pub(crate) fn npm_workspace_prefix(&mut self, condition: bool) -> &mut Self {
        self.command.npm_workspace_prefix = condition;
        self
    }

    pub(crate) fn build(self) -> ResolvedCommand {
        self.command
    }
}
