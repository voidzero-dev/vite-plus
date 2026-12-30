use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    io::ErrorKind,
    ops::Range,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use ast_grep_config::RuleConfig;
use ast_grep_core::{Doc, Node};
use ast_grep_language::{LanguageExt, SupportLang};
use rayon::{iter::Either, prelude::*};
use regex::Regex;
use vp_error::Error;

use crate::{
    ImportRuleConfig, ast_grep,
    file_walker::{self, ImportingFile, ImportingFiles},
    import_merge, pack_config,
    vite_config::has_config_key,
};

/// ast-grep rules for rewriting vite imports and declare module statements
///
/// This rewrites:
/// - `import { ... } from 'vite'` → `import { ... } from 'vite-plus'`
/// - `import { ... } from 'vite/{name}'` → `import { ... } from 'vite-plus/{name}'`
/// - `require('vite')` → `require('vite-plus')`
/// - `require('vite/{name}')` → `require('vite-plus/{name}')`
/// - `declare module 'vite' { ... }` → `declare module 'vite-plus' { ... }`
/// - `declare module 'vite/{name}' { ... }` → `declare module 'vite-plus/{name}' { ... }`
///
/// The `require(...)` sibling rules constrain themselves to a literal `require`
/// callee so unrelated calls like `my_require('vite')` or `require.cache['vite']`
/// are NOT touched. The `*-dynamic-import` sibling rules match dynamic
/// `import('vite')` calls (and TS type-position `typeof import('vite')`) by
/// pinning the call_expression's `function` field to the `import` token kind,
/// which excludes ordinary identifier calls. Together with the upstream
/// `import_statement` rule (covering ES `import { ... } from 'vite'`), this
/// gives full coverage of static imports/exports, dynamic imports, and
/// CommonJS requires.
const REWRITE_VITE_RULES: &str = r#"---
id: rewrite-vite-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vite['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite
      by: "vite-plus"
fix: $NEW_IMPORT
---
id: rewrite-vite-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vite['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite
      by: "vite-plus"
fix: $NEW_IMPORT
---
id: rewrite-vite-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vite['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite
      by: "vite-plus"
fix: $NEW_IMPORT
---
id: rewrite-vite-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vite['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite
      by: "vite-plus"
fix: $NEW_IMPORT
---
id: rewrite-vite-subpath-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vite/.+['"]$
  not:
    regex: ^['"]vite/rolldown(/.*)?['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite/
      by: "vite-plus/"
fix: $NEW_IMPORT
---
id: rewrite-vite-subpath-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vite/.+['"]$
  not:
    regex: ^['"]vite/rolldown(/.*)?['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite/
      by: "vite-plus/"
fix: $NEW_IMPORT
---
id: rewrite-vite-subpath-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vite/.+['"]$
  not:
    regex: ^['"]vite/rolldown(/.*)?['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite/
      by: "vite-plus/"
fix: $NEW_IMPORT
---
id: rewrite-vite-subpath-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vite/.+['"]$
  not:
    regex: ^['"]vite/rolldown(/.*)?['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite/
      by: "vite-plus/"
fix: $NEW_IMPORT
---
id: rewrite-declare-module-vite
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['\"]vite['\"]$
  inside:
    kind: module
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite
      by: "vite-plus"
fix: $NEW_IMPORT
---
id: rewrite-declare-module-vite-subpath
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['\"]vite/.+['\"]$
  not:
    regex: ^['"]vite/rolldown(/.*)?['"]$
  inside:
    kind: module
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vite/
      by: "vite-plus/"
fix: $NEW_IMPORT
"#;

/// ast-grep rules for rewriting vitest imports.
///
/// This rewrites (the canonical mapping shared with the `oxlint-plugin.ts`
/// `rewriteVitePlusImportSpecifier` autofix; both implementations MUST stay
/// in sync and only produce targets that exist in the `vite-plus` package
/// `exports` map, otherwise Node fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`):
/// - `import { ... } from 'vitest'` → `import { ... } from 'vite-plus/test'`
/// - `import { ... } from 'vitest/config'` → `import { ... } from 'vite-plus'`
/// - `import { ... } from 'vitest/{name}'` → `import { ... } from 'vite-plus/test/{name}'`
/// - `import { ... } from '@vitest/browser'` → `import { ... } from 'vite-plus/test/browser'`
/// - `import { ... } from '@vitest/browser/context'` → `import { ... } from 'vite-plus/test/browser/context'`
/// - `import { ... } from '@vitest/browser/client'` → `import { ... } from 'vite-plus/test/client'`
/// - `import { ... } from '@vitest/browser/locators'` → `import { ... } from 'vite-plus/test/locators'`
/// - `import { ... } from '@vitest/browser/matchers'` → `import { ... } from 'vite-plus/test/matchers'`
/// - `import { ... } from '@vitest/browser/utils'` → `import { ... } from 'vite-plus/test/utils'`
///
///   Note: `vite-plus` only exports `./test/browser/context` under the nested
///   `browser/` path; `client`, `locators`, `matchers` and `utils` are exposed
///   at the bare `./test/{name}` surface, so the `/browser/` segment is stripped.
/// - `import { ... } from '@vitest/browser-playwright'` → `import { ... } from 'vite-plus/test/browser-playwright'`
/// - `import { ... } from '@vitest/browser-playwright/context'` → `import { ... } from 'vite-plus/test/browser/context'`
/// - `import { ... } from '@vitest/browser-playwright/provider'` → `import { ... } from 'vite-plus/test/browser/providers/playwright'`
/// - `import { ... } from '@vitest/browser-preview'` → `import { ... } from 'vite-plus/test/browser-preview'`
/// - `import { ... } from '@vitest/browser-preview/context'` → `import { ... } from 'vite-plus/test/browser/context'`
/// - `import { ... } from '@vitest/browser-preview/provider'` → `import { ... } from 'vite-plus/test/browser/providers/preview'`
/// - `import { ... } from '@vitest/browser-webdriverio'` → `import { ... } from 'vite-plus/test/browser-webdriverio'`
/// - `import { ... } from '@vitest/browser-webdriverio/context'` → `import { ... } from 'vite-plus/test/browser/context'`
/// - `import { ... } from '@vitest/browser-webdriverio/provider'` → `import { ... } from 'vite-plus/test/browser/providers/webdriverio'`
///
/// `move_vitest_declarations` moves the module declarations with these imports.
///
/// `vitest/package.json` is intentionally NOT rewritten. It is a
/// metadata-access pattern (typically used to read the vitest version) and
/// `vite-plus`'s generated exports map deliberately does not expose
/// `./test/package.json` (see `syncTestPackageExports()` in
/// `packages/cli/build.ts`, which skips the upstream `./package.json`
/// export). Rewriting it would yield `vite-plus/test/package.json`, which
/// fails at runtime with `ERR_PACKAGE_PATH_NOT_EXPORTED`. The original
/// specifier still resolves through the transitively-installed `vitest`
/// dependency.
const REWRITE_VITEST_CONFIG_RULES: &str = r#"---
id: rewrite-vitest-config-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest/config['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest/config
      by: "vite-plus"
fix: $NEW_IMPORT
---
id: rewrite-vitest-config-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest/config['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest/config
      by: "vite-plus"
fix: $NEW_IMPORT
---
id: rewrite-vitest-config-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest/config['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest/config
      by: "vite-plus"
fix: $NEW_IMPORT
---
id: rewrite-vitest-config-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest/config['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest/config
      by: "vite-plus"
fix: $NEW_IMPORT
"#;

// The dependency scan uses these same four import contexts for upstream packages.
const REWRITE_BARE_VITEST_RULES: &str = r#"---
id: rewrite-vitest-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest
      by: "vite-plus/test"
fix: $NEW_IMPORT
---
id: rewrite-vitest-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest
      by: "vite-plus/test"
fix: $NEW_IMPORT
---
id: rewrite-vitest-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest
      by: "vite-plus/test"
fix: $NEW_IMPORT
---
id: rewrite-vitest-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest
      by: "vite-plus/test"
fix: $NEW_IMPORT
"#;

const REWRITE_VITEST_BROWSER_AND_SUBPATH_RULES: &str = r#"---
id: rewrite-vitest-browser-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser"
      by: "vite-plus/test/browser"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser"
      by: "vite-plus/test/browser"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser"
      by: "vite-plus/test/browser"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser"
      by: "vite-plus/test/browser"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-context-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser/context['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-context-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser/context['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-context-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser/context['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-context-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser/context['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-flat-subpath-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser/(client|locators|matchers|utils)['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser/"
      by: "vite-plus/test/"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-flat-subpath-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser/(client|locators|matchers|utils)['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser/"
      by: "vite-plus/test/"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-flat-subpath-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser/(client|locators|matchers|utils)['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser/"
      by: "vite-plus/test/"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-flat-subpath-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser/(client|locators|matchers|utils)['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser/"
      by: "vite-plus/test/"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright"
      by: "vite-plus/test/browser-playwright"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright"
      by: "vite-plus/test/browser-playwright"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright"
      by: "vite-plus/test/browser-playwright"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright"
      by: "vite-plus/test/browser-playwright"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-context-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright/context['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-context-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright/context['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-context-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright/context['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-context-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright/context['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-provider-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright/provider['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright/provider"
      by: "vite-plus/test/browser/providers/playwright"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-provider-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright/provider['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright/provider"
      by: "vite-plus/test/browser/providers/playwright"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-provider-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright/provider['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright/provider"
      by: "vite-plus/test/browser/providers/playwright"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-playwright-provider-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-playwright/provider['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-playwright/provider"
      by: "vite-plus/test/browser/providers/playwright"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview"
      by: "vite-plus/test/browser-preview"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview"
      by: "vite-plus/test/browser-preview"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview"
      by: "vite-plus/test/browser-preview"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview"
      by: "vite-plus/test/browser-preview"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-context-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview/context['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-context-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview/context['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-context-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview/context['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-context-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview/context['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview/context"
      by: "vite-plus/test/browser/context"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-provider-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview/provider['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview/provider"
      by: "vite-plus/test/browser/providers/preview"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-provider-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview/provider['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview/provider"
      by: "vite-plus/test/browser/providers/preview"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-provider-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview/provider['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview/provider"
      by: "vite-plus/test/browser/providers/preview"
fix: $NEW_IMPORT
---
id: rewrite-vitest-browser-preview-provider-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@vitest/browser-preview/provider['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@vitest/browser-preview/provider"
      by: "vite-plus/test/browser/providers/preview"
fix: $NEW_IMPORT
---
id: rewrite-vitest-subpath-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest/.+['"]$
  not:
    regex: ^['"]vitest/(package\.json|config)['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest/
      by: "vite-plus/test/"
fix: $NEW_IMPORT
---
id: rewrite-vitest-subpath-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest/.+['"]$
  not:
    regex: ^['"]vitest/(package\.json|config)['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest/
      by: "vite-plus/test/"
fix: $NEW_IMPORT
---
id: rewrite-vitest-subpath-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest/.+['"]$
  not:
    regex: ^['"]vitest/(package\.json|config)['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest/
      by: "vite-plus/test/"
fix: $NEW_IMPORT
---
id: rewrite-vitest-subpath-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]vitest/.+['"]$
  not:
    regex: ^['"]vitest/(package\.json|config)['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: vitest/
      by: "vite-plus/test/"
fix: $NEW_IMPORT
"#;

/// ast-grep rules for rewriting tsdown imports and declare module statements
///
/// This rewrites:
/// - `import { ... } from 'tsdown'` → `import { ... } from 'vite-plus/pack'`
/// - `import { ... } from 'tsdown/config'` → `import { ... } from 'vite-plus/pack'`
/// - `declare module 'tsdown' { ... }` → `declare module 'vite-plus/pack' { ... }`
const REWRITE_TSDOWN_RULES: &str = r#"---
id: rewrite-tsdown-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown(/config)?['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown(/config)?
      by: "vite-plus/pack"
fix: $NEW_IMPORT
---
id: rewrite-tsdown-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown(/config)?['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown(/config)?
      by: "vite-plus/pack"
fix: $NEW_IMPORT
---
id: rewrite-tsdown-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown(/config)?['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown(/config)?
      by: "vite-plus/pack"
fix: $NEW_IMPORT
---
id: rewrite-tsdown-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown(/config)?['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown(/config)?
      by: "vite-plus/pack"
fix: $NEW_IMPORT
---
id: rewrite-declare-module-tsdown
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown(/config)?['"]$
  inside:
    kind: module
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown(/config)?
      by: "vite-plus/pack"
fix: $NEW_IMPORT
---
id: rewrite-tsdown-client-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown/client['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown/client
      by: "vite-plus/pack/client"
fix: $NEW_IMPORT
---
id: rewrite-tsdown-client-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown/client['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown/client
      by: "vite-plus/pack/client"
fix: $NEW_IMPORT
---
id: rewrite-tsdown-client-require
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown/client['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        regex: ^require$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown/client
      by: "vite-plus/pack/client"
fix: $NEW_IMPORT
---
id: rewrite-tsdown-client-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown/client['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown/client
      by: "vite-plus/pack/client"
fix: $NEW_IMPORT
---
id: rewrite-declare-module-tsdown-client
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]tsdown/client['"]$
  inside:
    kind: module
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: tsdown/client
      by: "vite-plus/pack/client"
fix: $NEW_IMPORT
"#;

/// ast-grep rules for rewriting bare oxfmt package specifiers.
/// `vite-plus/fmt` re-exports only `format` and the types, so imports of the
/// other values, namespace and default imports, and `export *` keep `oxfmt`.
const REWRITE_OXFMT_RULES: &str = r#"---
id: rewrite-oxfmt-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]oxfmt['"]$
  inside:
    kind: import_statement
    all:
      - has:
          kind: import_specifier
          stopBy: end
      - not:
          has:
            kind: import_specifier
            stopBy: end
            has:
              field: name
              regex: ^['"]?(defineConfig|jsTextToDoc)['"]?$
      - not:
          has:
            kind: namespace_import
            stopBy: end
      - not:
          has:
            kind: import_clause
            has:
              kind: identifier
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: oxfmt
      by: "vite-plus/fmt"
fix: $NEW_IMPORT
---
id: rewrite-oxfmt-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]oxfmt['"]$
  inside:
    kind: export_statement
    field: source
    all:
      - has:
          kind: export_specifier
          stopBy: end
      - not:
          has:
            kind: export_specifier
            stopBy: end
            has:
              field: name
              regex: ^['"]?(defineConfig|jsTextToDoc)['"]?$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: oxfmt
      by: "vite-plus/fmt"
fix: $NEW_IMPORT
"#;

/// ast-grep rules for rewriting Oxlint JS-plugin authoring imports.
///
/// - `@oxlint/plugins` → `vite-plus/lint/plugins`
/// - `oxlint/plugins-dev` → `vite-plus/lint/plugins-dev`
/// - Named plugin API imports/exports from `oxlint` → `vite-plus/lint/plugins`
///
/// Keep the mapping and config-name denylist in sync with `oxlint-plugin.ts`.
/// The shims use the bundled linter's API and resolve under strict pnpm layouts.
///
/// Bare `oxlint` also exposes config APIs. Rewrite a statement only when all
/// bindings are named and outside that config surface. Leave mixed, default,
/// namespace, side-effect, export-all, and dynamic-import forms unchanged.
///
/// The other two specifiers expose only plugin APIs, so their import, export,
/// dynamic-import, and import-type forms all rewrite. Preserve require calls
/// and module augmentations; cleanup retains any remaining `@oxlint/plugins` use.
/// Published plugins are exempt because consumers may not have Vite+; see
/// `SkipPackages::skip_oxlint`.
const REWRITE_OXLINT_PLUGIN_RULES: &str = r#"---
id: rewrite-oxlint-plugins-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@oxlint/plugins['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@oxlint/plugins"
      by: "vite-plus/lint/plugins"
fix: $NEW_IMPORT
---
id: rewrite-oxlint-plugins-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@oxlint/plugins['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@oxlint/plugins"
      by: "vite-plus/lint/plugins"
fix: $NEW_IMPORT
---
id: rewrite-oxlint-plugins-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]@oxlint/plugins['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: "@oxlint/plugins"
      by: "vite-plus/lint/plugins"
fix: $NEW_IMPORT
---
id: rewrite-oxlint-plugins-dev-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]oxlint/plugins-dev['"]$
  inside:
    kind: import_statement
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: oxlint/plugins-dev
      by: "vite-plus/lint/plugins-dev"
fix: $NEW_IMPORT
---
id: rewrite-oxlint-plugins-dev-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]oxlint/plugins-dev['"]$
  inside:
    kind: export_statement
    field: source
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: oxlint/plugins-dev
      by: "vite-plus/lint/plugins-dev"
fix: $NEW_IMPORT
---
id: rewrite-oxlint-plugins-dev-dynamic-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]oxlint/plugins-dev['"]$
  inside:
    kind: arguments
    inside:
      kind: call_expression
      has:
        field: function
        kind: import
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: oxlint/plugins-dev
      by: "vite-plus/lint/plugins-dev"
fix: $NEW_IMPORT
---
id: rewrite-oxlint-plugin-api-export
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]oxlint['"]$
  inside:
    kind: export_statement
    field: source
    all:
      - has:
          kind: export_specifier
          stopBy: end
      - not:
          has:
            kind: export_specifier
            stopBy: end
            has:
              field: name
              regex: ^['"]?(defineConfig|AllowWarnDeny|DummyRule|DummyRuleMap|ExternalPluginEntry|ExternalPluginsConfig|OxlintConfig|OxlintEnv|OxlintGlobals|OxlintOverride|RuleCategories)['"]?$
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: oxlint
      by: "vite-plus/lint/plugins"
fix: $NEW_IMPORT
---
id: rewrite-oxlint-plugin-api-import
language: TypeScript
rule:
  pattern: $STR
  kind: string
  regex: ^['"]oxlint['"]$
  inside:
    kind: import_statement
    all:
      - has:
          kind: import_specifier
          stopBy: end
      - not:
          has:
            kind: import_specifier
            stopBy: end
            has:
              field: name
              regex: ^['"]?(defineConfig|AllowWarnDeny|DummyRule|DummyRuleMap|ExternalPluginEntry|ExternalPluginsConfig|OxlintConfig|OxlintEnv|OxlintGlobals|OxlintOverride|RuleCategories)['"]?$
      - not:
          has:
            kind: namespace_import
            stopBy: end
      - not:
          has:
            kind: import_clause
            has:
              kind: identifier
transform:
  NEW_IMPORT:
    replace:
      source: $STR
      replace: oxlint
      by: "vite-plus/lint/plugins"
fix: $NEW_IMPORT
"#;

static PARSED_VITE_RULES: LazyLock<Vec<RuleConfig<SupportLang>>> = LazyLock::new(|| {
    ast_grep::load_rules(REWRITE_VITE_RULES).expect("failed to parse vite rewrite rules")
});

static PARSED_VITEST_RULES: LazyLock<Vec<RuleConfig<SupportLang>>> = LazyLock::new(|| {
    ast_grep::load_rules(&vitest_rewrite_rules()).expect("failed to parse vitest rewrite rules")
});

static VITEST_V5_ENTRY_POINTS: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../packages/cli/src/vitest-v5-entry-points.json"))
        .expect("invalid Vitest entry-point map")
});

static VITE_PLUS_TEST_SUBPATHS: LazyLock<Vec<String>> = LazyLock::new(|| {
    let pkg: serde_json::Value =
        serde_json::from_str(include_str!("../../../packages/cli/package.json"))
            .expect("invalid vite-plus manifest");
    pkg["exports"]
        .as_object()
        .expect("missing vite-plus exports")
        .keys()
        .filter_map(|key| key.strip_prefix("./test/").map(str::to_owned))
        .collect()
});

fn vitest_rewrite_rules() -> String {
    let allowed = VITE_PLUS_TEST_SUBPATHS
        .iter()
        .map(|name| regex::escape(name))
        .collect::<Vec<_>>()
        .join("|");
    let browser_and_subpaths = REWRITE_VITEST_BROWSER_AND_SUBPATH_RULES.replace(
        r#"regex: ^['"]vitest/.+['"]$"#,
        &format!(r#"regex: ^['"]vitest/({allowed})['"]$"#),
    );
    // Exact public replacements run before the generic subpath rules. Each
    // generated rule retains the same AST context and Nuxt skip classification.
    let template = REWRITE_VITEST_BROWSER_AND_SUBPATH_RULES
        .split("---\nid: rewrite-vitest-subpath-import")
        .nth(1)
        .expect("missing subpath rule template");
    let template = format!("---\nid: rewrite-vitest-subpath-import{template}");
    let mut rules = String::new();
    let mut entries = VITEST_V5_ENTRY_POINTS.iter().collect::<Vec<_>>();
    entries.sort_by_key(|(source, _)| *source);
    for (source, target) in entries {
        rules.push_str(
            &template
                .replace(
                    "rewrite-vitest-subpath-",
                    &format!(
                        "{}{}-",
                        if source.starts_with("vitest/") {
                            "rewrite-vitest-subpath-"
                        } else {
                            "rewrite-legacy-test-entry-"
                        },
                        source.replace('/', "-")
                    ),
                )
                .replace(
                    r#"regex: ^['"]vitest/.+['"]$"#,
                    &format!(r#"regex: ^['"]{}['"]$"#, regex::escape(source)),
                )
                .replace("replace: vitest/", &format!("replace: \"{source}\""))
                .replace("by: \"vite-plus/test/\"", &format!("by: \"{target}\"")),
        );
        rules.push('\n');
    }
    rules.push_str(REWRITE_VITEST_CONFIG_RULES);
    rules.push_str(REWRITE_BARE_VITEST_RULES);
    rules.push_str(&browser_and_subpaths);
    with_import_require(&rules)
}

/// Lets the import rules also match `import V = require('vitest')` and its type-only form.
fn with_import_require(rules: &str) -> String {
    rules.replace(
        "\n    kind: import_statement\n",
        "\n    any: [{ kind: import_statement }, { kind: import_require_clause }]\n",
    )
}

const BARE_VITEST_RULE_IDS: [&str; 4] = [
    "rewrite-vitest-import",
    "rewrite-vitest-export",
    "rewrite-vitest-require",
    "rewrite-vitest-dynamic-import",
];

fn is_bare_vitest_rule(rule: &RuleConfig<SupportLang>) -> bool {
    BARE_VITEST_RULE_IDS.contains(&rule.id.as_str())
}

fn is_unscoped_vitest_rule(rule: &RuleConfig<SupportLang>) -> bool {
    is_bare_vitest_rule(rule)
        || rule.id.starts_with("rewrite-vitest-config-")
        || rule.id.starts_with("rewrite-vitest-subpath-")
}

/// Live entries of the bundled browser packages, by the package that owns them.
/// A kept package keeps these imports. Removed provider subpaths and the
/// types-only `@vitest/browser-preview/context` still migrate.
const LIVE_VITEST_BROWSER_ENTRIES: [(&str, &str); 7] = [
    ("@vitest/browser", "@vitest/browser"),
    ("@vitest/browser/context", "@vitest/browser"),
    ("@vitest/browser/client", "@vitest/browser"),
    ("@vitest/browser/locators", "@vitest/browser"),
    ("@vitest/browser/matchers", "@vitest/browser"),
    ("@vitest/browser/utils", "@vitest/browser"),
    ("@vitest/browser-preview", "@vitest/browser-preview"),
];

/// The bundled browser package that owns the live entries a Vitest rewrite rule matches.
fn vitest_browser_rule_package(rule: &RuleConfig<SupportLang>) -> Option<&'static str> {
    let entry = rule.id.strip_prefix("rewrite-vitest-")?;
    let entry = ["-dynamic-import", "-import", "-export", "-require"]
        .into_iter()
        .find_map(|suffix| entry.strip_suffix(suffix))?;
    match entry {
        "browser" | "browser-context" | "browser-flat-subpath" => Some("@vitest/browser"),
        "browser-preview" => Some("@vitest/browser-preview"),
        _ => None,
    }
}

const JAVASCRIPT_EXTENSIONS: [&str; 4] = [".js", ".jsx", ".mjs", ".cjs"];

fn is_javascript(file_name: Option<&str>) -> bool {
    file_name.is_some_and(|name| JAVASCRIPT_EXTENSIONS.iter().any(|ext| name.ends_with(ext)))
}

/// Only the TSX grammar parses JSX, and the TypeScript grammar can lose the code after it.
/// JavaScript files can contain JSX too.
fn source_language(file_name: Option<&str>) -> SupportLang {
    if is_javascript(file_name) || file_name.is_some_and(|name| name.ends_with(".tsx")) {
        SupportLang::Tsx
    } else {
        SupportLang::TypeScript
    }
}

/// The module names in `declare module '...'`.
fn declared_modules<'tree, D: Doc>(root: &Node<'tree, D>) -> impl Iterator<Item = Node<'tree, D>> {
    root.dfs()
        .filter(|node| node.kind() == "module")
        .filter_map(|node| node.field("name"))
        .filter(|name| name.kind() == "string")
}

/// The modules that `vite-plus/test*` re-exports with `export *`.
const MOVED_VITEST_DECLARATIONS: [&str; 3] = ["vitest", "vitest/node", "vitest/browser"];

/// Moves `declare module 'vitest'`, `'vitest/node'`, and `'vitest/browser'` to the
/// `vite-plus/test*` entry that re-exports the module. The imports must be rewritten first.
///
/// `vite-plus/test` resolves to the `vitest` that Vite+ installs. A package can have
/// another copy of the same version, because pnpm installs one for each set of peers. A
/// declaration that stays on `vitest` then adds its types to a copy that the rewritten
/// imports do not use. `declare module` accepts the new name because TypeScript merges a
/// declaration into the symbols that a module re-exports with `export *`.
///
/// TypeScript applies such a declaration only when another import loads the module, and a
/// program can use the test globals alone. So a file that declares a module without
/// importing it also gets a type import.
///
/// These declarations stay:
/// - `@vitest/browser*`, which names packages that the project installs itself.
/// - In a file without imports or exports. If TypeScript treats it as a script, the
///   declaration replaces the whole module, and an added import would make its global types
///   local. `matchesRetainedVitestModule` in `migrator/source-scan.ts` keeps `vitest` for it.
fn move_vitest_declarations(content: &str, file_name: Option<&str>) -> Option<String> {
    let parsed = source_language(file_name).ast_grep(content);
    let root = parsed.root();
    let names: Vec<_> = declared_modules(&root)
        .filter(|name| MOVED_VITEST_DECLARATIONS.contains(&name.text().trim_matches(['\'', '"'])))
        .collect();
    let statements: Vec<_> = root
        .children()
        .filter(|node| matches!(node.kind().as_ref(), "import_statement" | "export_statement"))
        .collect();
    if names.is_empty() || statements.is_empty() {
        return None;
    }

    let mut edits: Vec<(Range<usize>, String)> = Vec::new();
    let mut loaded: BTreeSet<String> = statements
        .iter()
        .filter_map(|node| node.field("source"))
        .map(|source| source.text().trim_matches(['\'', '"']).to_owned())
        .collect();
    let last_import = statements.iter().rfind(|node| node.kind() == "import_statement");
    let semicolon =
        if last_import.unwrap_or(&statements[0]).text().ends_with(';') { ";" } else { "" };
    let mut imports = Vec::new();
    for name in names {
        let target = name.text().replacen("vitest", "vite-plus/test", 1);
        if loaded.insert(target.trim_matches(['\'', '"']).to_owned()) {
            imports.push(format!("import type {{}} from {target}{semicolon}"));
        }
        edits.push((name.range(), target));
    }
    if !imports.is_empty() {
        let line_ending = if content.contains("\r\n") { "\r\n" } else { "\n" };
        let imports = imports.join(line_ending);
        edits.push(match last_import {
            Some(node) => (node.range().end..node.range().end, format!("{line_ending}{imports}")),
            None => {
                // Keep a comment such as `eslint-disable-next-line` directly above its line.
                let first = root.children().find(|node| match node.kind().as_ref() {
                    "hash_bang_line" => false,
                    "comment" => ["-next-line", "@ts-expect-error", "@ts-ignore"]
                        .iter()
                        .any(|directive| node.text().contains(directive)),
                    _ => true,
                });
                let start = first.map_or(0, |node| node.range().start);
                (start..start, format!("{imports}{line_ending}{line_ending}"))
            }
        });
    }
    edits.sort_by_key(|(range, _)| range.start);
    let mut moved = content.to_owned();
    for (range, text) in edits.into_iter().rev() {
        moved.replace_range(range, &text);
    }
    Some(moved)
}

/// The module in `import('vitest').TestContext` or `@import { TestContext } from 'vitest'`.
static RE_JSDOC_IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:\bimport\s*\(\s*|@import\b[^'"]*\bfrom\s+)('[^'\r\n]+'|"[^"\r\n]+")"#).unwrap()
});

/// The module names, with their quotes, that the JSDoc comments of a JavaScript file take types
/// from. TypeScript ignores these types in other files.
fn jsdoc_modules(content: &str, file_name: Option<&str>) -> Vec<Range<usize>> {
    if !is_javascript(file_name) || !RE_JSDOC_IMPORT.is_match(content) {
        return Vec::new();
    }
    let parsed = source_language(file_name).ast_grep(content);
    let mut modules = Vec::new();
    for comment in parsed.root().dfs().filter(|node| node.kind() == "comment") {
        let (start, text) = (comment.range().start, comment.text());
        if text.starts_with("/**") {
            modules.extend(RE_JSDOC_IMPORT.captures_iter(&text).map(|captures| {
                let module = captures.get(1).expect("the pattern has one group").range();
                start + module.start..start + module.end
            }));
        }
    }
    modules
}

/// Rewrites the types in JSDoc comments like the same `import()` in code.
fn rewrite_jsdoc_imports<'a>(
    content: &str,
    file_name: Option<&str>,
    rules: impl IntoIterator<Item = &'a RuleConfig<SupportLang>> + Clone,
) -> String {
    let mut rewritten = content.to_owned();
    for module in jsdoc_modules(content, file_name).into_iter().rev() {
        let import = format!("import({})", &content[module.clone()]);
        let import = ast_grep::apply_loaded_rules(&import, rules.clone());
        rewritten.replace_range(module, &import["import(".len()..import.len() - 1]);
    }
    rewritten
}

fn has_unscoped_vitest_import(content: &str) -> bool {
    let parsed = SupportLang::TypeScript.ast_grep(content);
    let root = parsed.root();
    PARSED_VITEST_RULES
        .iter()
        .any(|rule| is_unscoped_vitest_rule(rule) && root.find(&rule.matcher).is_some())
}

const RETAINED_VITEST_DEPENDENCIES: [&str; 3] =
    ["vitest", "@vitest/browser", "@vitest/browser-preview"];

// Reuse the import, re-export, require, and dynamic/type-import contexts from
// the bare Vitest rewrite. A preserved subpath needs its package regardless of
// whether Vite+ exports a corresponding shim for that particular entry point.
static RETAINED_VITEST_IMPORT_RULES: LazyLock<Vec<RuleConfig<SupportLang>>> =
    LazyLock::new(|| load_reference_rules(&RETAINED_VITEST_DEPENDENCIES));

/// The modules whose types `declare module 'vitest'` can extend, before and after the rewrite.
static TEST_API_REFERENCE_RULES: LazyLock<Vec<RuleConfig<SupportLang>>> =
    LazyLock::new(|| load_reference_rules(&["vitest", "vite-plus/test"]));

/// Rules that find each reference to one of these packages or a subpath.
fn load_reference_rules(packages: &[&str]) -> Vec<RuleConfig<SupportLang>> {
    let rules = REWRITE_BARE_VITEST_RULES.replace(
        r#"regex: ^['"]vitest['"]$"#,
        &format!(r#"regex: ^['"](?:{})(?:/[^'"]+)?['"]$"#, packages.join("|")),
    );
    ast_grep::load_rules(&with_import_require(&rules))
        .expect("failed to parse Vitest dependency import rules")
}

static PARSED_VITEST_RULES_WITHOUT_UNSCOPED: LazyLock<Vec<RuleConfig<SupportLang>>> =
    LazyLock::new(|| {
        ast_grep::load_rules(&vitest_rewrite_rules())
            .expect("failed to parse vitest rewrite rules")
            .into_iter()
            .filter(|rule| !is_unscoped_vitest_rule(rule))
            .collect()
    });

static PARSED_TSDOWN_RULES: LazyLock<Vec<RuleConfig<SupportLang>>> = LazyLock::new(|| {
    ast_grep::load_rules(REWRITE_TSDOWN_RULES).expect("failed to parse tsdown rewrite rules")
});

static PARSED_OXFMT_RULES: LazyLock<Vec<RuleConfig<SupportLang>>> = LazyLock::new(|| {
    ast_grep::load_rules(REWRITE_OXFMT_RULES).expect("failed to parse oxfmt rewrite rules")
});

static PARSED_OXLINT_PLUGIN_RULES: LazyLock<Vec<RuleConfig<SupportLang>>> = LazyLock::new(|| {
    ast_grep::load_rules(REWRITE_OXLINT_PLUGIN_RULES)
        .expect("failed to parse oxlint plugin rewrite rules")
});

/// A module reference to `oxlint` or `oxfmt`, with or without a subpath. It also matches the
/// forms that no rule rewrites, such as `require.resolve('oxlint')` and JSDoc `import('oxlint')`.
/// A match in other text only keeps a dependency that the project already declares.
static RE_OXC_REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?s)(?:\b(?:from|import|require|resolve|module)|\btypes\s*=)\s*\(?\s*(?:/\*.*?\*/\s*)*['"`](oxlint|oxfmt)(?:/[^'"`]*)?['"`]"#,
    )
    .unwrap()
});

// Regex patterns for rewriting `/// <reference types="..." />` directives.
// These cannot be handled by ast-grep because triple-slash references are parsed as comments.

/// `vitest/config` → `vite-plus` (special case, must be applied before generic vitest subpath)
static RE_REF_VITEST_CONFIG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(\s*///\s*<reference\s+types\s*=\s*["'])vitest/config(["']\s*/>)"#).unwrap()
});

/// bare `vitest` → `vite-plus/test`
static RE_REF_VITEST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(\s*///\s*<reference\s+types\s*=\s*["'])vitest(["']\s*/>)"#).unwrap()
});

/// `vitest/{subpath}` → `vite-plus/test/{subpath}`
static RE_REF_VITEST_SUBPATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(\s*///\s*<reference\s+types\s*=\s*["'])vitest/(.+?)(["']\s*/>)"#).unwrap()
});

// Exact legacy entry points also include removed Vite+ provider exports.
static RE_REF_TEST_ENTRY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(\s*///\s*<reference\s+types\s*=\s*["'])([^"']+)(["']\s*/>)"#).unwrap()
});

/// `@vitest/browser[/{subpath}]` references that map onto the *nested*
/// `vite-plus/test/browser[/{subpath}]` surface (a plain `@vitest/` → `vite-plus/test/`
/// swap is correct here):
///   - `@vitest/browser` → `vite-plus/test/browser`
///   - `@vitest/browser/context` → `vite-plus/test/browser/context`
///   - `@vitest/browser/providers/{name}` → `vite-plus/test/browser/providers/{name}`
static RE_REF_VITEST_SCOPED_BROWSER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^(\s*///\s*<reference\s+types\s*=\s*["'])@vitest/(browser(?:/(?:context|providers/.+?))?)(["']\s*/>)"#,
    )
    .unwrap()
});

/// `@vitest/browser/{client,locators,matchers,utils}` references. `vite-plus` only
/// exposes these four at the *bare* `./test/{name}` surface (NOT under `./test/browser/`),
/// so the `/browser/` segment is stripped: `@vitest/browser/{name}` → `vite-plus/test/{name}`.
static RE_REF_VITEST_SCOPED_BROWSER_FLAT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^(\s*///\s*<reference\s+types\s*=\s*["'])@vitest/browser/(client|locators|matchers|utils)(["']\s*/>)"#,
    )
    .unwrap()
});

/// `@vitest/browser-{provider}` (exact, no subpath) →
/// `vite-plus/test/browser-{provider}` — a plain `@vitest/` → `vite-plus/test/` swap.
static RE_REF_VITEST_SCOPED_PROVIDER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^(\s*///\s*<reference\s+types\s*=\s*["'])@vitest/(browser-playwright|browser-preview)(["']\s*/>)"#,
    )
    .unwrap()
});

/// `@vitest/browser-{provider}/context` references. `vite-plus` projects every
/// provider's `context` onto the shared `./test/browser/context` export, so the
/// provider segment is dropped: → `vite-plus/test/browser/context`.
static RE_REF_VITEST_SCOPED_PROVIDER_CONTEXT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^(\s*///\s*<reference\s+types\s*=\s*["'])@vitest/browser-(playwright|preview)/context(["']\s*/>)"#,
    )
    .unwrap()
});

/// `@vitest/browser-{provider}/provider` references. `vite-plus` exposes provider
/// entry points at `./test/browser/providers/{provider}`, so the subpath is
/// rewritten accordingly: → `vite-plus/test/browser/providers/{provider}`.
static RE_REF_VITEST_SCOPED_PROVIDER_ENTRY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^(\s*///\s*<reference\s+types\s*=\s*["'])@vitest/browser-(playwright|preview)/provider(["']\s*/>)"#,
    )
    .unwrap()
});

/// bare `vite` → `vite-plus`
static RE_REF_VITE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(\s*///\s*<reference\s+types\s*=\s*["'])vite(["']\s*/>)"#).unwrap()
});

/// `vite/{subpath}` → `vite-plus/{subpath}`
static RE_REF_VITE_SUBPATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(\s*///\s*<reference\s+types\s*=\s*["'])vite/(.+?)(["']\s*/>)"#).unwrap()
});

/// `vite/rolldown[/...]` is not re-exported by `vite-plus`, so it stays untouched.
static RE_REF_VITE_ROLLDOWN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*///\s*<reference\s+types\s*=\s*["']vite/rolldown(/[^"']*)?["']"#).unwrap()
});

/// bare `tsdown` → `vite-plus/pack`
static RE_REF_TSDOWN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(\s*///\s*<reference\s+types\s*=\s*["'])tsdown(["']\s*/>)"#).unwrap()
});

/// `tsdown/client` → `vite-plus/pack/client`
static RE_REF_TSDOWN_CLIENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(\s*///\s*<reference\s+types\s*=\s*["'])tsdown/client(["']\s*/>)"#).unwrap()
});

static RE_REF_VITE_PLUS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*///\s*<reference\s+types\s*=\s*["']vite-plus["']\s*/>\s*$"#).unwrap()
});

fn imports_vite_plus(source: &str) -> bool {
    SupportLang::TypeScript.ast_grep(source).root().children().any(|node| {
        node.kind() == "import_statement"
            && node
                .field("source")
                .is_some_and(|source| source.text().trim_matches(['"', '\'']) == "vite-plus")
    })
}

/// Apply a single regex replacement, updating `content` in place if matched.
/// Uses `Cow::Owned` variant check to avoid O(n) string comparison on no-match.
/// Uses `replace` (not `replace_all`) since each line contains at most one reference directive.
fn apply_regex_replace(content: &mut String, re: &Regex, replacement: &str) -> bool {
    use std::borrow::Cow;
    match re.replace(content, replacement) {
        Cow::Owned(new) => {
            *content = new;
            true
        }
        Cow::Borrowed(_) => false,
    }
}

/// TypeScript only recognizes triple-slash reference directives in the file preamble.
fn reference_preamble(content: &str) -> &str {
    // Fast path: skip files with no triple-slash reference directives.
    // Check for "///" which covers all spacing variants (///<ref, /// <ref, ///\t<ref).
    if !content.contains("///") {
        return "";
    }

    // Find the byte offset where the preamble ends.
    // TypeScript allows triple-slash directives after blank lines, single-line comments (//),
    // block comments (/* ... */), a UTF-8 BOM, and a shebang line.
    // The preamble ends at the first non-comment statement.
    let bytes = content.as_bytes();
    let mut preamble_end = 0;
    let mut in_block_comment = false;

    // Advance preamble_end past a line and its terminator (\n or \r\n).
    let advance_past_line = |offset: usize, line_len: usize| -> usize {
        let mut pos = offset + line_len;
        if pos < bytes.len() && bytes[pos] == b'\r' {
            pos += 1;
        }
        if pos < bytes.len() && bytes[pos] == b'\n' {
            pos += 1;
        }
        pos
    };

    // Check what follows after a `*/` close, scanning past any additional `/* ... */` pairs.
    // Returns `None` if code follows (caller should break).
    // Returns `Some(true)` if an unclosed `/*` follows (enter block comment).
    // Returns `Some(false)` if the rest is empty, a `//` comment, or only closed block comments.
    let check_after_close = |text: &str| -> Option<bool> {
        let mut remaining = text.trim();
        loop {
            if remaining.is_empty() || remaining.starts_with("//") {
                return Some(false);
            }
            if !remaining.starts_with("/*") {
                return None; // Code follows — end of preamble.
            }
            // Another block comment starts — check if it closes on this line.
            match remaining[2..].find("*/") {
                Some(pos) => remaining = remaining[2 + pos + 2..].trim(),
                None => return Some(true), // Unclosed — enter block comment.
            }
        }
    };

    for line in content.lines() {
        // Strip UTF-8 BOM (U+FEFF) before trimming — Rust's trim() does not remove BOM.
        let trimmed = line.trim_start_matches('\u{feff}').trim();
        if in_block_comment {
            if let Some(pos) = trimmed.find("*/") {
                match check_after_close(&trimmed[pos + 2..]) {
                    None => break, // code after */ — end of preamble
                    Some(new_block) => in_block_comment = new_block,
                }
            }
            preamble_end = advance_past_line(preamble_end, line.len());
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with("#!") {
            preamble_end = advance_past_line(preamble_end, line.len());
            continue;
        }
        if trimmed.starts_with("/*") {
            if let Some(pos) = trimmed.find("*/") {
                match check_after_close(&trimmed[pos + 2..]) {
                    None => break,
                    Some(new_block) => in_block_comment = new_block,
                }
            } else {
                in_block_comment = true;
            }
            preamble_end = advance_past_line(preamble_end, line.len());
            continue;
        }
        break;
    }

    // Guard: unclosed block comment means the file has a syntax error; skip rewriting.
    if in_block_comment {
        return "";
    }

    &content[..preamble_end]
}

fn is_unscoped_vitest_reference(line: &str) -> bool {
    RE_REF_VITEST.is_match(line) || RE_REF_VITEST_SUBPATH.is_match(line)
}

/// Rewrite triple-slash type references in the preamble, leaving the file body untouched.
fn rewrite_reference_types(
    content: &mut String,
    skip_packages: &SkipPackages,
    preserve_unscoped_vitest: bool,
    preserved_vitest: &mut bool,
) -> bool {
    let preamble = reference_preamble(content);
    let preamble_end = preamble.len();
    // Check for "///" which covers all spacing variants (///<ref, /// <ref, etc.)
    if !preamble.contains("///") {
        return false;
    }

    // Detect the line ending style used in the preamble for faithful reconstruction.
    let line_ending = if preamble.contains("\r\n") { "\r\n" } else { "\n" };

    let mut changed = false;
    let mut preamble_lines: Vec<String> =
        preamble.lines().map(std::string::ToString::to_string).collect();
    // Strip UTF-8 BOM from the first preamble line so the regex `^(\s*///` can match.
    if let Some(first) = preamble_lines.first_mut()
        && first.starts_with('\u{feff}')
    {
        *first = first.trim_start_matches('\u{feff}').to_string();
    }

    for line in &mut preamble_lines {
        // The regexes handle flexible spacing (///\s*<reference), so just check for "///"
        // to avoid filtering out valid variants like ///<reference or ///\t<reference.
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with("///") {
            continue;
        }
        // Each line matches at most one pattern; use early exit to skip remaining regexes.
        if !skip_packages.skip_vitest {
            // Nuxt exception: unscoped `vitest` reference directives are
            // preserved, and the preservation must be reported so the migrate
            // summary counts files whose only upstream reference is a
            // triple-slash directive (ast-grep never sees those).
            if preserve_unscoped_vitest && is_unscoped_vitest_reference(line) {
                *preserved_vitest = true;
                continue;
            }
            if let Some(captures) = RE_REF_TEST_ENTRY.captures(line)
                && skip_packages.keeps_vitest_browser_entry(&captures[2])
            {
                continue;
            }
            if let Some(captures) = RE_REF_TEST_ENTRY.captures(line)
                && let Some(target) = VITEST_V5_ENTRY_POINTS.get(&captures[2])
            {
                *line = format!(
                    "{}{}{}{}",
                    &captures[1],
                    target,
                    &captures[3],
                    &line[captures[0].len()..]
                );
                changed = true;
                continue;
            }
            if apply_regex_replace(line, &RE_REF_VITEST_CONFIG, "${1}vite-plus${2}") {
                changed = true;
                continue;
            }
            // `@vitest/browser-{provider}/{context,provider}` must be matched before the
            // bare provider regex so the more specific subpath rewrite wins.
            if apply_regex_replace(
                line,
                &RE_REF_VITEST_SCOPED_PROVIDER_CONTEXT,
                "${1}vite-plus/test/browser/context${3}",
            ) {
                changed = true;
                continue;
            }
            if apply_regex_replace(
                line,
                &RE_REF_VITEST_SCOPED_PROVIDER_ENTRY,
                "${1}vite-plus/test/browser/providers/${2}${3}",
            ) {
                changed = true;
                continue;
            }
            if apply_regex_replace(
                line,
                &RE_REF_VITEST_SCOPED_PROVIDER,
                "${1}vite-plus/test/${2}${3}",
            ) {
                changed = true;
                continue;
            }
            // `@vitest/browser/{client,locators,matchers,utils}` strips the `/browser/`
            // segment; the generic `@vitest/browser[/...]` rule keeps it.
            if apply_regex_replace(
                line,
                &RE_REF_VITEST_SCOPED_BROWSER_FLAT,
                "${1}vite-plus/test/${2}${3}",
            ) {
                changed = true;
                continue;
            }
            if apply_regex_replace(
                line,
                &RE_REF_VITEST_SCOPED_BROWSER,
                "${1}vite-plus/test/${2}${3}",
            ) {
                changed = true;
                continue;
            }
            if let Some(captures) = RE_REF_VITEST_SUBPATH.captures(line) {
                let subpath = &captures[2];
                let original = format!("vitest/{subpath}");
                let target = VITEST_V5_ENTRY_POINTS.get(&original).cloned().or_else(|| {
                    VITE_PLUS_TEST_SUBPATHS
                        .iter()
                        .any(|name| name == subpath)
                        .then(|| format!("vite-plus/test/{subpath}"))
                });
                if let Some(target) = target {
                    *line = format!(
                        "{}{}{}{}",
                        &captures[1],
                        target,
                        &captures[3],
                        &line[captures[0].len()..]
                    );
                    changed = true;
                }
                continue;
            }
            if apply_regex_replace(line, &RE_REF_VITEST, "${1}vite-plus/test${2}") {
                changed = true;
                continue;
            }
        }
        if !skip_packages.skip_vite {
            if !RE_REF_VITE_ROLLDOWN.is_match(line)
                && apply_regex_replace(line, &RE_REF_VITE_SUBPATH, "${1}vite-plus/${2}${3}")
            {
                changed = true;
                continue;
            }
            if apply_regex_replace(line, &RE_REF_VITE, "${1}vite-plus${2}") {
                changed = true;
                continue;
            }
        }
        if !skip_packages.skip_tsdown {
            if apply_regex_replace(line, &RE_REF_TSDOWN_CLIENT, "${1}vite-plus/pack/client${2}") {
                changed = true;
                continue;
            }
            if apply_regex_replace(line, &RE_REF_TSDOWN, "${1}vite-plus/pack${2}") {
                changed = true;
                continue;
            }
        }
    }

    if changed {
        let suffix = &content[preamble_end..];
        // `typescript/triple-slash-reference` rejects a reference to a module that the file
        // imports. `vite` and `vitest/config` are two modules, but both become `vite-plus`.
        if imports_vite_plus(suffix) {
            let at_top = preamble_lines.first().is_some_and(|line| RE_REF_VITE_PLUS.is_match(line));
            preamble_lines.retain(|line| !RE_REF_VITE_PLUS.is_match(line));
            if at_top && preamble_lines.first().is_some_and(String::is_empty) {
                preamble_lines.remove(0);
            }
        }
        let mut result = preamble_lines.join(line_ending);
        // Re-add the line ending between preamble and suffix if the original had one
        if !preamble_lines.is_empty() && (preamble_end < content.len() || preamble.ends_with('\n'))
        {
            result.push_str(line_ending);
        }
        result.push_str(suffix);
        *content = result;
    }

    changed
}

/// Package imports excluded from rewriting in a file.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
struct SkipPackages {
    /// Skip rewriting vite imports (vite is in peerDependencies or dependencies)
    skip_vite: bool,
    /// Skip rewriting vitest imports (vitest is in peerDependencies or dependencies)
    skip_vitest: bool,
    /// Skip rewriting `@vitest/browser` imports (it is in dependencies,
    /// optionalDependencies, or peerDependencies). Other Vitest imports still rewrite.
    skip_vitest_browser: bool,
    /// Skip rewriting `@vitest/browser-preview` imports, like `skip_vitest_browser`.
    skip_vitest_browser_preview: bool,
    /// Skip rewriting `declare module 'vitest'`, because tests still use the `vitest` types.
    skip_vitest_declarations: bool,
    /// Skip rewriting tsdown imports (tsdown is in dependencies, optionalDependencies, or peerDependencies)
    skip_tsdown: bool,
    /// Skip rewriting oxfmt imports (oxfmt is in dependencies, optionalDependencies, or peerDependencies,
    /// or in the devDependencies of a package that migration does not cover)
    skip_oxfmt: bool,
    /// Skip rewriting Oxlint JS-plugin API imports (`oxlint` or `@oxlint/plugins`
    /// is in dependencies, optionalDependencies, or peerDependencies).
    /// Published plugin consumers may not have Vite+. DevDependencies alone
    /// do not mark a published plugin and do not prevent rewriting.
    skip_oxlint: bool,
}

#[derive(Debug, Clone, Copy, Default)]
struct PackageRewriteContext {
    skip_packages: SkipPackages,
    uses_nuxt_test_utils: bool,
    publishes_vite_config: bool,
    /// The package has its own dependencies, and migration does not edit them.
    installed_separately: bool,
    inherits_fixed_extension: bool,
}

impl PackageRewriteContext {
    /// The skips for one file of the package. The lint rule covers Vite, Vitest, and Oxlint
    /// plugin imports. Migration handles tsdown and oxfmt independently of this rule.
    fn skip_packages_for_file(
        &self,
        import_rule: &ImportRuleConfig,
        root: &Path,
        file_path: &Path,
    ) -> SkipPackages {
        let mut skip_packages = self.skip_packages;
        if !import_rule.is_enabled_for(root, file_path) {
            skip_packages.skip_vite = true;
            skip_packages.skip_vitest = true;
            skip_packages.skip_oxlint = true;
        } else if !self.publishes_vite_config && has_vite_plus_options(file_path) {
            skip_packages.skip_vitest = false;
        }
        skip_packages
    }
}

/// Whether a file is the Vite config of a package with an option that migration adds. Only the
/// `defineConfig` of `vite-plus` accepts these options.
fn has_vite_plus_options(file_path: &Path) -> bool {
    file_path.file_stem().is_some_and(|name| name == "vite.config")
        && file_path.with_file_name("package.json").is_file()
        && std::fs::read_to_string(file_path).is_ok_and(|content| {
            ["fmt", "lint", "pack", "staged"]
                .iter()
                .any(|key| has_config_key(&content, key).unwrap_or(false))
        })
}

/// Options controlling directory-wide import rewriting.
#[derive(Debug, Clone, Default)]
pub struct RewriteImportsOptions {
    /// Effective settings for `vite-plus/prefer-vite-plus-imports` from the root lint config.
    pub import_rule: ImportRuleConfig,
    /// Preserve `vitest` and `vitest/*` module specifiers throughout packages
    /// whose nearest package.json declares `@nuxt/test-utils`.
    pub preserve_vitest_in_nuxt_packages: bool,
    /// Directories of packages that declared `oxlint` or `@oxlint/plugins` in
    /// `dependencies`, `optionalDependencies`, or `peerDependencies` before
    /// migration. Capture these before manifest edits so ownership does not
    /// depend on which dependency declarations survive those edits.
    pub oxlint_owner_dirs: Vec<PathBuf>,
    /// Files whose `declare module 'vitest'` stays, because tests still use the `vitest` types.
    /// The caller decides this from the result of [`find_vitest_type_files`].
    pub kept_vitest_declarations: HashSet<PathBuf>,
    /// Directories of the packages that migration covers, or `None` for all of
    /// them. Migration leaves the manifests of other packages alone, such as
    /// those excluded from the workspace, so they keep their `oxfmt` and `tsdown`.
    pub project_dirs: Option<Vec<PathBuf>>,
}

impl SkipPackages {
    /// Check if all packages should be skipped (file can be skipped entirely)
    const fn all_skipped(&self) -> bool {
        self.skip_vite
            && self.skip_vitest
            && self.skip_tsdown
            && self.skip_oxfmt
            && self.skip_oxlint
    }

    /// Whether `package` is a bundled browser package that this package keeps.
    fn keeps_vitest_browser_package(&self, package: &str) -> bool {
        match package {
            "@vitest/browser" => self.skip_vitest_browser,
            "@vitest/browser-preview" => self.skip_vitest_browser_preview,
            _ => false,
        }
    }

    /// Whether `specifier` is a live entry of a bundled browser package that this package keeps.
    fn keeps_vitest_browser_entry(&self, specifier: &str) -> bool {
        LIVE_VITEST_BROWSER_ENTRIES
            .iter()
            .find(|(entry, _)| *entry == specifier)
            .is_some_and(|(_, package)| self.keeps_vitest_browser_package(package))
    }
}

/// Find the nearest package.json by walking up from the file's directory.
/// Stops at the root directory.
fn find_nearest_package_json(file_path: &Path, root: &Path) -> Option<PathBuf> {
    let mut current = file_path.parent()?;

    loop {
        let package_json = current.join("package.json");
        if package_json.exists() {
            return Some(package_json);
        }

        // Stop if we've reached the root
        if current == root {
            break;
        }

        // Move to parent directory
        current = current.parent()?;
    }

    None
}

fn retained_vitest_dependency(specifier: &str) -> Option<&'static str> {
    RETAINED_VITEST_DEPENDENCIES.into_iter().find(|name| {
        specifier.strip_prefix(name).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

fn collect_retained_vitest_dependencies(
    content: &str,
    file_name: Option<&str>,
    dependencies: &mut BTreeSet<&'static str>,
) {
    if !RETAINED_VITEST_DEPENDENCIES
        .iter()
        .any(|name| !dependencies.contains(name) && content.contains(name))
    {
        return;
    }
    for line in reference_preamble(content).trim_start_matches('\u{feff}').lines() {
        if let Some(captures) = RE_REF_TEST_ENTRY.captures(line) {
            dependencies.extend(retained_vitest_dependency(&captures[2]));
        }
    }
    for name in declared_modules(&source_language(file_name).ast_grep(content).root()) {
        dependencies.extend(retained_vitest_dependency(name.text().trim_matches(['\'', '"'])));
    }
    for module in jsdoc_modules(content, file_name) {
        dependencies.extend(retained_vitest_dependency(content[module].trim_matches(['\'', '"'])));
    }
    let parsed = SupportLang::TypeScript.ast_grep(content);
    let root = parsed.root();
    for rule in &*RETAINED_VITEST_IMPORT_RULES {
        for matched in root.find_all(&rule.matcher) {
            dependencies
                .extend(retained_vitest_dependency(matched.text().trim_matches(['\'', '"'])));
            if dependencies.len() == RETAINED_VITEST_DEPENDENCIES.len() {
                return;
            }
        }
    }
}

/// Group protected imports by their nearest manifest. The migration caller
/// can then determine which workspace package supplies each dependency.
pub fn find_retained_vitest_packages(
    root: &Path,
    import_rule: &ImportRuleConfig,
) -> Result<BTreeMap<PathBuf, BTreeSet<&'static str>>, Error> {
    let mut owners = BTreeMap::new();
    if !import_rule.can_disable_rewrites() {
        return Ok(owners);
    }

    let sources = file_walker::find_ts_files(root)?;
    for path in sources.files {
        if import_rule.is_enabled_for(root, &path) {
            continue;
        }
        let Some(manifest) = find_nearest_package_json(&path, root) else { continue };
        let owner = manifest.parent().expect("package.json has a parent directory");
        let dependencies: &mut BTreeSet<_> = owners.entry(owner.to_path_buf()).or_default();
        if dependencies.len() == RETAINED_VITEST_DEPENDENCIES.len() {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&path) else { continue };
        collect_retained_vitest_dependencies(&content, path.to_str(), dependencies);
    }
    owners.retain(|_, dependencies| !dependencies.is_empty());
    Ok(owners)
}

/// The part of a file that decides whether `declare module 'vitest'` can move to `vite-plus/test`.
#[derive(Debug, PartialEq, Eq)]
pub struct VitestTypeFile {
    pub path: PathBuf,
    /// The modules of its declarations that the import rewrite moves, such as `vitest`.
    pub declarations: Vec<String>,
    /// The `vitest*` and `vite-plus/test*` modules that it imports after the rewrite.
    pub imports: BTreeSet<String>,
    /// It calls a function that test globals can supply, such as `expect`, and does not import it.
    pub may_use_globals: bool,
}

static RE_VITEST_DECLARATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\bdeclare\s+module\s+['"]vitest(?:/(?:browser|node))?['"]"#).unwrap()
});

/// The test globals whose types a declaration can extend. Others, such as `vi`, are left out.
static RE_TEST_GLOBAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(expect|test|it|describe|suite|beforeEach|afterEach|aroundEach|onTestFailed|onTestFinished)\s*[.(<`]",
    )
    .unwrap()
});

static RE_TEST_API_IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\bimport\s*\{([^{}]*)\}\s*from\s*['"](?:vitest|vite-plus/test)['"]"#).unwrap()
});

/// Whether the file can call a test global. Most test files import all functions that they call.
fn may_use_test_globals(content: &str) -> bool {
    let mut imported = None;
    RE_TEST_GLOBAL.captures_iter(content).any(|captures| {
        !imported
            .get_or_insert_with(|| {
                RE_TEST_API_IMPORT
                    .captures_iter(content)
                    .flat_map(|import| import.extract::<1>().1[0].split(','))
                    .filter_map(|specifier| specifier.split_whitespace().last())
                    .collect::<HashSet<_>>()
            })
            .contains(&captures[1])
    })
}

/// A reference in a file that the import rewrite does not parse, such as a Vue component.
static RE_VITEST_REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?s)\b(?:from|import|require)\s*\(?\s*(?:/\*.*?\*/\s*)*['"`](vitest(?:/[^'"`]*)?)['"`]"#,
    )
    .unwrap()
});

/// Find the declarations that the import rewrite moves with these options, and the files that
/// can use them. Without such a declaration the result is empty.
pub fn find_vitest_type_files(
    root: &Path,
    options: &RewriteImportsOptions,
) -> Result<Vec<VitestTypeFile>, Error> {
    let mut contexts = PackageContexts::new(root, options);
    let files: Vec<_> = file_walker::find_importing_files(root)?
        .files
        .into_iter()
        .map(|ImportingFile { path, rewritable }| {
            let context = if rewritable { contexts.for_file(&path) } else { None };
            let rewrite = context.map(|context| {
                let preserve =
                    options.preserve_vitest_in_nuxt_packages && context.uses_nuxt_test_utils;
                (context.skip_packages_for_file(&options.import_rule, root, &path), preserve)
            });
            (path, rewrite)
        })
        .collect();
    let read = |path: &Path| std::fs::read_to_string(path).unwrap_or_default();
    let mut declarations: HashMap<_, _> = files
        .par_iter()
        .filter_map(|(path, rewrite)| {
            let (skip_packages, preserve) = rewrite.as_ref()?;
            let moved =
                moved_vitest_declarations(&read(path), path.to_str(), skip_packages, *preserve);
            (!moved.is_empty()).then(|| (path.clone(), moved))
        })
        .collect();
    if declarations.is_empty() {
        return Ok(Vec::new());
    }

    let files: Vec<_> = files
        .into_par_iter()
        .map(|(path, rewrite)| {
            let content = read(&path);
            let modules = if rewrite.is_some() {
                test_api_modules(&content, path.to_str())
            } else {
                RE_VITEST_REFERENCE
                    .captures_iter(&content)
                    .map(|captures| captures[1].to_owned())
                    .collect()
            };
            let may_use_globals = rewrite.is_some() && may_use_test_globals(&content);
            (path, rewrite, modules, may_use_globals)
        })
        .collect();
    let mut rewritten = HashMap::new();
    let mut files: Vec<_> = files
        .into_iter()
        .filter_map(|(path, rewrite, modules, may_use_globals)| {
            let imports: BTreeSet<_> = modules
                .into_iter()
                .filter_map(|module| {
                    let Some(rewrite) = rewrite else { return Some(module) };
                    let target = rewritten.entry((module, rewrite)).or_insert_with_key(
                        |(module, (skip_packages, preserve))| {
                            rewrite_test_module(module, skip_packages, *preserve)
                        },
                    );
                    target.clone().filter(|target| is_test_api(target))
                })
                .collect();
            let declarations = declarations.remove(&path).unwrap_or_default();
            (may_use_globals || !declarations.is_empty() || !imports.is_empty())
                .then_some(VitestTypeFile { path, declarations, imports, may_use_globals })
        })
        .collect();
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

fn moved_vitest_declarations(
    content: &str,
    file_name: Option<&str>,
    skip_packages: &SkipPackages,
    preserve_unscoped_vitest: bool,
) -> Vec<String> {
    let mut moved = vitest_declarations(content, file_name);
    if !moved.is_empty()
        && let Ok(result) = rewrite_import_content_full(
            content,
            skip_packages,
            preserve_unscoped_vitest,
            false,
            file_name,
        )
    {
        let kept = vitest_declarations(&result.content, file_name);
        moved.retain(|module| !kept.contains(module));
    }
    moved
}

fn vitest_declarations(content: &str, file_name: Option<&str>) -> Vec<String> {
    if !RE_VITEST_DECLARATION.is_match(content) {
        return Vec::new();
    }
    declared_modules(&source_language(file_name).ast_grep(content).root())
        .map(|name| name.text().trim_matches(['\'', '"']).to_owned())
        .filter(|module| MOVED_VITEST_DECLARATIONS.contains(&module.as_str()))
        .collect()
}

/// The module that an import of `module` names after the rewrite.
fn rewrite_test_module(
    module: &str,
    skip_packages: &SkipPackages,
    preserve_unscoped_vitest: bool,
) -> Option<String> {
    let import = format!("import '{module}'");
    let result =
        rewrite_import_content_full(&import, skip_packages, preserve_unscoped_vitest, false, None)
            .ok()?;
    result.content.split('\'').nth(1).map(str::to_owned)
}

fn is_test_api(module: &str) -> bool {
    ["vitest", "vite-plus/test"].iter().any(|package| {
        module.strip_prefix(package).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

/// The `vitest*` and `vite-plus/test*` modules that a file takes values or types from.
fn test_api_modules(content: &str, file_name: Option<&str>) -> BTreeSet<String> {
    let mut modules = BTreeSet::new();
    if !content.contains("vitest") && !content.contains("vite-plus/test") {
        return modules;
    }
    let mut add = |module: &str| {
        let module = module.trim_matches(['\'', '"']);
        if is_test_api(module) {
            modules.insert(module.to_owned());
        }
    };
    let parsed = source_language(file_name).ast_grep(content);
    let root = parsed.root();
    for rule in &*TEST_API_REFERENCE_RULES {
        for matched in root.find_all(&rule.matcher) {
            add(&matched.text());
        }
    }
    for line in reference_preamble(content).trim_start_matches('\u{feff}').lines() {
        if let Some(captures) = RE_REF_TEST_ENTRY.captures(line) {
            add(&captures[2]);
        }
    }
    for module in jsdoc_modules(content, file_name) {
        add(&content[module]);
    }
    modules
}

/// The `oxlint` and `oxfmt` references that the import rewrite leaves alone.
#[derive(Debug)]
pub struct RetainedOxcPackages {
    /// The packages that files under each manifest directory still need.
    pub owners: BTreeMap<PathBuf, BTreeSet<&'static str>>,
    /// Paths outside the rewrite that could not be read. Their owners keep both packages,
    /// because a file there can import them.
    pub unreadable: Vec<PathBuf>,
}

/// Group the `oxlint` and `oxfmt` references that the import rewrite leaves alone by their
/// nearest manifest. Vite+ does not export every name of these packages, such as
/// `defineConfig`, so these files still need the package. Call this before migration edits
/// the manifests, with the options of the rewrite.
pub fn find_retained_oxc_packages(
    root: &Path,
    options: &RewriteImportsOptions,
) -> Result<RetainedOxcPackages, Error> {
    let ImportingFiles { files, mut unreadable } = file_walker::find_importing_files(root)?;
    let (referencing, denied): (Vec<_>, Vec<_>) = files
        .into_par_iter()
        .filter_map(|file| match std::fs::read_to_string(&file.path) {
            Ok(content) => {
                RE_OXC_REFERENCE.is_match(&content).then_some(Either::Left((file, content)))
            }
            Err(error) => (!file.rewritable && error.kind() == ErrorKind::PermissionDenied)
                .then_some(Either::Right(file.path)),
        })
        .partition_map(|result| result);
    unreadable.extend(denied);

    let mut owners: BTreeMap<PathBuf, BTreeSet<&'static str>> = BTreeMap::new();
    let mut retain = |path: &Path, packages: BTreeSet<&'static str>| {
        if !packages.is_empty()
            && let Some(manifest) = find_nearest_package_json(path, root)
            && let Some(owner) = manifest.parent()
        {
            owners.entry(owner.to_path_buf()).or_default().extend(packages);
        }
    };
    for path in &unreadable {
        retain(path, BTreeSet::from(["oxlint", "oxfmt"]));
    }
    let mut contexts = PackageContexts::new(root, options);
    for (ImportingFile { path, rewritable }, content) in referencing {
        // Every reference stays in a file that the rewrite does not cover.
        let skip_packages = rewritable
            .then(|| contexts.for_file(&path))
            .flatten()
            .map(|context| context.skip_packages_for_file(&options.import_rule, root, &path));
        retain(&path, retained_oxc_packages(&content, skip_packages.as_ref()));
    }
    Ok(RetainedOxcPackages { owners, unreadable })
}

/// The packages that `content` still names after a rewrite with `skip_packages`, or without
/// a rewrite for `None`.
fn retained_oxc_packages(
    content: &str,
    skip_packages: Option<&SkipPackages>,
) -> BTreeSet<&'static str> {
    let rewritten = skip_packages.map(|skip| rewrite_oxc_imports(content, skip));
    RE_OXC_REFERENCE
        .captures_iter(rewritten.as_deref().unwrap_or(content))
        .map(|captures| if &captures[1] == "oxlint" { "oxlint" } else { "oxfmt" })
        .collect()
}

/// Canonical Vite/Vitest config entry basenames, the single source shared with
/// the `prefer-vite-plus-imports` oxlint rule. The list lives in
/// `packages/cli/src/vite-config-entry-basenames.json` and is embedded here at
/// compile time so the two implementations cannot drift. The `vitest.config.*`
/// family is included because a Vitest config can also import the unified
/// `defineConfig` from `vite`. Matched by basename, so it covers configs at any
/// monorepo depth.
static VITE_CONFIG_FILE_NAMES: LazyLock<Vec<String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../packages/cli/src/vite-config-entry-basenames.json"))
        .expect("invalid vite-config-entry-basenames.json")
});

/// Whether a file is a Vite/Vitest config entry file, where rewriting `vite`
/// imports to `vite-plus` is correct (the unified `defineConfig`). Issue #2004:
/// `vite` imports are rewritten ONLY in these files; every other file keeps its
/// `vite` imports, since vite-plus is not a guaranteed superset of vite's exposed
/// surface. Matched by basename, so it covers configs at any monorepo depth.
pub(crate) fn is_vite_config_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| VITE_CONFIG_FILE_NAMES.iter().any(|config_name| config_name == name))
}

pub(crate) fn is_tsdown_config_file(path: &Path) -> bool {
    path.file_stem().is_some_and(|stem| stem == "tsdown.config")
}

/// Returns whether the package follows a published-plugin naming convention
/// whose code is consumed by Vite projects: its unscoped name starts with
/// `vite-plugin-` (<https://vite.dev/guide/api-plugin>) or `unplugin-`
/// (<https://unplugin.unjs.io/guide/plugin-conventions.html>; cross-bundler
/// plugins that ship a Vite entry and are used by Vite projects).
///
/// For a scoped name like `@scope/vite-plugin-foo`, the part after the first `/`
/// is the unscoped name; for an unscoped name the whole name is used. The
/// trailing hyphen is required, so `vite-plugin`, `unplugin`, and their plurals
/// do not match.
fn package_name_is_plugin(pkg: &serde_json::Value) -> bool {
    let Some(name) = pkg.get("name").and_then(|v| v.as_str()) else {
        return false;
    };

    // Strip a leading `@scope/` for scoped packages, otherwise use the name as-is.
    let unscoped = if name.starts_with('@') {
        match name.split_once('/') {
            Some((_, rest)) => rest,
            None => return false,
        }
    } else {
        name
    };

    unscoped.starts_with("vite-plugin-") || unscoped.starts_with("unplugin-")
}

/// Parse package.json and check which packages are in peerDependencies or dependencies.
/// Returns default (no skipping) if package.json doesn't exist or can't be parsed.
/// `covered` tells whether migration also edits this package.json.
fn get_package_rewrite_context(package_json_path: &Path, covered: bool) -> PackageRewriteContext {
    let content = match std::fs::read_to_string(package_json_path) {
        Ok(c) => c,
        Err(_) => return PackageRewriteContext::default(),
    };

    let pkg: serde_json::Value = match serde_json::from_str(&content) {
        Ok(p) => p,
        Err(_) => return PackageRewriteContext::default(),
    };

    // Helper to check if a package exists in a dependencies object
    let has_package = |deps_key: &str, package_name: &str| -> bool {
        pkg.get(deps_key)
            .and_then(|v| v.as_object())
            .is_some_and(|deps| deps.contains_key(package_name))
    };
    // Matches `declaresRuntimeDependency` in `migrator/shared.ts`: such a package keeps its
    // declaration of a bundled tool, so its imports must keep resolving to that tool.
    let declares_runtime = |package_name: &str| -> bool {
        ["dependencies", "optionalDependencies", "peerDependencies"]
            .into_iter()
            .any(|key| has_package(key, package_name))
    };

    // Peer and runtime dependencies preserve the existing whole-package skip
    // behavior; bundled tools also count optional declarations. Nuxt
    // compatibility is narrower and accepts the three install groups where
    // @nuxt/test-utils is normally declared.
    //
    // `vite` is additionally skipped when the package follows a published-plugin
    // naming convention: an unscoped name starting with `vite-plugin-`
    // (<https://vite.dev/guide/api-plugin>) or `unplugin-`
    // (<https://unplugin.unjs.io/guide/plugin-conventions.html>). Such libraries
    // are consumed by both vite and vite-plus projects, so rewriting their
    // `vite` imports to `vite-plus` would break plain-vite consumers; many
    // declare `vite` only in devDependencies and would otherwise be missed by
    // the dependency checks above. Only the name is used (not `keywords`, which
    // is too broad), and this convention skip is scoped to `vite`.
    PackageRewriteContext {
        skip_packages: SkipPackages {
            skip_vite: has_package("peerDependencies", "vite")
                || has_package("dependencies", "vite")
                || package_name_is_plugin(&pkg),
            skip_vitest: has_package("peerDependencies", "vitest")
                || has_package("dependencies", "vitest"),
            skip_vitest_browser: declares_runtime("@vitest/browser"),
            skip_vitest_declarations: false,
            skip_vitest_browser_preview: declares_runtime("@vitest/browser-preview"),
            skip_tsdown: declares_runtime("tsdown")
                || (!covered && has_package("devDependencies", "tsdown")),
            skip_oxfmt: declares_runtime("oxfmt")
                || (!covered && has_package("devDependencies", "oxfmt")),
            skip_oxlint: declares_runtime("oxlint") || declares_runtime("@oxlint/plugins"),
        },
        uses_nuxt_test_utils: ["dependencies", "devDependencies", "optionalDependencies"]
            .into_iter()
            .any(|key| has_package(key, "@nuxt/test-utils")),
        publishes_vite_config: ["main", "exports"].into_iter().any(|key| {
            pkg.get(key).is_some_and(|entry| {
                let entry = entry.to_string();
                ["\"vite.config.", "\"./vite.config."].iter().any(|path| entry.contains(path))
            })
        }),
        installed_separately: !covered
            && ["dependencies", "devDependencies"]
                .into_iter()
                .any(|key| pkg.get(key).and_then(|v| v.as_object()).is_some_and(|d| !d.is_empty())),
        inherits_fixed_extension: false,
    }
}

#[cfg(test)]
fn get_skip_packages_from_package_json(package_json_path: &Path) -> SkipPackages {
    get_package_rewrite_context(package_json_path, true).skip_packages
}

/// Result of rewriting imports in a file
#[derive(Debug)]
struct RewriteResult {
    /// The updated file content
    pub content: String,
    /// Whether any changes were made
    pub updated: bool,
    /// Whether an upstream `vitest` specifier was intentionally preserved.
    pub preserved_vitest: bool,
    /// Pack options that need manual migration.
    pub warnings: Vec<String>,
}

/// Result of rewriting imports in multiple files
#[derive(Debug)]
pub struct BatchRewriteResult {
    /// Files that were modified
    pub modified_files: Vec<PathBuf>,
    /// Files that had no changes
    pub unchanged_files: Vec<PathBuf>,
    /// Files in Nuxt test-utils packages where upstream `vitest` imports were preserved.
    pub preserved_vitest_files: Vec<PathBuf>,
    /// Files that had errors (path, error message)
    pub errors: Vec<(PathBuf, String)>,
    /// Pack options that need manual migration.
    pub warnings: Vec<(PathBuf, String)>,
}

enum FileResult {
    Modified(Vec<String>),
    Unchanged(Vec<String>),
    Error(String),
}

/// Rewrite imports in all TypeScript/JavaScript files under a directory
///
/// This function finds all TypeScript and JavaScript files in the specified directory
/// (respecting `.gitignore` rules), applies the import rewrite rules to each file,
/// and writes the modified content back to disk.
///
/// # Arguments
///
/// * `root` - The root directory to search for files
///
/// # Returns
///
/// Returns a `BatchRewriteResult` containing:
/// - `modified_files`: Files that were changed
/// - `unchanged_files`: Files that required no changes
/// - `errors`: Files that had errors during processing
///
/// # Example
///
/// ```ignore
/// use std::path::Path;
/// use vp_migration::rewrite_imports_in_directory;
///
/// let result = rewrite_imports_in_directory(Path::new("./src"))?;
/// println!("Modified {} files", result.modified_files.len());
/// for file in &result.modified_files {
///     println!("  {}", file.display());
/// }
/// ```
pub fn rewrite_imports_in_directory(root: &Path) -> Result<BatchRewriteResult, Error> {
    rewrite_imports_in_directory_with_options(root, RewriteImportsOptions::default())
}

/// Reads the context of each package once.
struct PackageContexts<'a> {
    root: &'a Path,
    oxlint_owner_dirs: HashSet<&'a Path>,
    project_dirs: Option<HashSet<&'a Path>>,
    cache: HashMap<PathBuf, PackageRewriteContext>,
    scanned: HashMap<PathBuf, bool>,
}

impl<'a> PackageContexts<'a> {
    fn new(root: &'a Path, options: &'a RewriteImportsOptions) -> Self {
        Self {
            root,
            oxlint_owner_dirs: options.oxlint_owner_dirs.iter().map(PathBuf::as_path).collect(),
            project_dirs: options
                .project_dirs
                .as_ref()
                .map(|dirs| dirs.iter().map(PathBuf::as_path).collect()),
            cache: HashMap::new(),
            scanned: HashMap::new(),
        }
    }

    /// The context for the package of `file_path`, or `None` if the rewrite skips the file.
    fn for_file(&mut self, file_path: &Path) -> Option<PackageRewriteContext> {
        let Self { root, oxlint_owner_dirs, project_dirs, cache, scanned } = self;
        let context = find_nearest_package_json(file_path, root).map_or_else(
            PackageRewriteContext::default,
            |package_json_path| {
                *cache.entry(package_json_path.clone()).or_insert_with(|| {
                    let package_dir = package_json_path.parent();
                    let covered = project_dirs.as_ref().is_none_or(|dirs| {
                        package_dir.is_some_and(|package_dir| dirs.contains(package_dir))
                    });
                    let mut context = get_package_rewrite_context(&package_json_path, covered);
                    if package_dir.is_some_and(|dir| oxlint_owner_dirs.contains(dir)) {
                        context.skip_packages.skip_oxlint = true;
                    }
                    // Read the root config now, because migration edits the files in parallel.
                    context.inherits_fixed_extension = package_dir.is_some_and(|dir| {
                        pack_config::inherits_fixed_extension(dir, root, scanned)
                    });
                    context
                })
            },
        );
        // Scripts such as `.github/scripts/release/` can bring their own lockfile. They
        // do not get the `vite-plus` that the rewritten imports would need.
        let skipped =
            context.installed_separately && file_walker::is_in_source_dot_dir(root, file_path);
        (!skipped).then_some(context)
    }
}

/// Rewrite imports with package-scoped compatibility options.
pub fn rewrite_imports_in_directory_with_options(
    root: &Path,
    options: RewriteImportsOptions,
) -> Result<BatchRewriteResult, Error> {
    // Pre-compute package context for each file (requires mutable cache, done sequentially).
    let mut contexts = PackageContexts::new(root, &options);
    let files: Vec<(PathBuf, PackageRewriteContext)> = file_walker::find_ts_files(root)?
        .files
        .into_iter()
        .filter_map(|file_path| contexts.for_file(&file_path).map(|context| (file_path, context)))
        .collect();

    // Process files in parallel using rayon
    let results: Vec<(PathBuf, FileResult, bool)> = files
        .into_par_iter()
        .map(|(file_path, package_context)| {
            let mut skip_packages =
                package_context.skip_packages_for_file(&options.import_rule, root, &file_path);
            skip_packages.skip_vitest_declarations =
                options.kept_vitest_declarations.contains(&file_path);
            if skip_packages.all_skipped() && !is_vite_config_file(&file_path) {
                return (file_path, FileResult::Unchanged(Vec::new()), false);
            }

            match rewrite_import(
                &file_path,
                root,
                &skip_packages,
                options.preserve_vitest_in_nuxt_packages && package_context.uses_nuxt_test_utils,
                package_context.inherits_fixed_extension,
            ) {
                Ok(rewrite_result) => {
                    if rewrite_result.updated {
                        if let Err(e) = std::fs::write(&file_path, &rewrite_result.content) {
                            (file_path, FileResult::Error(e.to_string()), false)
                        } else {
                            (
                                file_path,
                                FileResult::Modified(rewrite_result.warnings),
                                rewrite_result.preserved_vitest,
                            )
                        }
                    } else {
                        (
                            file_path,
                            FileResult::Unchanged(rewrite_result.warnings),
                            rewrite_result.preserved_vitest,
                        )
                    }
                }
                Err(e) => (file_path, FileResult::Error(e.to_string()), false),
            }
        })
        .collect();

    // Collect results
    let mut batch_result = BatchRewriteResult {
        modified_files: Vec::new(),
        unchanged_files: Vec::new(),
        preserved_vitest_files: Vec::new(),
        errors: Vec::new(),
        warnings: Vec::new(),
    };

    for (file_path, file_result, preserved_vitest) in results {
        if preserved_vitest {
            batch_result.preserved_vitest_files.push(file_path.clone());
        }
        if let FileResult::Modified(warnings) | FileResult::Unchanged(warnings) = &file_result {
            batch_result
                .warnings
                .extend(warnings.iter().map(|message| (file_path.clone(), message.clone())));
        }
        match file_result {
            FileResult::Modified(_) => batch_result.modified_files.push(file_path),
            FileResult::Unchanged(_) => batch_result.unchanged_files.push(file_path),
            FileResult::Error(msg) => batch_result.errors.push((file_path, msg)),
        }
    }

    Ok(batch_result)
}

/// Rewrite imports in a TypeScript/JavaScript file from vite/vitest to vite-plus
///
/// This function reads a file and rewrites the import statements
/// to use 'vite-plus' instead of 'vite', 'vitest', or '@vitest/*'.
/// Packages that are in peerDependencies or dependencies will be skipped.
///
/// # Arguments
///
/// * `file_path` - Path to the TypeScript/JavaScript file
/// * `skip_packages` - Which packages to skip based on peerDependencies or dependencies
///
/// # Returns
///
/// Returns a `RewriteResult` containing:
/// - `content`: The updated file content
/// - `updated`: Whether any changes were made
fn rewrite_import(
    file_path: &Path,
    root: &Path,
    skip_packages: &SkipPackages,
    preserve_vitest_in_nuxt_package: bool,
    inherits_fixed_extension: bool,
) -> Result<RewriteResult, Error> {
    let content = std::fs::read_to_string(file_path)?;
    let is_tsdown_config = is_tsdown_config_file(file_path);
    let is_vite_config = is_vite_config_file(file_path);
    // `vp pack` reads the pack options in a Vite config even when the package keeps
    // its tsdown imports. A kept tsdown still owns its standalone config.
    let preserve_defaults = if is_vite_config || (!skip_packages.skip_tsdown && is_tsdown_config) {
        Some(pack_config::preserve_legacy_defaults(file_path, root, is_tsdown_config, &content))
    } else {
        None
    };

    // Issue #2004: `vite` specifiers are rewritten only in config entry files;
    // everything else keeps its `vite` imports (they still resolve through the
    // core alias). This includes `declare module 'vite'` augmentations: through
    // the alias they reach the SAME `@voidzero-dev/vite-plus-core` module whose
    // `UserConfig` types `defineConfig` from `vite-plus`, so they keep working.
    // This is layered ON TOP of the package-level skip (a skipped package stays
    // skipped).
    let mut result = rewrite_import_content_full(
        &content,
        skip_packages,
        preserve_vitest_in_nuxt_package,
        is_vite_config,
        file_path.to_str(),
    )?;
    if let Some(preserve_defaults) = preserve_defaults {
        let mut rewritten =
            pack_config::rewrite_pack_config(&result.content, is_tsdown_config, preserve_defaults);
        if !inherits_fixed_extension
            && pack_config::expects_js_extension(file_path, root, is_tsdown_config, &content)
        {
            rewritten = pack_config::keep_js_extension(&rewritten, is_tsdown_config);
        }
        result.updated |= rewritten != result.content;
        result.content = rewritten;
        result.warnings = pack_config::pack_config_warnings(&result.content, is_tsdown_config);
    }
    if result.warnings.is_empty() {
        result.warnings.extend(pack_config::removed_skip_warning(
            &result.content,
            is_tsdown_config && !skip_packages.skip_tsdown,
            is_vite_config,
        ));
    }
    Ok(result)
}

/// Fast pre-filter to skip expensive AST parsing for files with no relevant imports.
fn content_may_need_rewriting(content: &str, skip_packages: &SkipPackages) -> bool {
    // "vite" also matches "vitest" as a substring, covering both packages
    if (!skip_packages.skip_vite || !skip_packages.skip_vitest) && content.contains("vite") {
        return true;
    }
    // When only skip_vite is set, we still need to catch @vitest/ scoped packages
    if !skip_packages.skip_vitest && content.contains("@vitest/") {
        return true;
    }
    if !skip_packages.skip_tsdown && content.contains("tsdown") {
        return true;
    }
    if !skip_packages.skip_oxfmt && content.contains("oxfmt") {
        return true;
    }
    // Covers the bare `oxlint` specifier plus `@oxlint/plugins` and
    // `oxlint/plugins-dev`, which all contain it as a substring.
    if !skip_packages.skip_oxlint && content.contains("oxlint") {
        return true;
    }
    false
}

/// Rewrite imports in content from vite/vitest to vite-plus
///
/// This is the internal function that performs the actual rewrite using ast-grep.
/// Packages that are in peerDependencies or dependencies will be skipped.
#[cfg(test)]
fn rewrite_import_content(
    content: &str,
    skip_packages: &SkipPackages,
) -> Result<RewriteResult, Error> {
    rewrite_import_content_full(content, skip_packages, false, true, None)
}

fn rewrite_import_content_full(
    content: &str,
    skip_packages: &SkipPackages,
    preserve_unscoped_vitest: bool,
    vite_config_file: bool,
    filename: Option<&str>,
) -> Result<RewriteResult, Error> {
    // Fast path: skip AST parsing if the file doesn't contain any target strings
    if !content_may_need_rewriting(content, skip_packages) {
        return Ok(RewriteResult {
            content: content.to_string(),
            updated: false,
            preserved_vitest: false,
            warnings: Vec::new(),
        });
    }

    let mut new_content = content.to_string();
    let mut updated = false;
    let mut preserved_vitest = false;

    // Apply vite rules if not skipped (using pre-parsed rules). Issue #2004:
    // they apply only in config entry files; every other file keeps its `vite`
    // specifiers, including `declare module 'vite'` augmentations (see the
    // comment in `rewrite_import`).
    if !skip_packages.skip_vite && vite_config_file {
        let vite_content = ast_grep::apply_loaded_rules(&new_content, &*PARSED_VITE_RULES);
        if vite_content != new_content {
            new_content = vite_content;
            updated = true;
        }
    }

    // Apply vitest rules if not skipped (using pre-parsed rules)
    if !skip_packages.skip_vitest {
        let vitest_rules = if preserve_unscoped_vitest {
            preserved_vitest = has_unscoped_vitest_import(&new_content);
            &*PARSED_VITEST_RULES_WITHOUT_UNSCOPED
        } else {
            &*PARSED_VITEST_RULES
        };
        // A kept browser package keeps its live entries; other Vitest imports still rewrite.
        let vitest_rules = vitest_rules.iter().filter(|rule| {
            !vitest_browser_rule_package(rule)
                .is_some_and(|package| skip_packages.keeps_vitest_browser_package(package))
        });
        let vitest_content = ast_grep::apply_loaded_rules(&new_content, vitest_rules.clone());
        let vitest_content = rewrite_jsdoc_imports(&vitest_content, filename, vitest_rules);
        if vitest_content != new_content {
            new_content = vitest_content;
            updated = true;
        }
        if !preserve_unscoped_vitest && !skip_packages.skip_vitest_declarations {
            if let Some(moved) = move_vitest_declarations(&new_content, filename) {
                new_content = moved;
                updated = true;
            }
        }
    }

    // Apply tsdown rules if not skipped (using pre-parsed rules)
    if !skip_packages.skip_tsdown {
        let tsdown_content = ast_grep::apply_loaded_rules(&new_content, &*PARSED_TSDOWN_RULES);
        if tsdown_content != new_content {
            new_content = tsdown_content;
            updated = true;
        }
    }

    let oxc_content = rewrite_oxc_imports(&new_content, skip_packages);
    if oxc_content != new_content {
        new_content = oxc_content;
        updated = true;
    }

    // Apply reference type rewriting (/// <reference types="..." />)
    // These cannot be handled by ast-grep because they are parsed as comments.
    // `vite` reference directives are pass-through type surfaces, so they
    // follow the Issue #2004 config-file scoping (unlike the augmentations).
    let reference_skip_packages =
        SkipPackages { skip_vite: skip_packages.skip_vite || !vite_config_file, ..*skip_packages };
    updated |= rewrite_reference_types(
        &mut new_content,
        &reference_skip_packages,
        preserve_unscoped_vitest,
        &mut preserved_vitest,
    );

    // Merge adjacent duplicate imports that the per-statement ast-grep rules
    // above create when two imports end up referencing the same module. Only
    // run when the rules actually changed something, so files that merely
    // already happen to have duplicate imports are left untouched.
    if updated
        && let Some(merged) = import_merge::merge_duplicate_imports(content, &new_content, filename)
    {
        new_content = merged;
    }

    Ok(RewriteResult { content: new_content, updated, preserved_vitest, warnings: Vec::new() })
}

/// Apply the oxfmt rules and the Oxlint JS-plugin API rules if not skipped (using pre-parsed
/// rules). Unlike `vite`, these are NOT scoped to config entry files: the imports that break
/// live in the plugin and rule sources themselves.
fn rewrite_oxc_imports(content: &str, skip_packages: &SkipPackages) -> String {
    let mut content = content.to_string();
    if !skip_packages.skip_oxfmt && content.contains("oxfmt") {
        content = ast_grep::apply_loaded_rules(&content, &*PARSED_OXFMT_RULES);
    }
    if !skip_packages.skip_oxlint && content.contains("oxlint") {
        content = ast_grep::apply_loaded_rules(&content, &*PARSED_OXLINT_PLUGIN_RULES);
    }
    content
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use tempfile::tempdir;

    use super::*;

    fn write_pack_fixture(root: &Path, relative: &str, content: &str) {
        let file = root.join(relative);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, content).unwrap();
    }

    #[test]
    fn finds_only_owners_of_vitest_imports_retained_by_the_rule() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let config = ImportRuleConfig::from_json(
            r#"{
            "enabled": true,
            "overrides": [
                { "files": ["./templates/**"], "excludeFiles": [], "enabled": false },
                { "files": ["templates/managed/**"], "excludeFiles": [], "enabled": true }
            ]
        }"#,
        )
        .unwrap();
        write_pack_fixture(root, "package.json", "{}");
        write_pack_fixture(root, "app.ts", "import 'vitest';");
        // Both source files in templates/static contribute to the same package.
        write_pack_fixture(
            root,
            "templates/static/src/browser.ts",
            "import '@vitest/browser/context';\nimport '@vitest/browser-preview/provider';",
        );
        let vitest = &["vitest"];
        let browser = &["@vitest/browser"];
        let preview = &["@vitest/browser-preview"];
        let combined: &[&str] = &["vitest", "@vitest/browser", "@vitest/browser-preview"];
        let mut expected = BTreeMap::new();
        for (package, source, dependencies) in [
            ("static", "import { test } from 'vitest';", combined),
            ("export", "export type { TestProject } from 'vitest/node';", vitest),
            ("require", "const config = require('vitest/config');", vitest),
            ("dynamic", "const tests = import('vitest');", vitest),
            ("type", "type V = typeof import('vitest');", vitest),
            ("directive", "/// <reference types='vitest/globals' />", vitest),
            ("managed", "import 'vitest';", &[]),
            ("scoped", "import '@vitest/browser';", browser),
            ("context", "export { page } from '@vitest/browser/context';", browser),
            ("browser_type", "type Browser = typeof import('@vitest/browser/matchers');", browser),
            ("browser_require", "const browser = require('@vitest/browser/client');", browser),
            ("browser_reference", "/// <reference types='@vitest/browser/locators' />", browser),
            ("preview", "import { preview } from '@vitest/browser-preview';", preview),
            (
                "preview_context",
                "const context = import('@vitest/browser-preview/context');",
                preview,
            ),
            (
                "preview_reference",
                "/// <reference types='@vitest/browser-preview/provider' />",
                preview,
            ),
            ("browser_direct_provider", "import '@vitest/browser-playwright';", &[]),
            ("preview_prefix", "import '@vitest/browser-preview-extra/context';", &[]),
            (
                "preview_reference_prefix",
                "/// <reference types='@vitest/browser-preview-extra' />",
                &[],
            ),
            ("browser_text", "const example = \"import('@vitest/browser/context')\";", &[]),
            ("export_value", "export default '@vitest/browser';", &[]),
            ("declaration", "const a = () => <b>it's</b>;\ndeclare module 'vitest' {}", vitest),
            ("browser_declaration", "declare module '@vitest/browser/context' {}", browser),
            ("text", "// import 'vitest';\nconst example = \"import('vitest')\";", &[]),
        ] {
            let dir = root.join("templates").join(package);
            write_pack_fixture(&dir, "package.json", "{}");
            write_pack_fixture(&dir, "src/test.tsx", source);
            if !dependencies.is_empty() {
                expected.insert(dir, dependencies.iter().copied().collect());
            }
        }
        assert_eq!(find_retained_vitest_packages(root, &config).unwrap(), expected);
    }

    #[test]
    fn finds_oxc_references_that_the_rewrite_leaves_alone() {
        let lint = &["oxlint"];
        let fmt = &["oxfmt"];
        for (source, expected) in [
            ("import { defineConfig } from 'oxlint';", &lint[..]),
            ("import { defineConfig, defineRule } from \"oxlint\";", lint),
            ("import oxlint from 'oxlint';", lint),
            ("import * as oxlint from 'oxlint';", lint),
            ("import 'oxlint';", lint),
            ("export * from 'oxlint';", lint),
            ("const { RuleTester } = require('oxlint/plugins-dev');", lint),
            ("const file = require.resolve('oxlint/package.json');", lint),
            ("const lint = await import(/* lazy */ 'oxlint');", lint),
            ("/** @type {import('oxlint').OxlintConfig} */\nexport default {};", lint),
            ("declare module 'oxlint' {}", lint),
            ("/// <reference types=\"oxlint\" />", lint),
            ("import { defineRule } from 'oxlint';", &[]),
            ("import { RuleTester } from 'oxlint/plugins-dev';", &[]),
            ("import { defineRule } from '@oxlint/plugins';", &[]),
            ("import x from 'oxlint-tsgolint';", &[]),
            ("spawnSync('oxlint');", &[]),
            ("import { defineConfig } from 'oxfmt';", fmt),
            ("const { format } = require('oxfmt');", fmt),
            ("import { format } from 'oxfmt';", &[]),
            ("import type { OxfmtConfig } from 'oxfmt';", &[]),
        ] {
            assert_eq!(
                retained_oxc_packages(source, Some(&SkipPackages::default())),
                expected.iter().copied().collect(),
                "{source}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn keeps_oxc_packages_for_paths_that_the_scan_cannot_read() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempdir().unwrap();
        let root = temp.path();
        for dir in ["", "app", "ignored", "lib"] {
            write_pack_fixture(&root.join(dir), "package.json", "{}");
        }
        write_pack_fixture(root, "app/.cache/index.js", "");
        write_pack_fixture(root, "lib/App.vue", "");
        write_pack_fixture(root, "ignored/.gitignore", ".cache/\n");
        write_pack_fixture(root, "ignored/.cache/index.js", "");
        let paths = ["app/.cache", "lib/App.vue", "ignored/.cache"].map(|path| root.join(path));
        for path in &paths {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o000)).unwrap();
        }
        // The superuser can read every path.
        let applies = std::fs::read_dir(&paths[0]).is_err();
        let result = find_retained_oxc_packages(root, &RewriteImportsOptions::default());
        for path in &paths {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        if !applies {
            return;
        }

        let RetainedOxcPackages { owners, mut unreadable } = result.unwrap();
        unreadable.sort();
        assert_eq!(unreadable, paths[..2]);
        let both = BTreeSet::from(["oxlint", "oxfmt"]);
        assert_eq!(
            owners,
            BTreeMap::from([(root.join("app"), both.clone()), (root.join("lib"), both)])
        );
    }

    #[test]
    fn groups_retained_oxc_references_by_manifest_with_the_skips_of_the_rewrite() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let plugin_api = "import { defineRule } from 'oxlint';\nimport { format } from 'oxfmt';\n";
        for (dir, file) in [
            ("", "app.ts"),
            ("off", "off.ts"),
            ("owner", "plugin.ts"),
            ("unmanaged", "format.ts"),
            ("node_modules/lib", "index.ts"),
            // An ignore file adds this hidden directory to the rewrite.
            ("included", ".tools/plugin.ts"),
            // The rewrite does not cover the files below, so both references stay.
            ("hidden", ".oxlint/plugin.ts"),
            ("hidden", ".git/hooks/index.js"),
            ("component", "App.vue"),
            (".github/scripts", "release.mjs"),
        ] {
            write_pack_fixture(&root.join(dir), "package.json", "{}");
            write_pack_fixture(&root.join(dir), file, plugin_api);
        }
        write_pack_fixture(
            root,
            "unmanaged/package.json",
            r#"{ "devDependencies": { "oxfmt": "*" } }"#,
        );
        write_pack_fixture(
            root,
            ".github/scripts/package.json",
            r#"{ "dependencies": { "@actions/core": "*" } }"#,
        );
        write_pack_fixture(
            root,
            "config/oxlint.config.ts",
            "import { defineConfig } from 'oxlint';",
        );
        write_pack_fixture(root, "included/.gitignore", "!.tools\n");
        let options = RewriteImportsOptions {
            import_rule: ImportRuleConfig::from_json(
                r#"{
                "enabled": true,
                "overrides": [{ "files": ["off/**"], "excludeFiles": [], "enabled": false }]
            }"#,
            )
            .unwrap(),
            oxlint_owner_dirs: vec![root.join("owner")],
            project_dirs: Some(
                ["", "off", "owner", "included", "hidden", "component"]
                    .map(|dir| root.join(dir))
                    .to_vec(),
            ),
            ..Default::default()
        };

        let RetainedOxcPackages { owners: retained, unreadable } =
            find_retained_oxc_packages(root, &options).unwrap();
        assert!(unreadable.is_empty());

        // The scan reports exactly the files that still name a package after the rewrite.
        rewrite_imports_in_directory_with_options(root, options).unwrap();
        let read = |file: &str| std::fs::read_to_string(root.join(file)).unwrap();
        for file in ["app.ts", "included/.tools/plugin.ts"] {
            assert!(!RE_OXC_REFERENCE.is_match(&read(file)), "{file}");
        }
        let mut expected = BTreeMap::from([(root.to_path_buf(), BTreeSet::from(["oxlint"]))]);
        for (dir, file) in [
            ("off", "off.ts"),
            ("owner", "plugin.ts"),
            ("unmanaged", "format.ts"),
            ("hidden", ".oxlint/plugin.ts"),
            ("component", "App.vue"),
            (".github/scripts", "release.mjs"),
        ] {
            let content = read(&format!("{dir}/{file}"));
            let names: BTreeSet<_> = ["oxlint", "oxfmt"]
                .into_iter()
                .filter(|name| content.contains(&format!("from '{name}'")))
                .collect();
            expected.insert(root.join(dir), names);
        }
        assert_eq!(expected[&root.join("off")], BTreeSet::from(["oxlint"]));
        assert_eq!(expected[&root.join("unmanaged")], BTreeSet::from(["oxfmt"]));
        for dir in ["hidden", "component", ".github/scripts"] {
            assert_eq!(expected[&root.join(dir)], BTreeSet::from(["oxlint", "oxfmt"]), "{dir}");
        }
        assert_eq!(retained, expected);
    }

    #[test]
    fn scans_project_sources_but_skips_installed_packages_with_no_gitignore() {
        let temp = tempdir().unwrap();
        let root = temp.path().join("node_modules/project");
        write_pack_fixture(&root, "package.json", "{}");
        write_pack_fixture(&root, "test.ts", "import 'vitest';");
        write_pack_fixture(&root, "node_modules/library/package.json", "{}");
        write_pack_fixture(&root, "node_modules/library/test.ts", "import '@vitest/browser';");

        let config = ImportRuleConfig::from_json(r#"{"enabled": false, "overrides": []}"#).unwrap();
        assert_eq!(
            find_retained_vitest_packages(&root, &config).unwrap(),
            BTreeMap::from([(root, BTreeSet::from(["vitest"]))])
        );
    }

    #[test]
    fn rewrite_leaves_installed_packages_without_gitignore() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        write_pack_fixture(root, "src/app.test.ts", "import { test } from 'vitest';\n");
        write_pack_fixture(root, "node_modules/some-lib/package.json", r#"{"name":"some-lib"}"#);
        write_pack_fixture(
            root,
            "node_modules/some-lib/index.js",
            "import { test } from 'vitest';\n",
        );

        let result = rewrite_imports_in_directory(root).unwrap();

        assert_eq!(result.modified_files, vec![root.join("src/app.test.ts")]);
        assert_eq!(
            std::fs::read_to_string(root.join("node_modules/some-lib/index.js")).unwrap(),
            "import { test } from 'vitest';\n",
        );
    }

    #[test]
    fn disabled_import_rule_keeps_the_independent_tsdown_rewrites() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let source = r#"/// <reference types="vitest/globals" />
/// <reference types="tsdown/client" />
import { defineConfig } from 'vite';
import { test } from 'vitest';
import { definePlugin } from '@oxlint/plugins';
import { defineConfig as pack } from 'tsdown';
"#;
        write_pack_fixture(root, "package.json", r#"{"devDependencies":{"tsdown":"*"}}"#);
        write_pack_fixture(root, "vite.config.mjs", source);
        write_pack_fixture(root, "plugin/package.json", r#"{"peerDependencies":{"tsdown":"*"}}"#);
        write_pack_fixture(root, "plugin/vite.config.mjs", source);

        let result = rewrite_imports_in_directory_with_options(
            root,
            RewriteImportsOptions {
                import_rule: ImportRuleConfig::from_json(r#"{"enabled":false,"overrides":[]}"#)
                    .unwrap(),
                ..RewriteImportsOptions::default()
            },
        )
        .unwrap();

        assert_eq!(result.modified_files, [root.join("vite.config.mjs")]);
        assert_eq!(
            std::fs::read_to_string(root.join("vite.config.mjs")).unwrap(),
            source.replace("tsdown", "vite-plus/pack")
        );
        assert_eq!(std::fs::read_to_string(root.join("plugin/vite.config.mjs")).unwrap(), source);
    }

    #[test]
    fn disabled_import_rule_keeps_the_independent_oxfmt_rewrites() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let source = r#"import { format } from 'oxfmt';
"#;
        write_pack_fixture(
            root,
            "package.json",
            r#"{"dependencies":{"tsdown":"*"},"devDependencies":{"oxfmt":"*"}}"#,
        );
        write_pack_fixture(root, "format.ts", source);
        let kept_source = format!("{source}import {{ build }} from 'tsdown';\n");
        for field in ["dependencies", "optionalDependencies", "peerDependencies"] {
            write_pack_fixture(
                root,
                &format!("{field}/package.json"),
                &format!(
                    r#"{{"{field}":{{"oxfmt":"*"}},"devDependencies":{{"oxfmt":"*","tsdown":"*"}}}}"#
                ),
            );
            write_pack_fixture(root, &format!("{field}/format.ts"), &kept_source);
        }

        let result = rewrite_imports_in_directory_with_options(
            root,
            RewriteImportsOptions {
                import_rule: ImportRuleConfig::from_json(r#"{"enabled":false,"overrides":[]}"#)
                    .unwrap(),
                ..RewriteImportsOptions::default()
            },
        )
        .unwrap();

        assert!(result.errors.is_empty());
        assert_eq!(
            std::fs::read_to_string(root.join("format.ts")).unwrap(),
            source.replace("oxfmt", "vite-plus/fmt")
        );
        for field in ["dependencies", "optionalDependencies", "peerDependencies"] {
            assert_eq!(
                std::fs::read_to_string(root.join(field).join("format.ts")).unwrap(),
                kept_source.replace("tsdown", "vite-plus/pack")
            );
        }
    }

    #[test]
    fn packages_outside_the_migration_keep_the_tools_they_declare() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let source =
            "import { format } from 'oxfmt';\nimport { defineConfig } from 'tsdown/config';\n";
        let manifest = r#"{"devDependencies":{"oxfmt":"*","tsdown":"*"}}"#;
        for (dir, package_json) in [
            ("packages/app", manifest),
            ("packages/fixtures", manifest),
            // Migration removes the root tools that these scripts use.
            ("scripts", r#"{"type":"commonjs"}"#),
        ] {
            write_pack_fixture(root, &format!("{dir}/package.json"), package_json);
            write_pack_fixture(root, &format!("{dir}/format.ts"), source);
        }
        write_pack_fixture(root, "package.json", manifest);

        let result = rewrite_imports_in_directory_with_options(
            root,
            RewriteImportsOptions {
                project_dirs: Some(vec![root.to_path_buf(), root.join("packages/app")]),
                ..RewriteImportsOptions::default()
            },
        )
        .unwrap();

        let read = |file: &str| std::fs::read_to_string(root.join(file)).unwrap();
        let rewritten =
            source.replace("oxfmt", "vite-plus/fmt").replace("tsdown/config", "vite-plus/pack");
        assert!(result.errors.is_empty());
        assert_eq!(read("packages/fixtures/format.ts"), source);
        assert_eq!(read("packages/app/format.ts"), rewritten);
        assert_eq!(read("scripts/format.ts"), rewritten);
    }

    #[test]
    fn separately_installed_packages_in_dot_directories_keep_their_imports() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let source = "import { test } from 'vitest';\n";
        let manifest = r#"{"devDependencies":{"vitest":"*"}}"#;
        for (dir, package_json) in [
            (".github/actions/member", manifest),
            (".github/scripts/board", manifest),
            // These scripts use the packages of the root.
            (".github/scripts/release", r#"{"type":"module"}"#),
        ] {
            write_pack_fixture(root, &format!("{dir}/package.json"), package_json);
            write_pack_fixture(root, &format!("{dir}/index.test.ts"), source);
        }
        write_pack_fixture(root, "package.json", manifest);

        rewrite_imports_in_directory_with_options(
            root,
            RewriteImportsOptions {
                project_dirs: Some(vec![root.to_path_buf(), root.join(".github/actions/member")]),
                ..RewriteImportsOptions::default()
            },
        )
        .unwrap();

        let read = |dir: &str| {
            std::fs::read_to_string(root.join(".github").join(dir).join("index.test.ts")).unwrap()
        };
        let rewritten = source.replace("vitest", "vite-plus/test");
        assert_eq!(read("scripts/board"), source);
        assert_eq!(read("actions/member"), rewritten);
        assert_eq!(read("scripts/release"), rewritten);
    }

    #[test]
    fn vitest_declarations_follow_the_imports_of_each_package() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let source = "import { expect } from 'vitest';\ndeclare module 'vitest' {}\n";
        let imports = source.replace("from 'vitest'", "from 'vite-plus/test'");
        let all = imports.replace("module 'vitest'", "module 'vite-plus/test'");
        let dev = r#"{"devDependencies":{"vitest":"*"}}"#;
        let cases = [
            ("packages/app", dev, &all),
            ("packages/globals", dev, &imports),
            ("packages/matchers", r#"{"peerDependencies":{"vitest":"*"}}"#, &source.to_owned()),
            // Not in the workspace, but its imports move.
            ("packages/fixture", dev, &all),
            // These scripts use the packages of the root.
            ("scripts", r#"{"type":"module"}"#, &all),
        ];
        for (dir, manifest, _) in cases {
            write_pack_fixture(root, &format!("{dir}/package.json"), manifest);
            write_pack_fixture(root, &format!("{dir}/a.ts"), source);
        }
        write_pack_fixture(root, "package.json", dev);

        rewrite_imports_in_directory_with_options(
            root,
            RewriteImportsOptions {
                kept_vitest_declarations: HashSet::from([root.join("packages/globals/a.ts")]),
                project_dirs: Some(vec![
                    root.to_path_buf(),
                    root.join("packages/app"),
                    root.join("packages/globals"),
                    root.join("packages/matchers"),
                ]),
                ..RewriteImportsOptions::default()
            },
        )
        .unwrap();

        for (dir, _, expected) in cases {
            let content = std::fs::read_to_string(root.join(dir).join("a.ts")).unwrap();
            assert_eq!(&content, expected, "{dir}");
        }
    }

    #[test]
    fn finds_vitest_declarations_and_the_files_that_use_the_test_api() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let declaration = "declare module 'vitest' {}\nexport {};\n";
        for (path, content) in [
            ("package.json", "{}"),
            ("matchers.d.ts", declaration),
            (
                "a.test.ts",
                "import {\n  expect,\n  test as it,\n} from 'vitest';\nit('a', () => expect(1));\n",
            ),
            ("b.test.ts", "import { expect } from 'vitest';\ntest('b', () => expect(1));\n"),
            ("c.js", "/** @type {import('vitest').TestContext} */\nexport let context;\n"),
            ("d.ts", "import type V = require('vitest');\nexport type C = V.TestContext;\n"),
            ("e.vue", "<script>import { vi } from 'vitest';</script>\n"),
            ("f.ts", "export const attested = 1;\n"),
            ("vite.config.ts", "import { defineConfig } from 'vitest/config';\n"),
            // The rewrite skips the package, so its declaration stays without a decision.
            ("matchers/package.json", r#"{"peerDependencies":{"vitest":"*"}}"#),
            ("matchers/index.ts", &format!("import 'vitest';\n{declaration}")),
        ] {
            write_pack_fixture(root, path, content);
        }

        let find = || find_vitest_type_files(root, &RewriteImportsOptions::default()).unwrap();
        let files: Vec<_> = find()
            .into_iter()
            .map(|file| {
                let path = file.path.strip_prefix(root).unwrap().to_string_lossy().into_owned();
                let imports: Vec<_> = file.imports.into_iter().collect();
                (path.replace('\\', "/"), file.declarations, imports, file.may_use_globals)
            })
            .collect();
        let file = |path: &str, declarations: &[&str], imports: &[&str], may_use_globals| {
            let owned = |names: &[&str]| names.iter().copied().map(str::to_owned).collect();
            (path.to_owned(), owned(declarations), owned(imports), may_use_globals)
        };
        assert_eq!(
            files,
            [
                file("a.test.ts", &[], &["vite-plus/test"], false),
                file("b.test.ts", &[], &["vite-plus/test"], true),
                file("c.js", &[], &["vite-plus/test"], false),
                file("d.ts", &[], &["vite-plus/test"], false),
                file("e.vue", &[], &["vitest"], false),
                file("matchers/index.ts", &[], &["vitest"], false),
                file("matchers.d.ts", &["vitest"], &[], false),
            ]
        );

        write_pack_fixture(root, "matchers.d.ts", "");
        write_pack_fixture(root, "matchers/index.ts", "");
        assert_eq!(find(), []);
    }

    fn write_tsdown_fixture(root: &Path, version: &str) {
        write_pack_fixture(
            root,
            "node_modules/tsdown/package.json",
            &serde_json::json!({ "name": "tsdown", "version": version }).to_string(),
        );
    }

    fn write_toolchain_fixture(root: &Path, version: &str) {
        write_pack_fixture(root, "node_modules/vite-plus/package.json", r#"{"version":"1.0.0"}"#);
        write_pack_fixture(
            root,
            "node_modules/vite-plus/dist/toolchain.json",
            &serde_json::json!({
                "schemaVersion": 1,
                "nodes": [{
                    "id": "tsdown", "name": "tsdown", "version": version,
                    "kind": "tool", "delivery": ["bundled"]
                }],
                "edges": []
            })
            .to_string(),
        );
    }

    #[test]
    fn pack_defaults_prefer_the_installed_toolchain_manifest() {
        for (version, legacy) in [("0.22.0", true), ("0.23.0", false), ("invalid", true)] {
            let temp = tempdir().unwrap();
            let root = temp.path();
            write_pack_fixture(root, ".gitignore", "node_modules/\n");
            write_toolchain_fixture(root, version);
            // A direct tsdown installation must not override the CLI's manifest.
            let standalone_version = if legacy { "0.23.0" } else { "0.22.0" };
            write_tsdown_fixture(root, standalone_version);
            write_pack_fixture(root, "apps/server-v2/package.json", "{}");
            write_pack_fixture(
                root,
                "apps/server-v2/vite.config.ts",
                "export default { pack: { entry: ['src/main.ts'], attw: true } };",
            );
            assert!(rewrite_imports_in_directory(root).unwrap().errors.is_empty());
            let actual =
                std::fs::read_to_string(root.join("apps/server-v2/vite.config.ts")).unwrap();
            assert_eq!(actual.contains("resolveDepSubpath: true"), legacy, "{actual}");
            assert_eq!(actual.contains("profile: 'strict'"), legacy, "{actual}");
        }
    }

    #[test]
    fn pack_defaults_do_not_inherit_a_manifest_past_a_local_cli() {
        for local_manifest in [false, true] {
            let temp = tempdir().unwrap();
            let root = temp.path();
            let package = root.join("packages/legacy");
            write_pack_fixture(root, ".gitignore", "node_modules/\n");
            write_toolchain_fixture(root, "0.23.0");
            write_pack_fixture(&package, "package.json", "{}");
            if local_manifest {
                write_toolchain_fixture(&package, "0.22.0");
            } else {
                write_pack_fixture(
                    &package,
                    "node_modules/vite-plus/package.json",
                    r#"{"version":"0.2.0"}"#,
                );
            }
            write_tsdown_fixture(&package, "0.23.0");
            write_pack_fixture(&package, "vite.config.ts", "export default { pack: {} };");
            assert!(rewrite_imports_in_directory(root).unwrap().errors.is_empty());
            let actual = std::fs::read_to_string(package.join("vite.config.ts")).unwrap();
            assert!(actual.contains("resolveDepSubpath: true"), "{actual}");
        }
    }

    #[test]
    fn pack_configs_written_for_old_tsdown_keep_the_js_extension() {
        let standalone =
            "import { defineConfig } from 'tsdown';\nexport default defineConfig({ dts: true });";
        let bundled = standalone.replace("'tsdown'", "'vite-plus/pack'");
        let pack = "export default { pack: { dts: true } };";
        for (version, with_vite_plus, file, content, keeps_js) in [
            ("0.15.12", false, "tsdown.config.ts", standalone, true),
            ("0.15.12", false, "packages/app/tsdown.config.ts", standalone, true),
            // Migration moves the options of tsdown.config.json into `pack`.
            ("0.15.12", false, "vite.config.ts", pack, true),
            ("0.15.12", true, "tsdown.config.ts", standalone, true),
            ("0.15.12", true, "tsdown.config.ts", bundled.as_str(), false),
            // `vp pack` already builds a config without an import in a Vite+ project.
            ("0.15.12", true, "tsdown.config.ts", "export default { dts: true };", false),
            ("0.15.12", false, "tsdown.config.ts", "export default { dts: true };", true),
            ("0.15.12", true, "vite.config.ts", pack, false),
            ("0.16.0", false, "tsdown.config.ts", standalone, false),
            ("invalid", false, "tsdown.config.ts", standalone, false),
        ] {
            let temp = tempdir().unwrap();
            let root = temp.path();
            write_pack_fixture(root, ".gitignore", "node_modules/\n");
            write_tsdown_fixture(root, version);
            if with_vite_plus {
                write_toolchain_fixture(root, "0.23.0");
            }
            write_pack_fixture(root, file, content);
            assert!(rewrite_imports_in_directory(root).unwrap().errors.is_empty());
            let actual = std::fs::read_to_string(root.join(file)).unwrap();
            assert_eq!(
                actual.contains("fixedExtension: false"),
                keeps_js,
                "tsdown {version}, Vite+ installed: {with_vite_plus}, {file}: {actual}"
            );
        }
    }

    #[test]
    fn packages_keep_the_fixed_extension_of_the_workspace_config() {
        let import = "import { defineConfig } from 'tsdown';\n";
        for (options, script, keeps_js) in [
            ("{ workspace: 'packages/*' }", "tsdown", true),
            ("{ workspace: 'packages/*', fixedExtension: false }", "tsdown", true),
            ("{ workspace: true, fixedExtension: true }", "tsdown", false),
            ("{ workspace: packages, fixedExtension: isLibrary }", "tsdown", false),
            ("{ workspace: { include: ['packages/*'] }, fixedExtension: true }", "tsdown", false),
            ("() => [{ ...{ fixedExtension: true }, workspace: ['packages/*'] }]", "tsdown", false),
            (
                "() => { const shared = { fixedExtension: true }; return [{ ...shared, workspace: true }]; }",
                "tsdown",
                false,
            ),
            // The packages inherit from the first config only.
            (
                "[{ workspace: ['packages/*'] }, { entry: 'cli.ts', fixedExtension: true }]",
                "tsdown",
                true,
            ),
            ("{ workspace: false, fixedExtension: true }", "tsdown", true),
            ("{ fixedExtension: true }", "tsdown -W 'packages/*'", false),
            ("{ fixedExtension: true }", "vp pack --workspace", false),
            // Without workspace mode, the root config does not build these packages.
            ("{ fixedExtension: true }", "tsdown -w", true),
        ] {
            for (root_config, content) in [
                ("tsdown.config.ts", format!("{import}export default defineConfig({options});")),
                // Migration moves the options of tsdown.config.json into `pack`.
                ("vite.config.ts", format!("export default {{ pack: {options} }};")),
            ] {
                let temp = tempdir().unwrap();
                let root = temp.path();
                write_tsdown_fixture(root, "0.15.12");
                let manifest = serde_json::json!({ "scripts": { "build": script } });
                write_pack_fixture(root, "package.json", &manifest.to_string());
                write_pack_fixture(root, root_config, &content);
                let packages = ["packages/app", "packages/lib"];
                for package in packages {
                    write_pack_fixture(root, &format!("{package}/package.json"), "{}");
                    write_pack_fixture(
                        root,
                        &format!("{package}/tsdown.config.ts"),
                        &format!("{import}export default defineConfig({{}});"),
                    );
                }
                assert!(rewrite_imports_in_directory(root).unwrap().errors.is_empty());
                for package in packages {
                    let config = root.join(package).join("tsdown.config.ts");
                    let actual = std::fs::read_to_string(config).unwrap();
                    assert_eq!(
                        actual.contains("fixedExtension: false"),
                        keeps_js,
                        "{package}, {root_config}, {script}: {options}"
                    );
                }
            }
        }
    }

    #[test]
    fn pack_defaults_follow_the_original_config_toolchain() {
        for (extension, bundled_import, standalone_import) in [
            (
                "ts",
                "import { defineConfig } from 'vite-plus/pack';",
                "import { defineConfig } from 'tsdown';",
            ),
            (
                "cts",
                "const { defineConfig } = require('vite-plus/pack');",
                "const { defineConfig } = require('tsdown');",
            ),
            (
                "mts",
                "const { defineConfig } = await import('vite-plus/pack');",
                "const { defineConfig } = await import('tsdown');",
            ),
        ] {
            let temp = tempdir().unwrap();
            let root = temp.path();
            write_pack_fixture(root, ".gitignore", "node_modules/\n");
            write_pack_fixture(
                root,
                "package.json",
                r#"{"scripts":{"build":"vp pack"},"devDependencies":{"vite-plus":"0.2.0"}}"#,
            );
            write_pack_fixture(
                root,
                "node_modules/vite-plus/package.json",
                r#"{"name":"vite-plus","version":"0.2.0"}"#,
            );
            write_pack_fixture(
                root,
                "node_modules/vite/package.json",
                r#"{"name":"@voidzero-dev/vite-plus-core","version":"0.2.0"}"#,
            );
            write_tsdown_fixture(root, "0.23.0");
            write_pack_fixture(
                root,
                "packages/standalone/package.json",
                r#"{"scripts":{"build":"tsdown"},"devDependencies":{"tsdown":"0.23.0"}}"#,
            );
            let body =
                "export default defineConfig({ entry: ['src/index.ts'], dts: true, attw: true });";
            let filename = format!("tsdown.config.{extension}");
            write_pack_fixture(root, &filename, &format!("{bundled_import}\n{body}"));
            write_pack_fixture(
                root,
                "vite.config.ts",
                &format!(
                    "import config from './{filename}';\nimport {{ defineConfig }} from 'vite-plus';\nexport default defineConfig({{ pack: config }});"
                ),
            );
            let standalone_file = format!("packages/standalone/{filename}");
            write_pack_fixture(
                root,
                &standalone_file,
                &format!(
                    "// Migration will rewrite imports to 'vite-plus/pack'.\n{standalone_import}\n{body}"
                ),
            );

            assert!(rewrite_imports_in_directory(root).unwrap().errors.is_empty());
            for (file, legacy) in [(&filename, true), (&standalone_file, false)] {
                let actual = std::fs::read_to_string(root.join(file)).unwrap();
                assert!(actual.contains("vite-plus/pack"), "{file}: {actual}");
                assert_eq!(actual.contains("resolveDepSubpath: true"), legacy, "{file}: {actual}");
                assert_eq!(actual.contains("profile: 'strict'"), legacy, "{file}: {actual}");
            }

            // The final install upgrades the bundled toolchain before another migration.
            write_toolchain_fixture(root, "0.23.0");
            assert!(rewrite_imports_in_directory(root).unwrap().modified_files.is_empty());
        }
    }

    #[test]
    fn pack_defaults_follow_the_installed_tsdown_version() {
        for (version, legacy) in [
            ("0.22.9", true),
            ("0.23.0", false),
            ("v0.23.0", false),
            ("0.23.0+build.1", false),
            ("0.23.0-beta.1", true),
            ("0.24.0", false),
            ("1.0.0", false),
            ("invalid", true),
        ] {
            for package in ["vite-plus", "tsdown"] {
                let temp = tempdir().unwrap();
                let root = temp.path();
                write_pack_fixture(root, ".gitignore", "node_modules/\n");
                write_pack_fixture(root, "package.json", "{}");
                if package == "tsdown" {
                    write_tsdown_fixture(root, version);
                } else {
                    write_toolchain_fixture(root, version);
                }
                // Cover catalog dependencies with packages installed at the workspace root.
                write_pack_fixture(
                    root,
                    "apps/server-v2/package.json",
                    r#"{"devDependencies":{"vite-plus":"catalog:"}}"#,
                );
                let config = "import { defineConfig } from 'vite-plus';\nexport default defineConfig({ pack: { entry: ['src/main.ts'], format: ['esm'], attw: true } });\n";
                write_pack_fixture(root, "apps/server-v2/vite.config.ts", config);
                write_pack_fixture(
                    root,
                    "apps/server-v2/tsdown.config.ts",
                    "export default { entry: ['src/main.ts'], attw: {} };",
                );
                let result = rewrite_imports_in_directory(root).unwrap();
                assert!(result.errors.is_empty());
                let actual =
                    std::fs::read_to_string(root.join("apps/server-v2/vite.config.ts")).unwrap();
                assert_eq!(
                    actual.contains("resolveDepSubpath: true"),
                    legacy,
                    "{package}@{version}: {actual}"
                );
                assert_eq!(actual.contains("profile: 'strict'"), legacy, "{actual}");
                let standalone =
                    std::fs::read_to_string(root.join("apps/server-v2/tsdown.config.ts")).unwrap();
                assert_eq!(standalone.contains("resolveDepSubpath: true"), legacy, "{standalone}");
                assert_eq!(standalone.contains("profile: 'strict'"), legacy, "{standalone}");
                if !legacy {
                    assert_eq!(actual, config);
                    assert!(result.modified_files.is_empty());
                }
                assert!(rewrite_imports_in_directory(root).unwrap().modified_files.is_empty());
            }
        }
    }

    #[test]
    fn pack_defaults_use_workspace_local_versions_and_config_tool() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        write_pack_fixture(root, ".gitignore", "node_modules/\n");
        write_pack_fixture(root, "package.json", "{}");
        write_toolchain_fixture(root, "0.23.0");
        write_toolchain_fixture(&root.join("packages/legacy"), "0.22.0");
        write_tsdown_fixture(root, "0.22.0");
        for package in ["modern", "legacy"] {
            write_pack_fixture(root, &format!("packages/{package}/package.json"), "{}");
            write_pack_fixture(
                root,
                &format!("packages/{package}/vite.config.ts"),
                "export default { pack: { entry: ['src/index.ts'] } };",
            );
        }
        write_pack_fixture(root, "tsdown.config.ts", "export default { entry: ['src/index.ts'] };");
        assert!(rewrite_imports_in_directory(root).unwrap().errors.is_empty());
        for (file, legacy) in [
            ("packages/modern/vite.config.ts", false),
            ("packages/legacy/vite.config.ts", true),
            ("tsdown.config.ts", true),
        ] {
            let actual = std::fs::read_to_string(root.join(file)).unwrap();
            assert_eq!(actual.contains("resolveDepSubpath: true"), legacy, "{file}: {actual}");
        }
    }

    #[test]
    fn pack_defaults_do_not_read_installs_outside_the_migration_root() {
        let temp = tempdir().unwrap();
        write_toolchain_fixture(temp.path(), "0.23.0");
        write_pack_fixture(temp.path(), "project/package.json", "{}");
        write_pack_fixture(
            temp.path(),
            "project/vite.config.ts",
            "export default { pack: { entry: ['src/index.ts'] } };",
        );
        let root = temp.path().join("project");
        assert!(rewrite_imports_in_directory(&root).unwrap().errors.is_empty());
        let actual = std::fs::read_to_string(root.join("vite.config.ts")).unwrap();
        assert!(actual.contains("resolveDepSubpath: true"));
    }

    #[test]
    fn reports_unchanged_pack_configs_that_need_manual_migration() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("vite.config.ts");
        let content = "export default { pack: { external: externalOptions, deps: { skipNodeModulesBundle: true }, bundle: false, dts: { tsgo: true } } };";
        std::fs::write(&file, content).unwrap();
        let result = rewrite_imports_in_directory(temp.path()).unwrap();
        assert!(result.modified_files.is_empty());
        assert!(result.errors.is_empty());
        assert_eq!(result.warnings.len(), 1);
        assert_eq!(result.warnings[0].0, file);
        assert!(result.warnings[0].1.contains("Migrate this pack config manually"));
        assert_eq!(std::fs::read_to_string(file).unwrap(), content);
    }

    #[test]
    fn warns_about_skip_node_modules_bundle_that_migration_keeps() {
        let warnings = |package: &str, name: &str, content: &str| {
            let temp = tempfile::tempdir().unwrap();
            std::fs::write(temp.path().join("package.json"), package).unwrap();
            std::fs::write(temp.path().join(name), content).unwrap();
            let result = rewrite_imports_in_directory(temp.path()).unwrap();
            assert!(result.errors.is_empty());
            result.warnings.into_iter().map(|(_, message)| message).collect::<Vec<_>>()
        };
        let build = "import { build } from 'tsdown';\n";
        for (name, content) in [
            ("build.ts", format!("{build}await build({{ skipNodeModulesBundle: true }});")),
            // The config that the script loads can set `true`.
            ("build.ts", format!("{build}await build({{ skipNodeModulesBundle: false }});")),
            ("build.ts", format!("{build}await build({{ skipNodeModulesBundle }});")),
            ("build.ts", format!("{build}build({{ deps: {{ 'skipNodeModulesBundle': true }} }});")),
            (
                "vite.config.ts",
                "export default { pack: { skipNodeModulesBundle: node } };".to_owned(),
            ),
            (
                "build.js",
                "const tsdown = require('tsdown');\nconst options = { skipNodeModulesBundle: true };\ntsdown.build(options);".to_owned(),
            ),
            (
                "options.ts",
                "import type { UserConfig } from 'tsdown';\nconst skipNodeModulesBundle = true;\nexport const base: UserConfig = { skipNodeModulesBundle };".to_owned(),
            ),
            (
                "vite.config.ts",
                "export default { pack: { deps: { skipNodeModulesBundle: true, neverBundle: ['a'] } } };"
                    .to_owned(),
            ),
            (
                "vite.config.ts",
                "const deps = { skipNodeModulesBundle: true };\nexport default { pack: { deps } };"
                    .to_owned(),
            ),
            (
                "vite.config.ts",
                "const shared = { deps: { skipNodeModulesBundle: true } };\nexport default { pack() { return { deps: shared.deps }; } };"
                    .to_owned(),
            ),
            (
                "vite.config.ts",
                "const base = { skipNodeModulesBundle: true };\nconst options = { ...base };\nconst pack = [options];\nexport default defineConfig(() => ({ pack }));"
                    .to_owned(),
            ),
        ] {
            let actual = warnings("{}", name, &content);
            assert_eq!(actual.len(), 1, "{content}");
            assert!(actual[0].contains("ignores skipNodeModulesBundle"), "{actual:?}");
        }

        let skip = "await build({ skipNodeModulesBundle: true });";
        for (package, name, content) in [
            (
                "{}",
                "build.ts",
                format!("{build}// skipNodeModulesBundle: true\nawait build({{}});"),
            ),
            ("{}", "build.ts", format!("import {{ build }} from 'tsup';\n{skip}")),
            (
                "{}",
                "tsdown.config.ts",
                "export default { skipNodeModulesBundle: true };".to_owned(),
            ),
            (
                "{}",
                "vite.config.ts",
                "export default { plugins: [lib({ skipNodeModulesBundle: true })], pack: {} };"
                    .to_owned(),
            ),
            (
                "{}",
                "vite.config.ts",
                "const shared = { lib: { skipNodeModulesBundle: true }, deps: {} };\nexport default { plugins: [lib(shared.lib)], pack: { deps: shared.deps } };"
                    .to_owned(),
            ),
            // The package keeps its own tsdown, which can still support the option.
            (r#"{"dependencies":{"tsdown":"^0.22.0"}}"#, "build.ts", format!("{build}{skip}")),
        ] {
            assert!(warnings(package, name, &content).is_empty(), "{content}");
        }
    }

    #[test]
    fn migrate_pack_configs_in_workspace_packages() {
        let temp = tempfile::tempdir().unwrap();
        let package = temp.path().join("packages/library");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(
            temp.path().join("package.json"),
            r#"{"devDependencies":{"vite-plus":"0.2.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            package.join("package.json"),
            r#"{"devDependencies":{"vite-plus":"0.2.0"}}"#,
        )
        .unwrap();
        let vite_config = package.join("vite.config.ts");
        let tsdown_config = package.join("tsdown.config.mts");
        let source_file = package.join("example.ts");
        std::fs::write(&vite_config, "export default { pack: { bundle: false } };").unwrap();
        std::fs::write(&tsdown_config, "export default { publicDir: 'public' };").unwrap();
        let example = "export default { pack: { bundle: false } };";
        std::fs::write(&source_file, example).unwrap();
        let result = rewrite_imports_in_directory(temp.path()).unwrap();
        assert!(result.errors.is_empty());
        assert_eq!(result.modified_files.len(), 2);
        assert!(std::fs::read_to_string(vite_config).unwrap().contains("unbundle: true"));
        assert!(std::fs::read_to_string(tsdown_config).unwrap().contains("copy: 'public'"));
        assert_eq!(std::fs::read_to_string(source_file).unwrap(), example);
        assert!(rewrite_imports_in_directory(temp.path()).unwrap().modified_files.is_empty());
    }

    #[test]
    fn migrate_vite_pack_config_when_package_keeps_tsdown() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(
            temp.path().join("package.json"),
            r#"{"optionalDependencies":{"tsdown":"^0.23.0"},"devDependencies":{"vite-plus":"0.2.0"}}"#,
        )
        .unwrap();
        let vite_config = temp.path().join("vite.config.ts");
        let tsdown_config = temp.path().join("tsdown.config.mts");
        let source_file = temp.path().join("build.ts");
        std::fs::write(&vite_config, "export default { pack: { bundle: false } };").unwrap();
        let tsdown_options = "export default { publicDir: 'public' };";
        std::fs::write(&tsdown_config, tsdown_options).unwrap();
        let source = "import { build } from 'tsdown';";
        std::fs::write(&source_file, source).unwrap();
        let result = rewrite_imports_in_directory(temp.path()).unwrap();
        assert!(result.errors.is_empty());
        assert_eq!(result.modified_files, vec![vite_config.clone()]);
        assert!(std::fs::read_to_string(vite_config).unwrap().contains("unbundle: true"));
        assert_eq!(std::fs::read_to_string(tsdown_config).unwrap(), tsdown_options);
        assert_eq!(std::fs::read_to_string(source_file).unwrap(), source);
    }

    #[test]
    fn test_rewrite_import_content_vite_double_quotes() {
        let vite_config = r#"import { defineConfig } from "vite";

export default defineConfig({
  plugins: [],
});"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [],
});"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_config() {
        let vite_config = r#"import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
  },
});"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    globals: true,
  },
});"#
        );
    }

    #[test]
    fn test_rewrite_import_content_multiple_imports() {
        let vite_config = r#"import { defineConfig, loadEnv, type UserWorkspaceConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
});"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig, loadEnv, type UserWorkspaceConfig } from 'vite-plus';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
});"#
        );
    }

    #[test]
    fn test_rewrite_import_content_already_vite_plus() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
});"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_rewrite_import_content_vite_plus_duplicate_merge() {
        let vite_config = r#"import type { Plugin } from 'vite'
import { defineConfig } from 'vite-plus'

const noop = (): Plugin => ({ name: 'noop' })

export default defineConfig({
  plugins: [noop()],
});
"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig, type Plugin } from 'vite-plus';

const noop = (): Plugin => ({ name: 'noop' })

export default defineConfig({
  plugins: [noop()],
});
"#
        );
    }

    #[test]
    fn test_rewrite_import_content_duplicate_merge_preserves_other_content() {
        let input = "import { defineConfig } from 'vite';\nconst keep = 1;\nimport type { Plugin } from 'vite-plus';\nimport { a } from 'other';\nimport { b } from 'other';";
        let result = rewrite_import_content(input, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, input.replace("'vite'", "'vite-plus'"));
    }

    #[test]
    fn test_rewrite_import_content_preserves_existing_duplicate_imports() {
        let imports =
            "import { defineConfig } from 'vite-plus';\nimport type { Plugin } from 'vite-plus';";
        let result = rewrite_import_content(imports, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, imports);

        let input = format!("{imports}\nconst test = import('vitest');");
        let result = rewrite_import_content(&input, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, input.replace("'vitest'", "'vite-plus/test'"));
    }

    #[test]
    fn test_rewrite_import_with_file() {
        // Create temporary directory (automatically cleaned up when dropped)
        let temp_dir = tempdir().unwrap();

        let vite_config_path = temp_dir.path().join("vite.config.ts");

        // Write test vite config
        let mut vite_file = std::fs::File::create(&vite_config_path).unwrap();
        write!(
            vite_file,
            r#"import {{ defineConfig }} from 'vite';

export default defineConfig({{
  plugins: [],
}});"#
        )
        .unwrap();

        // Run the rewrite
        let result = rewrite_import(
            &vite_config_path,
            temp_dir.path(),
            &SkipPackages::default(),
            false,
            false,
        )
        .unwrap();

        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
});"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest() {
        let vite_config = r#"import { describe, it, expect } from 'vitest';

describe('test', () => {
  it('should work', () => {
    expect(true).toBe(true);
  });
});"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { describe, it, expect } from 'vite-plus/test';

describe('test', () => {
  it('should work', () => {
    expect(true).toBe(true);
  });
});"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_double_quotes() {
        let vite_config = r#"import { describe, it, expect } from "vitest";

describe('test', () => {});"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { describe, it, expect } from "vite-plus/test";

describe('test', () => {});"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser() {
        let vite_config = r#"import { page } from '@vitest/browser';

export default page;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { page } from 'vite-plus/test/browser';

export default page;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_double_quotes() {
        let vite_config = r#"import { page } from "@vitest/browser";

export default page;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { page } from "vite-plus/test/browser";

export default page;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_playwright() {
        let vite_config = r#"import { playwright } from '@vitest/browser-playwright';

export default playwright;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { playwright } from 'vite-plus/test/browser-playwright';

export default playwright;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_playwright_double_quotes() {
        let vite_config = r#"import { playwright } from "@vitest/browser-playwright";

export default playwright;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { playwright } from "vite-plus/test/browser-playwright";

export default playwright;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_subpath() {
        let vite_config = r#"import { context } from '@vitest/browser/context';

export default context;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { context } from 'vite-plus/test/browser/context';

export default context;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_playwright_subpath() {
        // `@vitest/browser-{provider}/context` maps onto the shared
        // `vite-plus/test/browser/context` export (the provider segment is dropped).
        let vite_config = r#"import { something } from "@vitest/browser-playwright/context";

export default something;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { something } from "vite-plus/test/browser/context";

export default something;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_playwright_provider() {
        // `@vitest/browser-{provider}/provider` maps to the provider entry point
        // under `vite-plus/test/browser/providers/{provider}`.
        let vite_config = r#"import { playwright } from '@vitest/browser-playwright/provider';

export default playwright;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { playwright } from 'vite-plus/test/browser/providers/playwright';

export default playwright;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_preview() {
        let vite_config = r#"import { preview } from '@vitest/browser-preview';

export default preview;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { preview } from 'vite-plus/test/browser-preview';

export default preview;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_preview_subpath() {
        let vite_config = r#"import { something } from "@vitest/browser-preview/context";

export default something;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { something } from "vite-plus/test/browser/context";

export default something;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_preview_provider() {
        let vite_config = r#"import { preview } from '@vitest/browser-preview/provider';

export default preview;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { preview } from 'vite-plus/test/browser/providers/preview';

export default preview;"#
        );
    }

    #[test]
    fn test_restore_legacy_webdriverio_entries() {
        for (source, target) in
            VITEST_V5_ENTRY_POINTS.iter().filter(|(source, _)| source.contains("webdriverio"))
        {
            for template in [
                "import { webdriverio } from 'ENTRY';",
                "export { webdriverio } from 'ENTRY';",
                "export * from 'ENTRY';",
                "const provider = require('ENTRY');",
                "const provider = await import('ENTRY');",
                "/// <reference types='ENTRY' />",
            ] {
                let content = template.replace("ENTRY", source);
                let result = rewrite_import_content(&content, &SkipPackages::default()).unwrap();
                assert_eq!(result.content, template.replace("ENTRY", target), "{source}");
                let repeated =
                    rewrite_import_content(&result.content, &SkipPackages::default()).unwrap();
                assert!(!repeated.updated, "{target}");
            }
        }
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_webdriverio() {
        let vite_config = r#"import { webdriverio } from '@vitest/browser-webdriverio';

export default webdriverio;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_webdriverio_subpath() {
        let vite_config = r#"import { something } from "@vitest/browser-webdriverio/context";

export default something;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_webdriverio_provider() {
        let vite_config = r#"import { webdriverio } from '@vitest/browser-webdriverio/provider';

export default webdriverio;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_flat_subpaths() {
        // `@vitest/browser/{client,locators,matchers,utils}` are exposed by
        // vite-plus at the *bare* `./test/{name}` surface, so the `/browser/`
        // segment must be stripped (the nested `./test/browser/{name}` keys
        // do NOT exist in the exports map → ERR_PACKAGE_PATH_NOT_EXPORTED).
        for (sub, expected) in [
            ("client", "vite-plus/test/client"),
            ("locators", "vite-plus/test/locators"),
            ("matchers", "vite-plus/test/matchers"),
            ("utils", "vite-plus/test/utils"),
        ] {
            let single = format!("import x from '@vitest/browser/{sub}';");
            let result = rewrite_import_content(&single, &SkipPackages::default()).unwrap();
            assert!(result.updated, "single-quoted @vitest/browser/{sub} should be rewritten");
            assert_eq!(result.content, format!("import x from '{expected}';"));

            let double = format!("import x from \"@vitest/browser/{sub}\";");
            let result = rewrite_import_content(&double, &SkipPackages::default()).unwrap();
            assert!(result.updated, "double-quoted @vitest/browser/{sub} should be rewritten");
            assert_eq!(result.content, format!("import x from \"{expected}\";"));
        }
    }

    #[test]
    fn test_rewrite_import_content_vitest_browser_context_kept_nested() {
        // `@vitest/browser/context` keeps the nested path — `./test/browser/context`
        // IS exported.
        let vite_config = r#"import { context } from '@vitest/browser/context';"#;
        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"import { context } from 'vite-plus/test/browser/context';"#);
    }

    #[test]
    fn test_rewrite_import_content_vite_subpath() {
        let vite_config = r#"import { ModuleRunner } from 'vite/module-runner';

export default ModuleRunner;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { ModuleRunner } from 'vite-plus/module-runner';

export default ModuleRunner;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vite_rolldown_subpath_is_kept() {
        let vite_config = r#"/// <reference types="vite/rolldown/plugins" />
import "vite/rolldown/plugins";
import { viteAliasPlugin } from 'vite/rolldown/plugins';
import 'vite/rolldown';
export * from "vite/rolldown/utils";
const a = require('vite/rolldown/plugins');
const b = await import('vite/rolldown/plugins');
declare module 'vite/rolldown/plugins' {}
import { ModuleRunner } from 'vite/module-runner';"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            vite_config.replace("'vite/module-runner'", "'vite-plus/module-runner'")
        );
    }

    #[test]
    fn test_rewrite_import_content_vite_subpath_double_quotes() {
        let vite_config = r#"import { ModuleRunner } from "vite/module-runner";

export default ModuleRunner;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { ModuleRunner } from "vite-plus/module-runner";

export default ModuleRunner;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_vitest_subpath() {
        // Test vitest/node subpath
        let vite_config = r#"import { startVitest } from 'vitest/node';

export default startVitest;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { startVitest } from 'vite-plus/test/node';

export default startVitest;"#
        );

        // Removed and unknown subpaths must not produce unpublished Vite+ paths.
        let vite_config = r#"import { somePlugin } from 'vitest/plugins/runner';

export default somePlugin;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_rewrite_import_content_vitest_subpath_double_quotes() {
        let vite_config = r#"import { startVitest } from "vitest/node";

export default startVitest;"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { startVitest } from "vite-plus/test/node";

export default startVitest;"#
        );
    }

    #[test]
    fn test_rewrite_import_content_mixed_imports() {
        // Test multiple different imports in the same file
        let vite_config = r#"import { defineConfig } from 'vite';
import { ModuleRunner } from 'vite/module-runner';
import { describe, it, expect } from 'vitest';
import { startVitest } from 'vitest/node';
import { page } from '@vitest/browser';
import { playwright } from '@vitest/browser-playwright';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
});"#;

        let result = rewrite_import_content(vite_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite-plus';
import { ModuleRunner } from 'vite-plus/module-runner';
import { describe, it, expect } from 'vite-plus/test';
import { startVitest } from 'vite-plus/test/node';
import { page } from 'vite-plus/test/browser';
import { playwright } from 'vite-plus/test/browser-playwright';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
});"#
        );
    }

    #[test]
    fn test_rewrite_imports_in_directory() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Create src directory
        fs::create_dir(temp.path().join("src")).unwrap();

        // Create test files with vite/vitest imports
        fs::write(
            temp.path().join("vite.config.ts"),
            r#"import { defineConfig } from 'vite';
export default defineConfig({});"#,
        )
        .unwrap();

        fs::write(
            temp.path().join("src/test.ts"),
            r#"import { describe, it } from 'vitest';
describe('test', () => {});"#,
        )
        .unwrap();

        // Create a file without vite imports (should be unchanged)
        fs::write(
            temp.path().join("src/utils.ts"),
            r#"export function add(a: number, b: number) {
  return a + b;
}"#,
        )
        .unwrap();

        // Create node_modules (should be ignored)
        fs::create_dir(temp.path().join("node_modules")).unwrap();
        fs::write(
            temp.path().join("node_modules/pkg.ts"),
            r#"import { defineConfig } from 'vite';"#,
        )
        .unwrap();

        // Create .gitignore
        fs::write(temp.path().join(".gitignore"), "node_modules/").unwrap();

        // Run the batch rewrite
        let result = rewrite_imports_in_directory(temp.path()).unwrap();

        // Should have 2 modified files (config.ts and test.ts)
        assert_eq!(result.modified_files.len(), 2);
        // Should have 1 unchanged file (utils.ts)
        assert_eq!(result.unchanged_files.len(), 1);
        // Should have no errors
        assert!(result.errors.is_empty());

        // Verify the files were actually modified
        let config_content = fs::read_to_string(temp.path().join("vite.config.ts")).unwrap();
        assert!(config_content.contains("vite-plus"));

        let test_content = fs::read_to_string(temp.path().join("src/test.ts")).unwrap();
        assert!(test_content.contains("vite-plus/test"));

        // Verify utils.ts was not modified
        let utils_content = fs::read_to_string(temp.path().join("src/utils.ts")).unwrap();
        assert!(!utils_content.contains("vite-plus"));
    }

    #[test]
    fn test_vite_rewrite_scoped_to_config_files() {
        // Issue #2004: `vite` imports must be rewritten ONLY in config entry
        // files. A non-plugin app that declares `vite` only in devDependencies
        // (like packages/cloudflare) must keep its programmatic/type `vite`
        // imports on `vite`, because vite-plus is not a guaranteed superset of
        // vite's surface (`typeof import("vite-plus")` lacks `createBuilder`).
        use std::fs;

        let temp = tempdir().unwrap();
        fs::write(
            temp.path().join("package.json"),
            r#"{"name":"my-app","devDependencies":{"vite":"^7"}}"#,
        )
        .unwrap();
        fs::create_dir(temp.path().join("src")).unwrap();
        // Config entry file: the `vite` import SHOULD be rewritten.
        fs::write(
            temp.path().join("vite.config.ts"),
            "import { defineConfig } from 'vite';\nexport default defineConfig({});",
        )
        .unwrap();
        // Non-config source: programmatic + type `vite` imports MUST be preserved.
        fs::write(
            temp.path().join("src/deploy.ts"),
            "import { createBuilder } from 'vite';\ntype Api = Pick<typeof import('vite'), 'createBuilder'>;\n",
        )
        .unwrap();
        // Only `vite` is scoped: a non-config `vitest` import still rewrites.
        fs::write(temp.path().join("src/app.spec.ts"), "import { describe } from 'vitest';\n")
            .unwrap();

        rewrite_imports_in_directory(temp.path()).unwrap();

        let config = fs::read_to_string(temp.path().join("vite.config.ts")).unwrap();
        assert!(
            config.contains("from 'vite-plus'"),
            "config file `vite` import should be rewritten, got: {config}"
        );

        let deploy = fs::read_to_string(temp.path().join("src/deploy.ts")).unwrap();
        assert!(
            !deploy.contains("vite-plus"),
            "non-config `vite` imports must be preserved, got: {deploy}"
        );
        assert!(deploy.contains("from 'vite'"));
        assert!(deploy.contains("typeof import('vite')"));

        let spec = fs::read_to_string(temp.path().join("src/app.spec.ts")).unwrap();
        assert!(
            spec.contains("from 'vite-plus/test'"),
            "non-config `vitest` import should still be rewritten, got: {spec}"
        );
    }

    #[test]
    fn test_declare_module_vite_preserved_outside_config_files() {
        // A `declare module 'vite'` augmentation outside config files stays on
        // `vite`, like every other `vite` specifier there: through the core
        // alias it reaches the same `@voidzero-dev/vite-plus-core` module whose
        // `UserConfig` types `defineConfig` from `vite-plus`. Users extending
        // vite-plus itself write `declare module 'vite-plus'` by hand.
        use std::fs;

        let temp = tempdir().unwrap();
        fs::write(temp.path().join("package.json"), r#"{"name":"my-app"}"#).unwrap();
        fs::create_dir(temp.path().join("types")).unwrap();
        fs::write(
            temp.path().join("vite.config.ts"),
            "import { defineConfig } from 'vite';\nexport default defineConfig({ myPlugin: {} });",
        )
        .unwrap();
        fs::write(
            temp.path().join("types/vite.d.ts"),
            "import type { Plugin } from 'vite';\ndeclare module 'vite' {\n  interface UserConfig {\n    myPlugin?: object;\n  }\n}\n",
        )
        .unwrap();

        rewrite_imports_in_directory(temp.path()).unwrap();

        let dts = fs::read_to_string(temp.path().join("types/vite.d.ts")).unwrap();
        assert!(
            !dts.contains("vite-plus"),
            "non-config `vite` specifiers (including augmentations) must be preserved, got: {dts}"
        );
        assert!(dts.contains("declare module 'vite'"));
        let config = fs::read_to_string(temp.path().join("vite.config.ts")).unwrap();
        assert!(config.contains("from 'vite-plus'"));
    }

    #[test]
    fn test_preserves_unscoped_vitest_in_nuxt_test_utils_packages() {
        use std::fs;

        let temp = tempdir().unwrap();
        fs::write(
            temp.path().join("package.json"),
            r#"{
  "devDependencies": {
    "@nuxt/test-utils": "4.0.3",
    "vitest": "4.1.9"
  }
}"#,
        )
        .unwrap();
        fs::write(
            temp.path().join("nuxt.spec.ts"),
            r#"import { vi } from 'vitest';
export { expect } from 'vitest';
const runtime = require('vitest');
const dynamic = import('vitest');
import { defineConfig } from 'vitest/config';
import { startVitest } from 'vitest/node';
import { page } from '@vitest/browser/context';
import { mockNuxtImport } from '@nuxt/test-utils/runtime';"#,
        )
        .unwrap();
        fs::write(
            temp.path().join("ordinary.spec.ts"),
            "/// <reference types=\"vitest/globals\" />\nimport { expect } from 'vitest';\n",
        )
        .unwrap();
        // A file whose ONLY upstream vitest reference is a triple-slash
        // directive (no import for ast-grep to see) must still be counted.
        fs::write(
            temp.path().join("refs-only.d.ts"),
            "/// <reference types=\"vitest/globals\" />\nexport {};\n",
        )
        .unwrap();

        let result = rewrite_imports_in_directory_with_options(
            temp.path(),
            RewriteImportsOptions {
                preserve_vitest_in_nuxt_packages: true,
                ..RewriteImportsOptions::default()
            },
        )
        .unwrap();

        assert_eq!(result.preserved_vitest_files.len(), 3);
        assert!(result.preserved_vitest_files.contains(&temp.path().join("nuxt.spec.ts")));
        assert!(result.preserved_vitest_files.contains(&temp.path().join("ordinary.spec.ts")));
        assert!(result.preserved_vitest_files.contains(&temp.path().join("refs-only.d.ts")));
        let refs_only = fs::read_to_string(temp.path().join("refs-only.d.ts")).unwrap();
        assert!(refs_only.contains("types=\"vitest/globals\""));
        let nuxt = fs::read_to_string(temp.path().join("nuxt.spec.ts")).unwrap();
        assert!(nuxt.contains("from 'vitest'"));
        assert!(nuxt.contains("require('vitest')"));
        assert!(nuxt.contains("import('vitest')"));
        assert!(nuxt.contains("from 'vitest/config'"));
        assert!(nuxt.contains("from 'vitest/node'"));
        assert!(nuxt.contains("from 'vite-plus/test/browser/context'"));

        let ordinary = fs::read_to_string(temp.path().join("ordinary.spec.ts")).unwrap();
        assert!(ordinary.contains("from 'vitest'"));
        assert!(ordinary.contains("types=\"vitest/globals\""));
    }

    #[test]
    fn test_nuxt_preservation_requires_declared_test_utils_dependency() {
        use std::fs;

        let temp = tempdir().unwrap();
        fs::write(temp.path().join("package.json"), r#"{"devDependencies":{"vitest":"4"}}"#)
            .unwrap();
        fs::write(
            temp.path().join("nuxt.spec.ts"),
            "import { vi } from 'vitest';\nimport { mockNuxtImport } from '@nuxt/test-utils/runtime';\n",
        )
        .unwrap();

        let result = rewrite_imports_in_directory_with_options(
            temp.path(),
            RewriteImportsOptions {
                preserve_vitest_in_nuxt_packages: true,
                ..RewriteImportsOptions::default()
            },
        )
        .unwrap();

        assert!(result.preserved_vitest_files.is_empty());
        let content = fs::read_to_string(temp.path().join("nuxt.spec.ts")).unwrap();
        assert!(content.contains("from 'vite-plus/test'"));
    }

    #[test]
    fn test_rewrite_imports_in_directory_empty() {
        let temp = tempdir().unwrap();

        let result = rewrite_imports_in_directory(temp.path()).unwrap();

        assert!(result.modified_files.is_empty());
        assert!(result.unchanged_files.is_empty());
        assert!(result.errors.is_empty());
    }

    #[test]
    fn test_rewrite_imports_in_directory_nested() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Create nested directory structure
        fs::create_dir_all(temp.path().join("src/components/Button")).unwrap();
        fs::create_dir_all(temp.path().join("tests/unit")).unwrap();

        // Create files at various depths
        fs::write(
            temp.path().join("vite.config.ts"),
            r#"import { defineConfig } from 'vite';
export default defineConfig({});"#,
        )
        .unwrap();

        fs::write(
            temp.path().join("src/index.ts"),
            r#"import { createServer } from 'vite';
export { createServer };"#,
        )
        .unwrap();

        fs::write(
            temp.path().join("src/components/Button/Button.tsx"),
            r#"import React from 'react';
export const Button = () => <button>Click</button>;"#,
        )
        .unwrap();

        fs::write(
            temp.path().join("tests/unit/app.test.ts"),
            r#"import { describe, it, expect } from 'vitest';
import { page } from '@vitest/browser';

describe('app', () => {
  it('works', () => {
    expect(true).toBe(true);
  });
});"#,
        )
        .unwrap();

        let result = rewrite_imports_in_directory(temp.path()).unwrap();

        // vite.config.ts (vite) and tests/unit/app.test.ts (vitest) are modified.
        // src/index.ts keeps its non-config `vite` import (issue #2004) and
        // Button.tsx has no relevant imports, so both are unchanged.
        assert_eq!(result.modified_files.len(), 2);
        assert_eq!(result.unchanged_files.len(), 2);
        assert!(result.errors.is_empty());

        // The non-config `vite` import (a programmatic API) is preserved.
        let index_content = fs::read_to_string(temp.path().join("src/index.ts")).unwrap();
        assert!(index_content.contains("from 'vite'"));
        assert!(!index_content.contains("vite-plus"));

        // Verify the nested vitest file was modified.
        let test_content = fs::read_to_string(temp.path().join("tests/unit/app.test.ts")).unwrap();
        assert!(test_content.contains("vite-plus/test"));
        assert!(test_content.contains("vite-plus/test/browser"));
    }

    #[test]
    fn test_rewrite_declare_module_vite() {
        let content = r#"declare module 'vite' {
  interface UserConfig {
    runtimeEnv?: RuntimeEnvConfig;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"declare module 'vite-plus' {
  interface UserConfig {
    runtimeEnv?: RuntimeEnvConfig;
  }
}"#
        );
    }

    #[test]
    fn test_rewrite_declare_module_vite_double_quotes() {
        let content = r#"declare module "vite" {
  interface UserConfig {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"declare module "vite-plus" {
  interface UserConfig {
    custom?: boolean;
  }
}"#
        );
    }

    #[test]
    fn test_rewrite_declare_module_vitest() {
        for (module, target) in [
            ("vitest", "vite-plus/test"),
            ("vitest/node", "vite-plus/test/node"),
            ("vitest/browser", "vite-plus/test/browser"),
        ] {
            let content = format!(
                "import '{module}';\ndeclare module '{module}' {{\n  interface A {{}}\n}}\n"
            );
            let result = rewrite_import_content(&content, &SkipPackages::default()).unwrap();
            assert_eq!(result.content, content.replace(module, target));
        }
        for content in [
            "/// <reference types=\"node\" />\ninterface Window {}\ndeclare module 'vitest' {}\n",
            "export {};\ndeclare module 'vitest/config' {}\n",
            "export {};\ndeclare module '@vitest/browser/context' {}\n",
        ] {
            let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
            assert_eq!(result.content, content);
        }
    }

    #[test]
    fn test_declare_module_vitest_after_jsx() {
        let content = "import { test as base } from 'vitest';\n\nexport const Wrapper = ({ children }: Props) => <main>it's {children}</main>;\n\ndeclare module 'vitest' {}\nexport const test = base;\n";
        let rewrite = |content, name| {
            rewrite_import_content_full(content, &SkipPackages::default(), false, false, Some(name))
                .unwrap()
                .content
        };
        assert_eq!(rewrite(content, "a.tsx"), content.replace("'vitest'", "'vite-plus/test'"));
        // The TSX grammar has no `<T>value` casts, so `.ts` files keep the other one.
        let content = "import 'vitest';\nconst a = <Props>{};\ndeclare module 'vitest' {}\n";
        assert_eq!(rewrite(content, "a.ts"), content.replace("'vitest'", "'vite-plus/test'"));
    }

    #[test]
    fn test_declare_module_vitest_loads_the_new_module() {
        let declaration = "declare module 'vitest' {\n  interface A {}\n}\n";
        let moved = "declare module 'vite-plus/test' {\n  interface A {}\n}\n";
        for (before, after) in [
            ("import 'vitest';\n", "import 'vite-plus/test';\n"),
            (
                "import type { A } from 'vitest';\nimport b from './b.js';\n",
                "import type { A } from 'vite-plus/test';\nimport b from './b.js';\n",
            ),
            ("export { a } from 'vitest';\n", "export { a } from 'vite-plus/test';\n"),
            (
                "import type { TestProject } from 'vitest/node';\n",
                "import type { TestProject } from 'vite-plus/test/node';\nimport type {} from 'vite-plus/test';\n",
            ),
            (
                "import a from './a.js'\n",
                "import a from './a.js'\nimport type {} from 'vite-plus/test'\n",
            ),
            (
                "#!/usr/bin/env node\n// Matchers\n// eslint-disable-next-line\nexport {};\n",
                "#!/usr/bin/env node\n// Matchers\nimport type {} from 'vite-plus/test';\n\n// eslint-disable-next-line\nexport {};\n",
            ),
        ] {
            let result = rewrite_import_content(
                &format!("{before}\n{declaration}"),
                &SkipPackages::default(),
            )
            .unwrap();
            assert_eq!(result.content, format!("{after}\n{moved}"), "{before}");
        }
        // Both declarations need an import, and the only export comes last.
        let result = rewrite_import_content(
            "declare module \"vitest\" {}\r\ndeclare module \"vitest/node\" {}\r\nexport {}\r\n",
            &SkipPackages::default(),
        )
        .unwrap();
        assert_eq!(
            result.content,
            "import type {} from \"vite-plus/test\"\r\nimport type {} from \"vite-plus/test/node\"\r\n\r\ndeclare module \"vite-plus/test\" {}\r\ndeclare module \"vite-plus/test/node\" {}\r\nexport {}\r\n"
        );
    }

    #[test]
    fn test_declare_module_vitest_stays_with_the_package_vitest() {
        let content =
            "import { expect } from 'vitest';\ndeclare module 'vitest' {}\nexpect(1).toBe(1);\n";
        for (skip_packages, preserve_unscoped_vitest, expected) in [
            (
                SkipPackages { skip_vitest: true, ..SkipPackages::default() },
                false,
                content.to_owned(),
            ),
            (SkipPackages::default(), true, content.to_owned()),
            (
                SkipPackages { skip_vitest_declarations: true, ..SkipPackages::default() },
                false,
                content.replace("from 'vitest'", "from 'vite-plus/test'"),
            ),
        ] {
            let result = rewrite_import_content_full(
                content,
                &skip_packages,
                preserve_unscoped_vitest,
                true,
                None,
            )
            .unwrap();
            assert_eq!(result.content, expected);
        }
    }

    #[test]
    fn test_rewrite_vitest_type_references() {
        let jsdoc = "/** @import { TestContext } from 'vitest' */\n/**\n * @param {import(\"vitest\").TestContext} a\n * @param {import('vitest/node').Vite} b\n * @param {import('vitest-mock').Mock} c\n */\nexport const f = (a, b, c) => <a>{c}</a>;\n// import('vitest')\n";
        let moved_jsdoc = "/** @import { TestContext } from 'vite-plus/test' */\n/**\n * @param {import(\"vite-plus/test\").TestContext} a\n * @param {import('vite-plus/test/node').Vite} b\n * @param {import('vitest-mock').Mock} c\n */\nexport const f = (a, b, c) => <a>{c}</a>;\n// import('vitest')\n";
        let require = "import type V = require('vitest');\nimport N = require(\"vitest/node\");\nimport C = require('vitest/config');\n";
        let moved_require = "import type V = require('vite-plus/test');\nimport N = require(\"vite-plus/test/node\");\nimport C = require('vite-plus');\n";
        let rewrite = |content: &str, file: &str, skip_vitest: bool| {
            let skip_packages = SkipPackages { skip_vitest, ..SkipPackages::default() };
            rewrite_import_content_full(content, &skip_packages, false, true, Some(file))
                .unwrap()
                .content
        };
        assert_eq!(rewrite(jsdoc, "a.jsx", false), moved_jsdoc);
        // TypeScript reads types from JSDoc only in JavaScript files.
        assert_eq!(rewrite(jsdoc, "a.tsx", false), jsdoc);
        assert_eq!(rewrite(require, "a.ts", false), moved_require);
        assert_eq!(rewrite(jsdoc, "a.jsx", true), jsdoc);
        assert_eq!(rewrite(require, "a.ts", true), require);
    }

    #[test]
    fn test_rewrite_declare_module_vitest_config() {
        // `declare module 'vitest/config'` is intentionally NOT rewritten —
        // `vite-plus` re-exports `vitest/config`, so augmentations must target
        // the upstream module identity to merge correctly.
        let content = r#"declare module 'vitest/config' {
  interface UserConfig {
    test?: TestConfig;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_declare_module_vite_subpath() {
        let content = r#"declare module 'vite/module-runner' {
  export interface ModuleRunnerOptions {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"declare module 'vite-plus/module-runner' {
  export interface ModuleRunnerOptions {
    custom?: boolean;
  }
}"#
        );
    }

    #[test]
    fn test_rewrite_declare_module_vitest_browser() {
        // `declare module '@vitest/browser'` stays — the
        // `vite-plus/test/browser` shim re-exports from upstream.
        let content = r#"declare module '@vitest/browser' {
  interface BrowserContext {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_declare_module_vitest_browser_subpath() {
        // `declare module '@vitest/browser/context'` stays — shim re-exports.
        let content = r#"declare module '@vitest/browser/context' {
  export interface Context {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_declare_module_vitest_browser_playwright() {
        // `declare module '@vitest/browser-playwright'` stays — shim re-exports.
        let content = r#"declare module '@vitest/browser-playwright' {
  interface PlaywrightContext {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_declare_module_vitest_browser_preview() {
        // `declare module '@vitest/browser-preview'` stays — shim re-exports.
        let content = r#"declare module '@vitest/browser-preview' {
  interface PreviewContext {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_declare_module_vitest_browser_webdriverio() {
        // `declare module '@vitest/browser-webdriverio'` stays — shim re-exports.
        let content = r#"declare module '@vitest/browser-webdriverio' {
  interface WebDriverContext {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_mixed_imports_and_declare_modules() {
        // Module declarations move with the imports.
        let content = r#"import { defineConfig } from 'vite';
import { describe } from 'vitest';

declare module 'vite' {
  interface UserConfig {
    custom?: boolean;
  }
}

declare module 'vitest' {
  interface JestAssertion<T = any> {
    toBeCustom(): void;
  }
}

export default defineConfig({});"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite-plus';
import { describe } from 'vite-plus/test';

declare module 'vite-plus' {
  interface UserConfig {
    custom?: boolean;
  }
}

declare module 'vite-plus/test' {
  interface JestAssertion<T = any> {
    toBeCustom(): void;
  }
}

export default defineConfig({});"#
        );
    }

    #[test]
    fn test_rewrite_declare_module_already_vite_plus() {
        let content = r#"declare module 'vite-plus' {
  interface UserConfig {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_multiple_declare_modules() {
        // Without imports or exports, `declare module 'vitest'` is preserved. The project
        // installs `@vitest/browser` itself, so that declaration is always preserved.
        let content = r#"declare module 'vite' {
  interface UserConfig {
    custom?: boolean;
  }
}

declare module 'vite/module-runner' {
  export interface ModuleRunnerOptions {
    custom?: boolean;
  }
}

declare module 'vitest' {
  interface JestAssertion<T = any> {
    toBeCustom(): void;
  }
}

declare module '@vitest/browser' {
  interface BrowserContext {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"declare module 'vite-plus' {
  interface UserConfig {
    custom?: boolean;
  }
}

declare module 'vite-plus/module-runner' {
  export interface ModuleRunnerOptions {
    custom?: boolean;
  }
}

declare module 'vitest' {
  interface JestAssertion<T = any> {
    toBeCustom(): void;
  }
}

declare module '@vitest/browser' {
  interface BrowserContext {
    custom?: boolean;
  }
}"#
        );
    }

    #[test]
    fn test_rewrite_declare_module_vitest_browser_playwright_subpath() {
        let content = r#"declare module '@vitest/browser-playwright/context' {
  export interface Context {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_declare_module_vitest_browser_preview_subpath() {
        let content = r#"declare module '@vitest/browser-preview/context' {
  export interface Context {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_declare_module_vitest_browser_webdriverio_subpath() {
        let content = r#"declare module '@vitest/browser-webdriverio/context' {
  export interface Context {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_declare_module_complex_interface() {
        let content = r#"declare module 'vite' {
  interface UserConfig {
    /**
     * Options for vite-plugin-runtime-env
     */
    runtimeEnv?: RuntimeEnvConfig;
    /**
     * Options for vite-plugin-runtime-html
     */
    runtimeHtml?: RuntimeHtmlConfig;
  }

  interface Plugin {
    name: string;
    configResolved?: (config: ResolvedConfig) => void;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"declare module 'vite-plus' {
  interface UserConfig {
    /**
     * Options for vite-plugin-runtime-env
     */
    runtimeEnv?: RuntimeEnvConfig;
    /**
     * Options for vite-plugin-runtime-html
     */
    runtimeHtml?: RuntimeHtmlConfig;
  }

  interface Plugin {
    name: string;
    configResolved?: (config: ResolvedConfig) => void;
  }
}"#
        );
    }

    #[test]
    fn test_rewrite_import_content_tsdown() {
        let tsdown_config = r#"import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: 'src/index.ts',
});"#;

        let result = rewrite_import_content(tsdown_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite-plus/pack';

export default defineConfig({
  entry: 'src/index.ts',
});"#
        );
    }

    #[test]
    fn test_rewrite_import_content_tsdown_config() {
        let source = r#"import { defineConfig, type UserConfig } from "tsdown/config";
export { mergeConfig } from 'tsdown/config';
const { defineConfig: fromRequire } = require('tsdown/config');
const { defineConfig: fromImport } = await import('tsdown/config');
declare module 'tsdown/config' {}
const name = 'tsdown/config';"#;
        let expected = r#"import { defineConfig, type UserConfig } from "vite-plus/pack";
export { mergeConfig } from 'vite-plus/pack';
const { defineConfig: fromRequire } = require('vite-plus/pack');
const { defineConfig: fromImport } = await import('vite-plus/pack');
declare module 'vite-plus/pack' {}
const name = 'tsdown/config';"#;
        let result = rewrite_import_content(source, &SkipPackages::default()).unwrap();
        assert_eq!(result.content, expected);

        let skip = SkipPackages { skip_tsdown: true, ..Default::default() };
        assert!(!rewrite_import_content(source, &skip).unwrap().updated);
    }

    #[test]
    fn test_rewrite_import_content_tsdown_double_quotes() {
        let tsdown_config = r#"import { defineConfig } from "tsdown";

export default defineConfig({
  entry: "src/index.ts",
});"#;

        let result = rewrite_import_content(tsdown_config, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from "vite-plus/pack";

export default defineConfig({
  entry: "src/index.ts",
});"#
        );
    }

    #[test]
    fn test_rewrite_import_content_oxfmt() {
        for content in [
            r#"import { format } from "oxfmt";"#,
            "import { format as formatSource, type FormatOptions } from 'oxfmt';",
            "import type { FormatOptions } from 'oxfmt';",
            "export { format } from 'oxfmt';",
            r#"export type { FormatOptions } from "oxfmt";"#,
        ] {
            let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
            assert_eq!(result.content, content.replace("oxfmt", "vite-plus/fmt"), "{content}");
            assert!(result.updated, "{content}");
        }
    }

    #[test]
    fn test_rewrite_import_content_oxfmt_keeps_what_vite_plus_fmt_lacks() {
        let content = r#"import 'oxfmt';
import { defineConfig } from 'oxfmt';
import { format, jsTextToDoc } from 'oxfmt';
import * as oxfmt from 'oxfmt';
export * from 'oxfmt';
export { defineConfig } from 'oxfmt';
const { format } = require('oxfmt');
const formatter = await import('oxfmt');
import { format } from 'oxfmt/package.json';
export const name = 'oxfmt';
import { format } from 'vite-plus/fmt';"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_plugins_scoped() {
        let plugin = r#"import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree } from '@oxlint/plugins';"#;

        let result = rewrite_import_content(plugin, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { definePlugin, defineRule, type Context, type ESTree } from "vite-plus/lint/plugins";"#
        );
    }

    #[test]
    fn test_rewrite_import_content_oxlint_plugin_api_bare_specifier() {
        // The pre-`@oxlint/plugins` authoring API, which is what projects
        // migrating off a standalone `oxlint` dependency actually have.
        let rule = r#"import { defineRule } from 'oxlint';

export const noFoo = defineRule({ create: () => ({}) });"#;

        let result = rewrite_import_content(rule, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineRule } from 'vite-plus/lint/plugins';

export const noFoo = defineRule({ create: () => ({}) });"#
        );
    }

    #[test]
    fn test_rewrite_import_content_oxlint_plugin_api_type_only_and_aliased() {
        let rule = r#"import type { Context } from 'oxlint';
import { defineRule as rule } from "oxlint";"#;

        let result = rewrite_import_content(rule, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "import { defineRule as rule, type Context } from 'vite-plus/lint/plugins';"
        );
    }

    #[test]
    fn test_rewrite_import_content_oxlint_config_surface_is_preserved() {
        // `oxlint` still owns the config surface; only the plugin authoring API
        // moved. Redirecting these at `vite-plus/lint/plugins` would break them.
        let config = r#"import { defineConfig } from 'oxlint';
import type { OxlintConfig, OxlintOverride } from 'oxlint';

export default defineConfig({});"#;

        let result = rewrite_import_content(config, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, config);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_quoted_config_names_are_preserved() {
        let content = r#"import { "defineConfig" as cfg } from 'oxlint';
import type { 'OxlintConfig' as Config } from 'oxlint';
import { 'defineConfig' as cfg2, defineRule } from 'oxlint';
export { "defineConfig" as config } from 'oxlint';
export type { 'OxlintOverride' as Override } from 'oxlint';"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_quoted_plugin_names() {
        let content = r#"import { "defineRule" as rule } from 'oxlint';
export { 'definePlugin' as plugin } from 'oxlint';"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { "defineRule" as rule } from 'vite-plus/lint/plugins';
export { 'definePlugin' as plugin } from 'vite-plus/lint/plugins';"#
        );
    }

    #[test]
    fn test_rewrite_import_content_oxlint_ambiguous_forms_are_left_alone() {
        // No named specifier means no way to tell the config surface from the
        // plugin API, so these stay put rather than risk a wrong rewrite.
        let content = r#"import oxlint from 'oxlint';
import * as everything from 'oxlint';
import 'oxlint';
const lazy = require('oxlint');"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_plugins_dev_rule_tester() {
        let test_file = r#"import { RuleTester } from 'oxlint/plugins-dev';

new RuleTester().run('no-foo', noFoo, { valid: [], invalid: [] });"#;

        let result = rewrite_import_content(test_file, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { RuleTester } from 'vite-plus/lint/plugins-dev';

new RuleTester().run('no-foo', noFoo, { valid: [], invalid: [] });"#
        );
    }

    #[test]
    fn test_rewrite_import_content_oxlint_mixed_surfaces_are_left_alone() {
        // Replacing the specifier would move `defineConfig` to an entry that
        // does not export it. Splitting the statement is the user's call.
        let mixed = r#"import { defineConfig, defineRule } from 'oxlint';"#;

        let result = rewrite_import_content(mixed, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, mixed);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_default_binding_is_left_alone() {
        // `vite-plus/lint/plugins` has no default export, so redirecting a
        // statement that carries one would leave the file invalid.
        let mixed = r#"import oxlint, { defineRule } from 'oxlint';
import * as everything2, { definePlugin } from 'oxlint';"#;

        let result = rewrite_import_content(mixed, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, mixed);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_named_reexport() {
        let barrel = r#"export { defineRule } from 'oxlint';
export type { Context } from 'oxlint';"#;

        let result = rewrite_import_content(barrel, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"export { defineRule } from 'vite-plus/lint/plugins';
export type { Context } from 'vite-plus/lint/plugins';"#
        );
    }

    #[test]
    fn test_rewrite_import_content_oxlint_config_reexport_is_left_alone() {
        let barrel = r#"export { defineConfig } from 'oxlint';
export * from 'oxlint';"#;

        let result = rewrite_import_content(barrel, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, barrel);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_import_equals_is_left_alone() {
        // Verified against the parser, not assumed: tree-sitter does not treat
        // `import x = require(...)` as a plain `import_statement` string, so
        // the ESM rules never see it. Pinned so that stays true.
        let cjs = r#"import plugins = require('@oxlint/plugins');"#;

        let result = rewrite_import_content(cjs, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, cjs);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_import_type_rewrites() {
        // A type-position `import(...)` resolves through the shim's re-exported
        // types, so rewriting it is correct.
        let ty = r#"type C = import('@oxlint/plugins').Context;"#;

        let result = rewrite_import_content(ty, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"type C = import('vite-plus/lint/plugins').Context;"#);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_export_default_literal_is_data() {
        // `export default '...'` puts the string directly under the
        // export_statement, so an unconstrained `inside:` rewrote the exported
        // DATA VALUE. The rules match the `source` field only.
        let data = r#"export default '@oxlint/plugins';
export = 'oxlint/plugins-dev';"#;

        let result = rewrite_import_content(data, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, data);
    }

    #[test]
    fn test_rewrite_import_content_export_default_literal_is_data() {
        // The exported value is data, so only the `source` field of a re-export is a module path.
        let data = r#"export default 'vitest';
export = 'vite';"#;

        let result = rewrite_import_content(data, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, data);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_export_const_literal_is_data() {
        // `inside:` matches the immediate parent. In `export const x = '...'`
        // the string sits under a lexical_declaration, not directly under the
        // export_statement, so the re-export rules never see it. Pinned so a
        // rule loosened to `stopBy: end` cannot start corrupting data.
        let data = r#"export const pluginApi = '@oxlint/plugins';
export const legacy = 'oxlint';"#;

        let result = rewrite_import_content(data, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, data);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_require_is_left_alone() {
        // The rules preserve require calls even though the exports support
        // CommonJS. Dependency cleanup must retain these referenced packages.
        let cjs = r#"const { defineRule } = require('@oxlint/plugins');
const { RuleTester } = require('oxlint/plugins-dev');"#;

        let result = rewrite_import_content(cjs, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, cjs);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_dynamic_import_still_rewrites() {
        // Dynamic import resolves through the shim's ESM entry.
        let dynamic = r#"const plugins = await import('@oxlint/plugins');"#;

        let result = rewrite_import_content(dynamic, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const plugins = await import('vite-plus/lint/plugins');"#);
    }

    #[test]
    fn test_rewrite_import_content_oxlint_skipped_for_published_plugins() {
        let plugin = r#"import { defineRule } from '@oxlint/plugins';"#;

        let result = rewrite_import_content(
            plugin,
            &SkipPackages { skip_oxlint: true, ..SkipPackages::default() },
        )
        .unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, plugin);
    }

    #[test]
    fn test_rewrite_declare_module_tsdown() {
        let content = r#"declare module 'tsdown' {
  interface BuildConfig {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"declare module 'vite-plus/pack' {
  interface BuildConfig {
    custom?: boolean;
  }
}"#
        );
    }

    #[test]
    fn test_rewrite_declare_module_tsdown_double_quotes() {
        let content = r#"declare module "tsdown" {
  interface BuildConfig {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"declare module "vite-plus/pack" {
  interface BuildConfig {
    custom?: boolean;
  }
}"#
        );
    }

    #[test]
    fn test_rewrite_import_content_tsdown_client() {
        let content = r#"import 'tsdown/client';"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"import 'vite-plus/pack/client';"#);
    }

    #[test]
    fn test_rewrite_import_content_tsdown_client_double_quotes() {
        let content = r#"import "tsdown/client";"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"import "vite-plus/pack/client";"#);
    }

    #[test]
    fn test_rewrite_declare_module_tsdown_client() {
        let content = r#"declare module 'tsdown/client' {
  interface ClientConfig {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"declare module 'vite-plus/pack/client' {
  interface ClientConfig {
    custom?: boolean;
  }
}"#
        );
    }

    #[test]
    fn test_rewrite_declare_module_tsdown_client_double_quotes() {
        let content = r#"declare module "tsdown/client" {
  interface ClientConfig {
    custom?: boolean;
  }
}"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"declare module "vite-plus/pack/client" {
  interface ClientConfig {
    custom?: boolean;
  }
}"#
        );
    }

    // ========================
    // PeerDependencies Tests
    // ========================

    #[test]
    fn test_skip_vite_when_peer_dependency() {
        // When vite is a peerDependency, vite imports should NOT be rewritten
        let content = r#"import { defineConfig } from 'vite';
import { describe } from 'vitest';

export default defineConfig({});"#;

        let skip_packages = SkipPackages {
            skip_vite: true,
            skip_vitest: false,
            skip_vitest_browser: false,
            skip_vitest_browser_preview: false,
            skip_vitest_declarations: false,
            skip_tsdown: false,
            skip_oxfmt: false,
            skip_oxlint: false,
        };

        let result = rewrite_import_content(content, &skip_packages).unwrap();
        assert!(result.updated);
        // vite import should NOT be rewritten, vitest import SHOULD be rewritten
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite';
import { describe } from 'vite-plus/test';

export default defineConfig({});"#
        );
    }

    #[test]
    fn rewrites_vitest_only_in_a_local_vite_config_with_vite_plus_options() {
        let runtime = r#"{ "dependencies": { "vitest": "^4.0.0" } }"#;
        let peer = r#"{ "peerDependencies": { "vitest": "^4.0.0" } }"#;
        let main = r#"{ "main": "vite.config.ts", "peerDependencies": { "vitest": "^4.0.0" } }"#;
        let exports = r#"{
            "exports": { ".": { "import": "./vite.config.ts" } },
            "peerDependencies": { "vitest": "^4.0.0" }
        }"#;
        let preset = r#"{
            "exports": "./presets/vite.config.ts",
            "peerDependencies": { "vitest": "^4.0.0" }
        }"#;
        for (manifest, options, rule_enabled, rewrites) in [
            (runtime, "{ fmt: {} }", true, true),
            (preset, "{ lint: {} }", true, true),
            (peer, "{ lint: {} }", true, true),
            (peer, "{ lint: {} }", false, false),
            (peer, "{ test: {} }", true, false),
            (main, "{ lint: {} }", true, false),
            (exports, "{ lint: {} }", true, false),
        ] {
            let temp = tempdir().unwrap();
            let config = format!(
                "import {{ defineConfig }} from 'vitest/config';\nexport default defineConfig({options});\n"
            );
            let source = "import { expect } from 'vitest';\n";
            write_pack_fixture(temp.path(), "package.json", manifest);
            write_pack_fixture(temp.path(), "vite.config.ts", &config);
            write_pack_fixture(temp.path(), "vitest.config.ts", &config);
            write_pack_fixture(temp.path(), "presets/vite.config.ts", &config);
            write_pack_fixture(temp.path(), "src/index.ts", source);
            let import_rule = ImportRuleConfig::from_json(&format!(
                r#"{{ "enabled": {rule_enabled}, "overrides": [] }}"#
            ))
            .unwrap();

            let rewrite_options = RewriteImportsOptions { import_rule, ..Default::default() };
            rewrite_imports_in_directory_with_options(temp.path(), rewrite_options).unwrap();

            let read = |file| std::fs::read_to_string(temp.path().join(file)).unwrap();
            let expected = if rewrites {
                config.replace("vitest/config", "vite-plus")
            } else {
                config.clone()
            };
            assert_eq!(read("vite.config.ts"), expected, "{manifest} {options} {rule_enabled}");
            assert_eq!(read("vitest.config.ts"), config);
            assert_eq!(read("presets/vite.config.ts"), config);
            assert_eq!(read("src/index.ts"), source);
        }
    }

    #[test]
    fn test_skip_vitest_when_peer_dependency() {
        // When vitest is a peerDependency, vitest imports should NOT be rewritten
        let content = r#"import { defineConfig } from 'vite';
import { describe } from 'vitest';

export default defineConfig({});"#;

        let skip_packages = SkipPackages {
            skip_vite: false,
            skip_vitest: true,
            skip_vitest_browser: true,
            skip_vitest_browser_preview: true,
            skip_vitest_declarations: true,
            skip_tsdown: false,
            skip_oxfmt: false,
            skip_oxlint: false,
        };

        let result = rewrite_import_content(content, &skip_packages).unwrap();
        assert!(result.updated);
        // vite import SHOULD be rewritten, vitest import should NOT be rewritten
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite-plus';
import { describe } from 'vitest';

export default defineConfig({});"#
        );
    }

    #[test]
    fn test_skip_all_when_all_peer_dependencies() {
        // When all packages are peerDependencies, nothing should be rewritten
        let content = r#"import { defineConfig } from 'vite';
import { describe } from 'vitest';
import { build } from 'tsdown';
import { format } from 'oxfmt';

export default defineConfig({});"#;

        let skip_packages = SkipPackages {
            skip_vite: true,
            skip_vitest: true,
            skip_vitest_browser: true,
            skip_vitest_browser_preview: true,
            skip_vitest_declarations: true,
            skip_tsdown: true,
            skip_oxfmt: true,
            skip_oxlint: true,
        };

        let result = rewrite_import_content(content, &skip_packages).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_skip_packages_all_skipped() {
        let skip_all = SkipPackages {
            skip_vite: true,
            skip_vitest: true,
            skip_vitest_browser: true,
            skip_vitest_browser_preview: true,
            skip_vitest_declarations: true,
            skip_tsdown: true,
            skip_oxfmt: true,
            skip_oxlint: true,
        };
        assert!(skip_all.all_skipped());

        let skip_some = SkipPackages {
            skip_vite: true,
            skip_vitest: false,
            skip_vitest_browser: false,
            skip_vitest_browser_preview: false,
            skip_vitest_declarations: false,
            skip_tsdown: true,
            skip_oxfmt: false,
            skip_oxlint: false,
        };
        assert!(!skip_some.all_skipped());

        let skip_none = SkipPackages::default();
        assert!(!skip_none.all_skipped());
    }

    #[test]
    fn test_get_skip_packages_from_package_json_with_vite_peer_dep() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Create package.json with vite as peerDependency
        let pkg_json = r#"{
  "name": "my-vite-plugin",
  "peerDependencies": {
    "vite": "^5.0.0"
  }
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_get_skip_packages_from_package_json_with_all_peer_deps() {
        use std::fs;

        let temp = tempdir().unwrap();

        let pkg_json = r#"{
  "name": "my-plugin",
  "peerDependencies": {
    "vite": "^5.0.0",
    "vitest": "^1.0.0",
    "tsdown": "^1.0.0",
    "oxfmt": "*",
    "oxlint": "^1.0.0"
  }
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(skip.skip_vite);
        assert!(skip.skip_vitest);
        assert!(skip.skip_tsdown);
        assert!(skip.skip_oxfmt);
        assert!(skip.skip_oxlint);
        assert!(skip.all_skipped());
    }

    #[test]
    fn test_get_skip_packages_from_package_json_with_oxlint_plugins_peer_dependency() {
        use std::fs;

        let temp = tempdir().unwrap();

        // A published Oxlint plugin declares the authoring API as a peer so its
        // consumers supply it. Redirecting those imports at `vite-plus` would
        // break consumers running plain Oxlint.
        let pkg_json = r#"{
  "name": "oxlint-plugin-example",
  "peerDependencies": {
    "@oxlint/plugins": "^1.0.0"
  }
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(skip.skip_oxlint);
        assert!(!skip.skip_vite);
    }

    #[test]
    fn test_get_skip_packages_from_package_json_oxlint_dev_dependency_is_not_a_skip_signal() {
        use std::fs;

        let temp = tempdir().unwrap();

        // A devDependency is how a project's own in-repo plugin gets its types;
        // it does not make the package a published Oxlint plugin.
        let pkg_json = r#"{
  "name": "my-app",
  "devDependencies": {
    "@oxlint/plugins": "^1.0.0",
    "oxlint": "^1.0.0"
  }
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(!skip.skip_oxlint);
    }

    #[test]
    fn test_captured_oxlint_ownership_stops_at_nested_package_boundary() {
        let temp = tempdir().unwrap();
        std::fs::write(temp.path().join("package.json"), "{}").unwrap();
        let nested = temp.path().join("nested");
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(nested.join("package.json"), "{}").unwrap();
        let content = "import { defineRule } from '@oxlint/plugins';";
        let root_files = [temp.path().join("plugin.js"), temp.path().join("rule.js")];
        let nested_file = nested.join("plugin.js");
        for file in root_files.iter().chain(std::iter::once(&nested_file)) {
            std::fs::write(file, content).unwrap();
        }

        let result = rewrite_imports_in_directory_with_options(
            temp.path(),
            RewriteImportsOptions {
                oxlint_owner_dirs: vec![temp.path().to_path_buf()],
                ..RewriteImportsOptions::default()
            },
        )
        .unwrap();

        assert_eq!(result.modified_files, vec![nested_file.clone()]);
        for file in root_files {
            assert_eq!(std::fs::read_to_string(file).unwrap(), content);
        }
        assert_eq!(
            std::fs::read_to_string(nested_file).unwrap(),
            "import { defineRule } from 'vite-plus/lint/plugins';"
        );
    }

    #[test]
    fn test_optional_oxlint_plugin_api_is_preserved() {
        let temp = tempdir().unwrap();
        std::fs::write(
            temp.path().join("package.json"),
            r#"{"optionalDependencies":{"@oxlint/plugins":"^1.79.0"}}"#,
        )
        .unwrap();
        let file = temp.path().join("plugin.js");
        let content = "import { defineRule } from '@oxlint/plugins';";
        std::fs::write(&file, content).unwrap();

        let result = rewrite_imports_in_directory(temp.path()).unwrap();

        assert!(result.modified_files.is_empty());
        assert_eq!(std::fs::read_to_string(file).unwrap(), content);
    }

    #[test]
    fn test_optional_bundled_tools_keep_upstream_imports() {
        for (package, content) in [
            ("oxlint", "import { defineRule } from 'oxlint';"),
            ("tsdown", "const { build } = await import('tsdown');"),
        ] {
            let temp = tempdir().unwrap();
            std::fs::write(
                temp.path().join("package.json"),
                format!(r#"{{"optionalDependencies":{{"{package}":"*"}}}}"#),
            )
            .unwrap();
            let file = temp.path().join("index.js");
            std::fs::write(&file, content).unwrap();

            let result = rewrite_imports_in_directory(temp.path()).unwrap();

            assert!(result.modified_files.is_empty(), "{package}");
            assert_eq!(std::fs::read_to_string(file).unwrap(), content);
        }
    }

    #[test]
    fn test_runtime_browser_packages_keep_their_live_imports() {
        // Live entries stay; removed and types-only entries still migrate.
        for (package, source, expected) in [
            (
                "@vitest/browser",
                r#"/// <reference types="@vitest/browser" />
/// <reference types="@vitest/browser/context" />
/// <reference types="@vitest/browser/providers/webdriverio" />
export * from '@vitest/browser';
export * from '@vitest/browser/context';
export * from '@vitest/browser/locators';
export * from '@vitest/browser/providers/webdriverio';
export * from '@vitest/browser-preview';
export { expect } from 'vitest';
"#,
                r#"/// <reference types="@vitest/browser" />
/// <reference types="@vitest/browser/context" />
/// <reference types="@vitest/browser-webdriverio" />
export * from '@vitest/browser';
export * from '@vitest/browser/context';
export * from '@vitest/browser/locators';
export * from '@vitest/browser-webdriverio';
export * from 'vite-plus/test/browser-preview';
export { expect } from 'vite-plus/test';
"#,
            ),
            (
                "@vitest/browser-preview",
                r#"/// <reference types="@vitest/browser-preview" />
/// <reference types="@vitest/browser-preview/context" />
export * from '@vitest/browser-preview';
export * from '@vitest/browser-preview/context';
export * from '@vitest/browser-preview/provider';
export * from '@vitest/browser';
export { expect } from 'vitest';
"#,
                r#"/// <reference types="@vitest/browser-preview" />
/// <reference types="vite-plus/test/browser/context" />
export * from '@vitest/browser-preview';
export * from 'vite-plus/test/browser/context';
export * from 'vite-plus/test/browser/providers/preview';
export * from 'vite-plus/test/browser';
export { expect } from 'vite-plus/test';
"#,
            ),
        ] {
            let temp = tempdir().unwrap();
            std::fs::write(
                temp.path().join("package.json"),
                format!(r#"{{"peerDependencies":{{"{package}":"^4.1.0"}}}}"#),
            )
            .unwrap();
            let file = temp.path().join("index.ts");
            std::fs::write(&file, source).unwrap();

            rewrite_imports_in_directory(temp.path()).unwrap();

            assert_eq!(std::fs::read_to_string(file).unwrap(), expected, "{package}");
        }
    }

    #[test]
    fn test_get_skip_packages_from_package_json_with_vite_dependency() {
        use std::fs;

        let temp = tempdir().unwrap();

        // vite in dependencies should also skip rewriting
        let pkg_json = r#"{
  "name": "my-app",
  "dependencies": {
    "vite": "^5.0.0"
  }
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(skip.skip_vite); // NOW skips because vite is in dependencies
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_get_skip_packages_from_package_json_no_file() {
        let temp = tempdir().unwrap();

        // No package.json created - should return default (no skipping)
        let package_json_path = temp.path().join("package.json");
        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(!skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_get_skip_packages_from_package_json_no_deps() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Package with no dependencies at all
        let pkg_json = r#"{
  "name": "my-app"
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(!skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_get_skip_packages_mixed_peer_and_regular_deps() {
        use std::fs;

        let temp = tempdir().unwrap();

        // vite in dependencies, vitest in peerDependencies
        let pkg_json = r#"{
  "name": "my-package",
  "dependencies": {
    "vite": "^5.0.0"
  },
  "peerDependencies": {
    "vitest": "^1.0.0"
  }
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(skip.skip_vite); // in dependencies
        assert!(skip.skip_vitest); // in peerDependencies
        assert!(!skip.skip_tsdown);
    }

    // ===================================
    // Vite plugin name-convention tests
    // ===================================

    #[test]
    fn test_skip_vite_when_scoped_vite_plugin_name_with_vite_devdep() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Real-world case: @nkzw/vite-plugin-remdx declares vite only in
        // devDependencies, yet is a Vite plugin consumed by plain-vite projects.
        let pkg_json = r#"{
  "name": "@nkzw/vite-plugin-remdx",
  "devDependencies": {
    "vite": "catalog:"
  }
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(skip.skip_vite); // skipped by the vite-plugin- name convention
        // Scope check: name convention only affects skip_vite.
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_skip_vite_when_unscoped_vite_plugin_name() {
        use std::fs;

        let temp = tempdir().unwrap();

        let pkg_json = r#"{
  "name": "vite-plugin-foo"
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(skip.skip_vite);
        // Scope check: name convention only affects skip_vite.
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_no_skip_vite_for_app_with_vite_devdep() {
        use std::fs;

        let temp = tempdir().unwrap();

        // A regular app declaring vite as a devDependency should still be
        // rewritten; devDependencies alone never trigger the skip.
        let pkg_json = r#"{
  "name": "my-app",
  "private": true,
  "devDependencies": {
    "vite": "^7"
  }
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(!skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_no_skip_vite_for_scoped_non_plugin_name() {
        use std::fs;

        let temp = tempdir().unwrap();

        let pkg_json = r#"{
  "name": "@scope/not-a-plugin"
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(!skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_no_skip_vite_for_vite_plugin_without_trailing_hyphen() {
        use std::fs;

        let temp = tempdir().unwrap();

        // "vite-plugin" without the trailing hyphen is not the plugin convention.
        let pkg_json = r#"{
  "name": "vite-plugin"
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(!skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_no_skip_vite_for_vite_plugins_name() {
        use std::fs;

        let temp = tempdir().unwrap();

        // "vite-plugins" (plural, no trailing hyphen) is not the plugin convention.
        let pkg_json = r#"{
  "name": "vite-plugins"
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(!skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_skip_vite_when_unscoped_unplugin_name() {
        use std::fs;

        let temp = tempdir().unwrap();

        // unplugin libraries (https://unplugin.unjs.io) ship a Vite entry and are
        // consumed by vite projects, so their `vite` imports must be preserved
        // even when `vite` is only a devDependency.
        let pkg_json = r#"{
  "name": "unplugin-icons",
  "devDependencies": {
    "vite": "^7"
  }
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(skip.skip_vite);
        // Scope check: name convention only affects skip_vite.
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_skip_vite_when_scoped_unplugin_name() {
        use std::fs;

        let temp = tempdir().unwrap();

        let pkg_json = r#"{
  "name": "@scope/unplugin-foo"
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_no_skip_vite_for_unplugin_without_trailing_hyphen() {
        use std::fs;

        let temp = tempdir().unwrap();

        // "unplugin" without the trailing hyphen is not the plugin convention.
        let pkg_json = r#"{
  "name": "unplugin"
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(!skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_no_skip_vite_for_unplugins_name() {
        use std::fs;

        let temp = tempdir().unwrap();

        // "unplugins" (plural, no trailing hyphen) is not the plugin convention.
        let pkg_json = r#"{
  "name": "unplugins"
}"#;
        let package_json_path = temp.path().join("package.json");
        fs::write(&package_json_path, pkg_json).unwrap();

        let skip = get_skip_packages_from_package_json(&package_json_path);
        assert!(!skip.skip_vite);
        assert!(!skip.skip_vitest);
        assert!(!skip.skip_tsdown);
    }

    #[test]
    fn test_rewrite_imports_in_directory_with_vite_dependency() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Create package.json with vite as dependency (not peerDependency)
        let pkg_json = r#"{
  "name": "my-app",
  "dependencies": {
    "vite": "^5.0.0"
  }
}"#;
        fs::write(temp.path().join("package.json"), pkg_json).unwrap();

        // Create src directory
        fs::create_dir(temp.path().join("src")).unwrap();

        // Create source file with vite and vitest imports
        let original_content = r#"import { defineConfig } from 'vite';
import { describe } from 'vitest';

export default defineConfig({});"#;
        fs::write(temp.path().join("src/index.ts"), original_content).unwrap();

        // Run the batch rewrite
        let result = rewrite_imports_in_directory(temp.path()).unwrap();

        // File should be modified (vitest was rewritten)
        assert_eq!(result.modified_files.len(), 1);
        assert!(result.errors.is_empty());

        // Verify vite import NOT rewritten (in dependencies), vitest IS rewritten
        let content = fs::read_to_string(temp.path().join("src/index.ts")).unwrap();
        assert_eq!(
            content,
            r#"import { defineConfig } from 'vite';
import { describe } from 'vite-plus/test';

export default defineConfig({});"#
        );
    }

    #[test]
    fn test_rewrite_imports_in_directory_with_peer_deps() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Create package.json with vite as peerDependency
        let pkg_json = r#"{
  "name": "my-vite-plugin",
  "peerDependencies": {
    "vite": "^5.0.0"
  }
}"#;
        fs::write(temp.path().join("package.json"), pkg_json).unwrap();

        // Create src directory
        fs::create_dir(temp.path().join("src")).unwrap();

        // Create source file with vite and vitest imports
        let original_content = r#"import { defineConfig } from 'vite';
import { describe } from 'vitest';

export default defineConfig({});"#;
        fs::write(temp.path().join("src/index.ts"), original_content).unwrap();

        // Run the batch rewrite
        let result = rewrite_imports_in_directory(temp.path()).unwrap();

        // File should be modified (vitest was rewritten)
        assert_eq!(result.modified_files.len(), 1);
        assert!(result.errors.is_empty());

        // Verify vite import NOT rewritten, vitest IS rewritten
        let content = fs::read_to_string(temp.path().join("src/index.ts")).unwrap();
        assert_eq!(
            content,
            r#"import { defineConfig } from 'vite';
import { describe } from 'vite-plus/test';

export default defineConfig({});"#
        );
    }

    #[test]
    fn test_rewrite_imports_skips_file_when_all_peer_deps() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Create package.json with all packages as peerDependencies
        let pkg_json = r#"{
  "name": "my-plugin",
  "peerDependencies": {
    "vite": "^5.0.0",
    "vitest": "^1.0.0",
    "tsdown": "^1.0.0"
  }
}"#;
        fs::write(temp.path().join("package.json"), pkg_json).unwrap();

        // Create source file
        let original_content = r#"import { defineConfig } from 'vite';
import { describe } from 'vitest';
import { build } from 'tsdown';"#;
        fs::write(temp.path().join("index.ts"), original_content).unwrap();

        // Run the batch rewrite
        let result = rewrite_imports_in_directory(temp.path()).unwrap();

        // File should be unchanged (all skipped)
        assert!(result.modified_files.is_empty());
        assert_eq!(result.unchanged_files.len(), 1);

        // Verify content unchanged
        let content = fs::read_to_string(temp.path().join("index.ts")).unwrap();
        assert_eq!(content, original_content);
    }

    #[test]
    fn test_find_nearest_package_json() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Create monorepo structure
        fs::create_dir_all(temp.path().join("packages/vite-plugin/src")).unwrap();
        fs::create_dir_all(temp.path().join("packages/app/src")).unwrap();

        // Root package.json (no peerDeps)
        fs::write(temp.path().join("package.json"), r#"{"name": "monorepo"}"#).unwrap();

        // vite-plugin package.json (has vite in peerDeps)
        fs::write(
            temp.path().join("packages/vite-plugin/package.json"),
            r#"{"name": "vite-plugin", "peerDependencies": {"vite": "^5.0.0"}}"#,
        )
        .unwrap();

        // app package.json (no peerDeps)
        fs::write(temp.path().join("packages/app/package.json"), r#"{"name": "app"}"#).unwrap();

        // Test finding package.json from vite-plugin/src/index.ts
        let file_path = temp.path().join("packages/vite-plugin/src/index.ts");
        let result = find_nearest_package_json(&file_path, temp.path());
        assert_eq!(result, Some(temp.path().join("packages/vite-plugin/package.json")));

        // Test finding package.json from app/src/index.ts
        let file_path = temp.path().join("packages/app/src/index.ts");
        let result = find_nearest_package_json(&file_path, temp.path());
        assert_eq!(result, Some(temp.path().join("packages/app/package.json")));

        // Test finding package.json from root level file
        let file_path = temp.path().join("vite.config.ts");
        let result = find_nearest_package_json(&file_path, temp.path());
        assert_eq!(result, Some(temp.path().join("package.json")));
    }

    #[test]
    fn test_rewrite_imports_monorepo_different_peer_deps() {
        use std::fs;

        let temp = tempdir().unwrap();

        // Create monorepo structure
        fs::create_dir_all(temp.path().join("packages/vite-plugin/src")).unwrap();
        fs::create_dir_all(temp.path().join("packages/app/src")).unwrap();

        // Root package.json (no peerDeps)
        fs::write(temp.path().join("package.json"), r#"{"name": "monorepo"}"#).unwrap();

        // vite-plugin package.json (has vite in peerDeps)
        fs::write(
            temp.path().join("packages/vite-plugin/package.json"),
            r#"{"name": "vite-plugin", "peerDependencies": {"vite": "^5.0.0"}}"#,
        )
        .unwrap();

        // app package.json (no peerDeps)
        fs::write(temp.path().join("packages/app/package.json"), r#"{"name": "app"}"#).unwrap();

        // Config files with vite and vitest imports. Config-file scoping (issue
        // #2004) only rewrites `vite` in config entry files, so the per-package
        // peerDependency skip is exercised here rather than in src.
        fs::write(
            temp.path().join("packages/vite-plugin/vite.config.ts"),
            r#"import { defineConfig } from 'vite';
import { describe } from 'vitest';
export default defineConfig({});"#,
        )
        .unwrap();

        fs::write(
            temp.path().join("packages/app/vite.config.ts"),
            r#"import { defineConfig } from 'vite';
import { describe } from 'vitest';
export default defineConfig({});"#,
        )
        .unwrap();

        // Run the batch rewrite
        let result = rewrite_imports_in_directory(temp.path()).unwrap();

        // Both files should be modified
        assert_eq!(result.modified_files.len(), 2);

        // vite-plugin: vite NOT rewritten (peerDependency skip), vitest IS rewritten
        let vite_plugin_content =
            fs::read_to_string(temp.path().join("packages/vite-plugin/vite.config.ts")).unwrap();
        assert_eq!(
            vite_plugin_content,
            r#"import { defineConfig } from 'vite';
import { describe } from 'vite-plus/test';
export default defineConfig({});"#
        );

        // app: vite IS rewritten (config file, no peerDep), vitest IS rewritten
        let app_content =
            fs::read_to_string(temp.path().join("packages/app/vite.config.ts")).unwrap();
        assert_eq!(
            app_content,
            r#"import { defineConfig } from 'vite-plus';
import { describe } from 'vite-plus/test';
export default defineConfig({});"#
        );
    }

    // ====================================
    // CommonJS `require(...)` Rewriting Tests
    // ====================================
    //
    // These tests cover the require-shape sibling rules that mirror the
    // `import_statement` rewrites for `.cjs` / `.cts` and other CJS sources.
    // The rules MUST only match a literal `require(...)` callee — not
    // `my_require(...)`, not `require.cache[...]`, and not dynamic
    // `import('...')` (the import_statement rules already cover ESM).

    #[test]
    fn test_rewrite_require_vite() {
        let content = r#"const { defineConfig } = require('vite');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const { defineConfig } = require('vite-plus');"#);
    }

    #[test]
    fn test_rewrite_require_vite_double_quotes() {
        let content = r#"const { defineConfig } = require("vite");"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const { defineConfig } = require("vite-plus");"#);
    }

    #[test]
    fn test_rewrite_require_vite_subpath() {
        let content = r#"const { ModuleRunner } = require('vite/module-runner');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"const { ModuleRunner } = require('vite-plus/module-runner');"#
        );
    }

    #[test]
    fn test_rewrite_require_vitest() {
        let content = r#"const vi = require('vitest');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const vi = require('vite-plus/test');"#);
    }

    #[test]
    fn test_rewrite_require_vitest_config() {
        let content = r#"const { defineConfig } = require('vitest/config');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const { defineConfig } = require('vite-plus');"#);
    }

    #[test]
    fn test_rewrite_require_vitest_subpath() {
        let content = r#"const { startVitest } = require('vitest/node');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const { startVitest } = require('vite-plus/test/node');"#);
    }

    #[test]
    fn test_rewrite_require_vitest_browser() {
        let content = r#"const x = require('@vitest/browser');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const x = require('vite-plus/test/browser');"#);
    }

    #[test]
    fn test_rewrite_require_vitest_browser_context() {
        let content = r#"const { context } = require('@vitest/browser/context');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"const { context } = require('vite-plus/test/browser/context');"#
        );
    }

    #[test]
    fn test_rewrite_require_vitest_browser_flat_subpaths() {
        // `@vitest/browser/{client,locators,matchers,utils}` get the `/browser/`
        // segment stripped, mirroring the import_statement rule.
        for (sub, expected) in [
            ("client", "vite-plus/test/client"),
            ("locators", "vite-plus/test/locators"),
            ("matchers", "vite-plus/test/matchers"),
            ("utils", "vite-plus/test/utils"),
        ] {
            let single = format!("const x = require('@vitest/browser/{sub}');");
            let result = rewrite_import_content(&single, &SkipPackages::default()).unwrap();
            assert!(result.updated, "single-quoted require @vitest/browser/{sub} should rewrite");
            assert_eq!(result.content, format!("const x = require('{expected}');"));

            let double = format!("const x = require(\"@vitest/browser/{sub}\");");
            let result = rewrite_import_content(&double, &SkipPackages::default()).unwrap();
            assert!(result.updated, "double-quoted require @vitest/browser/{sub} should rewrite");
            assert_eq!(result.content, format!("const x = require(\"{expected}\");"));
        }
    }

    #[test]
    fn test_rewrite_require_vitest_browser_playwright() {
        let content = r#"const x = require('@vitest/browser-playwright');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const x = require('vite-plus/test/browser-playwright');"#);
    }

    #[test]
    fn test_rewrite_require_vitest_browser_playwright_context() {
        let content = r#"const x = require('@vitest/browser-playwright/context');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const x = require('vite-plus/test/browser/context');"#);
    }

    #[test]
    fn test_rewrite_require_vitest_browser_playwright_provider() {
        let content = r#"const x = require('@vitest/browser-playwright/provider');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"const x = require('vite-plus/test/browser/providers/playwright');"#
        );
    }

    #[test]
    fn test_rewrite_require_vitest_browser_preview() {
        let content = r#"const x = require('@vitest/browser-preview');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const x = require('vite-plus/test/browser-preview');"#);
    }

    #[test]
    fn test_rewrite_require_vitest_browser_preview_context() {
        let content = r#"const x = require('@vitest/browser-preview/context');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const x = require('vite-plus/test/browser/context');"#);
    }

    #[test]
    fn test_rewrite_require_vitest_browser_preview_provider() {
        let content = r#"const x = require('@vitest/browser-preview/provider');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"const x = require('vite-plus/test/browser/providers/preview');"#
        );
    }

    #[test]
    fn test_rewrite_require_vitest_browser_webdriverio() {
        let content = r#"const x = require('@vitest/browser-webdriverio');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_require_vitest_browser_webdriverio_context() {
        let content = r#"const x = require('@vitest/browser-webdriverio/context');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_require_vitest_browser_webdriverio_provider() {
        let content = r#"const x = require('@vitest/browser-webdriverio/provider');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_require_tsdown() {
        let content = r#"const { defineConfig } = require('tsdown');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const { defineConfig } = require('vite-plus/pack');"#);
    }

    #[test]
    fn test_rewrite_require_tsdown_client() {
        let content = r#"require('tsdown/client');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"require('vite-plus/pack/client');"#);
    }

    #[test]
    fn test_rewrite_require_mixed_in_cjs_config() {
        // Mirrors a realistic `vitest.config.cjs` containing both the config
        // import and direct test specifier requires.
        let content = r#"const { defineConfig } = require('vitest/config');
const vi = require('vitest');
const { context } = require('@vitest/browser/context');
const { defineConfig: defineViteConfig } = require('vite');
const { build } = require('tsdown');

module.exports = defineConfig({});"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"const { defineConfig } = require('vite-plus');
const vi = require('vite-plus/test');
const { context } = require('vite-plus/test/browser/context');
const { defineConfig: defineViteConfig } = require('vite-plus');
const { build } = require('vite-plus/pack');

module.exports = defineConfig({});"#
        );
    }

    // -- Negative tests: require-shape rules must NOT match these --

    #[test]
    fn test_rewrite_require_does_not_match_custom_require_function() {
        // `my_require('vitest')` is NOT a literal `require` callee, so the
        // require-shape rules must leave it alone. (The string `'vitest'` is
        // also outside an import_statement / module / require call, so the
        // import-shape rules can't see it either.)
        let content = r#"const x = my_require('vitest');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_require_does_not_match_require_cache_index() {
        // `require.cache['vitest']` is a member access + index — there is no
        // `require(...)` call here, so the require-shape rules must not match.
        let content = r#"const x = require.cache['vitest'];"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_require_does_not_match_require_resolve() {
        // `require.resolve('vitest')` is a method call on `require`, not a
        // bare `require(...)` call — the rule constrains the callee to the
        // literal identifier `require`, so this is left alone.
        let content = r#"const x = require.resolve('vitest');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_require_respects_skip_vitest_peer_dependency() {
        // When vitest is in peerDependencies, the require-shape rule must
        // also be skipped (parity with the import-shape rule).
        let content = r#"const vi = require('vitest');
const { defineConfig } = require('vite');"#;
        let skip_packages = SkipPackages {
            skip_vite: false,
            skip_vitest: true,
            skip_vitest_browser: true,
            skip_vitest_browser_preview: true,
            skip_vitest_declarations: true,
            skip_tsdown: false,
            skip_oxfmt: false,
            skip_oxlint: false,
        };
        let result = rewrite_import_content(content, &skip_packages).unwrap();
        assert!(result.updated);
        // vitest require is NOT rewritten; vite require IS rewritten.
        assert_eq!(
            result.content,
            r#"const vi = require('vitest');
const { defineConfig } = require('vite-plus');"#
        );
    }

    // ====================================
    // Reference Types Rewriting Tests
    // ====================================

    #[test]
    fn test_rewrite_reference_types_vite_client_single_quotes() {
        let content = r#"/// <reference types='vite/client' />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"/// <reference types='vite-plus/client' />"#);
    }

    #[test]
    fn test_rewrite_reference_types_bare_vite() {
        let content = r#"/// <reference types="vite" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"/// <reference types="vite-plus" />"#);
    }

    #[test]
    fn test_rewrite_reference_types_vitest_browser() {
        let content = r#"/// <reference types="vitest/browser" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"/// <reference types="vite-plus/test/browser" />"#);
    }

    #[test]
    fn test_rewrite_reference_types_vitest_scoped_browser_flat_subpaths() {
        // `@vitest/browser/{client,locators,matchers,utils}` are exposed at the
        // *bare* `vite-plus/test/{name}` surface — the `/browser/` segment is stripped.
        for (sub, expected) in [
            ("client", "vite-plus/test/client"),
            ("locators", "vite-plus/test/locators"),
            ("matchers", "vite-plus/test/matchers"),
            ("utils", "vite-plus/test/utils"),
        ] {
            let content = format!(r#"/// <reference types="@vitest/browser/{sub}" />"#);
            let result = rewrite_import_content(&content, &SkipPackages::default()).unwrap();
            assert!(result.updated, "@vitest/browser/{sub} reference should be rewritten");
            assert_eq!(result.content, format!(r#"/// <reference types="{expected}" />"#));
        }
    }

    #[test]
    fn test_rewrite_reference_types_vitest_scoped_browser_playwright() {
        let content = r#"/// <reference types="@vitest/browser/providers/playwright" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"/// <reference types="vite-plus/test/browser/providers/playwright" />"#
        );
    }

    #[test]
    fn test_rewrite_reference_types_vitest_scoped_browser_playwright_pkg() {
        let content = r#"/// <reference types="@vitest/browser-playwright" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"/// <reference types="vite-plus/test/browser-playwright" />"#
        );
    }

    #[test]
    fn test_rewrite_reference_types_vitest_scoped_browser_webdriverio() {
        let content = r#"/// <reference types="@vitest/browser/providers/webdriverio" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"/// <reference types="@vitest/browser-webdriverio" />"#);
    }

    #[test]
    fn test_rewrite_reference_types_vitest_scoped_provider_context() {
        // `@vitest/browser-{provider}/context` references map onto the shared
        // `vite-plus/test/browser/context` export (the provider segment is dropped).
        for provider in ["playwright", "preview"] {
            let content =
                format!(r#"/// <reference types="@vitest/browser-{provider}/context" />"#);
            let result = rewrite_import_content(&content, &SkipPackages::default()).unwrap();
            assert!(result.updated, "@vitest/browser-{provider}/context should be rewritten");
            assert_eq!(
                result.content,
                r#"/// <reference types="vite-plus/test/browser/context" />"#
            );
        }
    }

    #[test]
    fn test_rewrite_reference_types_vitest_scoped_provider_entry() {
        // `@vitest/browser-{provider}/provider` references map to the provider
        // entry point under `vite-plus/test/browser/providers/{provider}`.
        for provider in ["playwright", "preview"] {
            let content =
                format!(r#"/// <reference types="@vitest/browser-{provider}/provider" />"#);
            let result = rewrite_import_content(&content, &SkipPackages::default()).unwrap();
            assert!(result.updated, "@vitest/browser-{provider}/provider should be rewritten");
            assert_eq!(
                result.content,
                format!(r#"/// <reference types="vite-plus/test/browser/providers/{provider}" />"#)
            );
        }
    }

    #[test]
    fn test_rewrite_reference_types_tsdown_client_rewritten() {
        // tsdown/client should be rewritten to vite-plus/pack/client
        let content = r#"/// <reference types="tsdown/client" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"/// <reference types="vite-plus/pack/client" />"#);
    }

    #[test]
    fn test_rewrite_reference_types_vitest_scoped_not_matching() {
        // Non-enumerated @vitest/* packages should NOT be rewritten
        let content = r#"/// <reference types="@vitest/coverage-v8" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_reference_types_inside_template_literal_not_rewritten() {
        // Reference-like content inside template literals should NOT be rewritten.
        // The preamble ends at the first non-comment line (`const`), so nothing is processed.
        let content = r#"const template = `
/// <reference types="vite/client" />
`;"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_reference_types_preamble_only() {
        // Only references in the preamble (before first statement) should be rewritten
        let content = r#"/// <reference types="vite/client" />
// A regular comment

const x = 1;
/// <reference types="vitest" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        // First reference (preamble) is rewritten; last one (after code) is not
        assert_eq!(
            result.content,
            r#"/// <reference types="vite-plus/client" />
// A regular comment

const x = 1;
/// <reference types="vitest" />"#
        );
    }

    #[test]
    fn test_rewrite_reference_types_after_block_comment() {
        // Block comments (/* ... */) should not end the preamble scan
        let content = "/* License: MIT */\n/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "/* License: MIT */\n/// <reference types=\"vite-plus/client\" />\n"
        );
    }

    #[test]
    fn test_rewrite_reference_types_after_multiline_block_comment() {
        // Multi-line block comments should be skipped entirely
        let content =
            "/*\n * License header\n * Copyright 2024\n */\n/// <reference types=\"vitest\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "/*\n * License header\n * Copyright 2024\n */\n/// <reference types=\"vite-plus/test\" />\n"
        );
    }

    #[test]
    fn test_rewrite_reference_types_block_comment_with_trailing_code() {
        // A single-line block comment followed by code should end the preamble
        let content = "/* banner */ const x = 1;\n/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_reference_types_block_comment_with_trailing_comment() {
        // A block comment followed by a line comment is still preamble
        let content = "/* banner */ // generated\n/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "/* banner */ // generated\n/// <reference types=\"vite-plus/client\" />\n"
        );
    }

    #[test]
    fn test_rewrite_reference_types_multiline_block_comment_closes_into_code() {
        // Multi-line block comment closing line has code after */ — end of preamble
        let content = "/*\n * License\n */ const x = 1;\n/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_reference_types_multiline_block_comment_closes_into_comment() {
        // Multi-line block comment closing line has only a comment after */ — still preamble
        let content = "/*\n * License\n */ // end\n/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "/*\n * License\n */ // end\n/// <reference types=\"vite-plus/client\" />\n"
        );
    }

    #[test]
    fn test_rewrite_reference_types_block_close_into_new_block_comment() {
        // `/* a */ /* b` closes first comment then opens a new multi-line one
        let content = "/* a */ /* b\n * still going */\n/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "/* a */ /* b\n * still going */\n/// <reference types=\"vite-plus/client\" />\n"
        );
    }

    #[test]
    fn test_rewrite_reference_types_multiple_inline_block_comments_then_code() {
        // `/* a */ /* b */ const x = 1;` — code after two closed block comments ends preamble
        let content = "/* a */ /* b */ const x = 1;\n/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_reference_types_multiple_inline_block_comments_no_code() {
        // `/* a */ /* b */` — only block comments, no trailing code, preamble continues
        let content = "/* a */ /* b */\n/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "/* a */ /* b */\n/// <reference types=\"vite-plus/client\" />\n"
        );
    }

    #[test]
    fn test_rewrite_reference_types_vitest_browser_providers_playwright() {
        // @vitest/browser/providers/playwright → vite-plus/test/browser/providers/playwright
        let content = r#"/// <reference types="@vitest/browser/providers/playwright" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"/// <reference types="vite-plus/test/browser/providers/playwright" />"#
        );
    }

    #[test]
    fn test_rewrite_reference_types_crlf() {
        // CRLF line endings should be preserved
        let content =
            "/// <reference types=\"vite/client\" />\r\n/// <reference types=\"vitest\" />\r\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "/// <reference types=\"vite-plus/client\" />\r\n/// <reference types=\"vite-plus/test\" />\r\n"
        );
    }

    #[test]
    fn test_rewrite_reference_types_crlf_with_block_comment() {
        // CRLF + block comment header
        let content =
            "/* License */\r\n/// <reference types=\"vite/client\" />\r\nconst x = 1;\r\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "/* License */\r\n/// <reference types=\"vite-plus/client\" />\r\nconst x = 1;\r\n"
        );
    }

    #[test]
    fn test_rewrite_reference_types_no_space_after_slashes() {
        // TypeScript accepts ///<reference without a space
        let content = r#"///<reference types="vite/client" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"///<reference types="vite-plus/client" />"#);
    }

    #[test]
    fn test_rewrite_reference_types_tab_after_slashes() {
        // TypeScript accepts ///\t<reference with a tab
        let content = "///\t<reference types=\"vite/client\" />";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, "///\t<reference types=\"vite-plus/client\" />");
    }

    #[test]
    fn test_rewrite_reference_types_after_shebang() {
        // Shebang lines should not end the preamble scan
        let content = "#!/usr/bin/env node\n/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "#!/usr/bin/env node\n/// <reference types=\"vite-plus/client\" />\n"
        );
    }

    #[test]
    fn test_rewrite_reference_types_after_bom() {
        // UTF-8 BOM should not end the preamble scan; BOM is stripped during rewrite
        let content = "\u{feff}/// <reference types=\"vite/client\" />\n";
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, "/// <reference types=\"vite-plus/client\" />\n");
    }

    #[test]
    fn test_rewrite_reference_types_bare_tsdown() {
        let content = r#"/// <reference types="tsdown" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"/// <reference types="vite-plus/pack" />"#);
    }

    #[test]
    fn test_rewrite_reference_types_already_migrated() {
        let content = r#"/// <reference types="vite-plus/client" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_reference_types_preserves_non_matching() {
        let content = r#"/// <reference types="node" />
/// <reference lib="es2015" />
/// <reference path="./types.d.ts" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_reference_types_with_leading_whitespace() {
        let content = r#"  /// <reference types="vite/client" />"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"  /// <reference types="vite-plus/client" />"#);
    }

    #[test]
    fn test_rewrite_reference_types_env_d_ts_style() {
        let content = r#"/// <reference types="vite/client" />
/// <reference types="vitest" />
/// <reference types="vitest/globals" />
/// <reference types="vitest/config" />
/// <reference types="@vitest/browser/context" />"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"/// <reference types="vite-plus/client" />
/// <reference types="vite-plus/test" />
/// <reference types="vite-plus/test/globals" />
/// <reference types="vite-plus" />
/// <reference types="vite-plus/test/browser/context" />"#
        );
    }

    #[test]
    fn test_rewrite_reference_types_mixed_with_imports() {
        let content = r#"/// <reference types="vite/client" />
import { defineConfig } from 'vite';

export default defineConfig({});"#;

        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"/// <reference types="vite-plus/client" />
import { defineConfig } from 'vite-plus';

export default defineConfig({});"#
        );
    }

    #[test]
    fn test_rewrite_reference_types_drops_reference_to_imported_module() {
        let import = "import { defineConfig } from 'vite-plus';\n";
        for (before, after) in [
            (
                "/// <reference types=\"vitest/config\" />\nimport { defineConfig } from 'vite';\n",
                import.to_string(),
            ),
            (
                "\n// Docs\n/// <reference types='vitest/config' />\n/// <reference types='vitest' />\n\nimport { defineConfig } from 'vite';\n",
                format!("\n// Docs\n/// <reference types='vite-plus/test' />\n\n{import}"),
            ),
            (
                "/// <reference types='vite' />\n\nimport {\n  defineConfig,\n} from 'vitest/config';\n",
                "import {\n  defineConfig,\n} from 'vite-plus';\n".to_string(),
            ),
            (
                "/// <reference types='vitest/config' />\nimport /* Vite's */ 'vite';\n",
                "import /* Vite's */ 'vite-plus';\n".to_string(),
            ),
            (
                "/// <reference types='vitest/config' />\n/*\nimport { defineConfig } from 'vite-plus';\n*/\nexport default {};\n",
                "/// <reference types='vite-plus' />\n/*\nimport { defineConfig } from 'vite-plus';\n*/\nexport default {};\n".to_string(),
            ),
            (
                "/// <reference types='vitest/config' />\nexport default { test: {} };\n",
                "/// <reference types='vite-plus' />\nexport default { test: {} };\n".to_string(),
            ),
        ] {
            let result = rewrite_import_content(before, &SkipPackages::default()).unwrap();
            assert_eq!(result.content, after);
        }
    }

    #[test]
    fn test_rewrite_reference_types_skip_vite() {
        let content = r#"/// <reference types="vite/client" />
/// <reference types="vitest" />"#;

        let skip_packages = SkipPackages {
            skip_vite: true,
            skip_vitest: false,
            skip_vitest_browser: false,
            skip_vitest_browser_preview: false,
            skip_vitest_declarations: false,
            skip_tsdown: false,
            skip_oxfmt: false,
            skip_oxlint: false,
        };
        let result = rewrite_import_content(content, &skip_packages).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"/// <reference types="vite/client" />
/// <reference types="vite-plus/test" />"#
        );
    }

    #[test]
    fn test_rewrite_reference_types_skip_vitest() {
        let content = r#"/// <reference types="vite/client" />
/// <reference types="vitest" />
/// <reference types="@vitest/browser/matchers" />"#;

        let skip_packages = SkipPackages {
            skip_vite: false,
            skip_vitest: true,
            skip_vitest_browser: true,
            skip_vitest_browser_preview: true,
            skip_vitest_declarations: true,
            skip_tsdown: false,
            skip_oxfmt: false,
            skip_oxlint: false,
        };
        let result = rewrite_import_content(content, &skip_packages).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"/// <reference types="vite-plus/client" />
/// <reference types="vitest" />
/// <reference types="@vitest/browser/matchers" />"#
        );
    }

    #[test]
    fn test_rewrite_reference_types_skip_tsdown() {
        let content = r#"/// <reference types="tsdown/client" />
/// <reference types="vite/client" />"#;

        let skip_packages = SkipPackages {
            skip_vite: false,
            skip_vitest: false,
            skip_vitest_browser: false,
            skip_vitest_browser_preview: false,
            skip_vitest_declarations: false,
            skip_tsdown: true,
            skip_oxfmt: false,
            skip_oxlint: false,
        };
        let result = rewrite_import_content(content, &skip_packages).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"/// <reference types="tsdown/client" />
/// <reference types="vite-plus/client" />"#
        );
    }

    #[test]
    fn test_rewrite_reference_types_skip_all() {
        let content = r#"/// <reference types="vite/client" />
/// <reference types="vitest" />
/// <reference types="tsdown/client" />"#;

        let skip_packages = SkipPackages {
            skip_vite: true,
            skip_vitest: true,
            skip_vitest_browser: true,
            skip_vitest_browser_preview: true,
            skip_vitest_declarations: true,
            skip_tsdown: true,
            skip_oxfmt: true,
            skip_oxlint: true,
        };
        let result = rewrite_import_content(content, &skip_packages).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    // ====================================
    // Re-export (`export ... from '...'`) Rewriting Tests
    // ====================================
    //
    // These mirror the `import_statement` rewrites for the `export_statement`
    // tree-sitter kind, which covers `export { x } from 'mod'`,
    // `export * from 'mod'`, `export * as ns from 'mod'`, and
    // `export type { x } from 'mod'`. Without these sibling rules, projects
    // that re-export from `@vitest/browser-playwright` (or the other browser
    // provider packages that `rewritePackageJson()` removes from package.json)
    // would silently end up with `ERR_PACKAGE_PATH_NOT_EXPORTED` at runtime.

    #[test]
    fn test_rewrite_export_named_from_vite() {
        let content = r#"export { defineConfig } from 'vite';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"export { defineConfig } from 'vite-plus';"#);
    }

    #[test]
    fn test_rewrite_export_named_from_tsdown() {
        let content = r#"export { defineConfig } from 'tsdown';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"export { defineConfig } from 'vite-plus/pack';"#);
    }

    #[test]
    fn test_rewrite_export_named_from_vitest_browser_context() {
        // `export { page } from '@vitest/browser/context'` — the regression
        // case called out in the chatgpt-codex review.
        let content = r#"export { page } from '@vitest/browser/context';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"export { page } from 'vite-plus/test/browser/context';"#);
    }

    #[test]
    fn test_rewrite_export_star_from_vitest_browser_playwright() {
        // `export * from '@vitest/browser-playwright'` — the package is dropped
        // from package.json by `rewritePackageJson()`, so it MUST be rewritten
        // to avoid `ERR_PACKAGE_PATH_NOT_EXPORTED` under strict pnpm/PnP.
        let content = r#"export * from '@vitest/browser-playwright';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"export * from 'vite-plus/test/browser-playwright';"#);
    }

    #[test]
    fn test_rewrite_export_star_as_ns_from_vitest() {
        // `export * as ns from 'vitest'` (namespace re-export).
        let content = r#"export * as vi from 'vitest';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"export * as vi from 'vite-plus/test';"#);
    }

    #[test]
    fn test_rewrite_export_type_from_vitest_config() {
        // `export type { Config } from 'vitest/config'` — type-only re-export.
        // `vitest/config` collapses to bare `vite-plus` (matches the
        // import-shape rule).
        let content = r#"export type { Config } from 'vitest/config';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"export type { Config } from 'vite-plus';"#);
    }

    #[test]
    fn test_rewrite_export_named_from_vitest_browser_preview() {
        let content = r#"export { preview } from "@vitest/browser-preview";"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"export { preview } from "vite-plus/test/browser-preview";"#);
    }

    #[test]
    fn test_rewrite_export_star_from_vitest_browser_webdriverio_provider() {
        // `@vitest/browser-{provider}/provider` maps onto the shared
        // `vite-plus/test/browser/providers/{provider}` entry point.
        let content = r#"export * from '@vitest/browser-webdriverio/provider';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_export_named_from_vite_subpath() {
        let content = r#"export { ModuleRunner } from 'vite/module-runner';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"export { ModuleRunner } from 'vite-plus/module-runner';"#);
    }

    #[test]
    fn test_rewrite_export_value_with_vitest_string_literal_not_rewritten() {
        // A plain value declaration whose initializer is the string `'vitest'`
        // is NOT a re-export — the string literal is outside any
        // import_statement / export_statement / require call and must be left
        // alone.
        let content = r#"export const foo = 'vitest';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    // =========================================
    // Dynamic import() and TS import-type tests
    // =========================================

    #[test]
    fn test_rewrite_dynamic_import_vite() {
        let content = r#"const m = await import('vite');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const m = await import('vite-plus');"#);
    }

    #[test]
    fn test_rewrite_dynamic_import_vite_subpath() {
        let content = r#"const m = await import("vite/module-runner");"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const m = await import("vite-plus/module-runner");"#);
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest() {
        let content = r#"const m = await import('vitest');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const m = await import('vite-plus/test');"#);
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_config() {
        let content = r#"const m = await import('vitest/config');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const m = await import('vite-plus');"#);
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_subpath() {
        let content = r#"const m = await import('vitest/node');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const m = await import('vite-plus/test/node');"#);
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_browser() {
        let content = r#"const provider = await import('@vitest/browser');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const provider = await import('vite-plus/test/browser');"#);
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_browser_context() {
        let content = r#"const ctx = await import('@vitest/browser/context');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"const ctx = await import('vite-plus/test/browser/context');"#
        );
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_browser_flat_subpath() {
        // `@vitest/browser/{client,locators,matchers,utils}` strips the
        // `/browser/` segment, matching the static-import rule.
        for (sub, expected) in [
            ("client", "vite-plus/test/client"),
            ("locators", "vite-plus/test/locators"),
            ("matchers", "vite-plus/test/matchers"),
            ("utils", "vite-plus/test/utils"),
        ] {
            let content = format!("const x = await import('@vitest/browser/{sub}');");
            let result = rewrite_import_content(&content, &SkipPackages::default()).unwrap();
            assert!(result.updated, "dynamic import of @vitest/browser/{sub} should be rewritten");
            assert_eq!(result.content, format!("const x = await import('{expected}');"));
        }
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_browser_playwright() {
        let content = r#"const p = await import('@vitest/browser-playwright');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"const p = await import('vite-plus/test/browser-playwright');"#
        );
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_browser_playwright_context() {
        let content = r#"const p = await import('@vitest/browser-playwright/context');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const p = await import('vite-plus/test/browser/context');"#);
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_browser_playwright_provider() {
        let content = r#"const p = await import('@vitest/browser-playwright/provider');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"const p = await import('vite-plus/test/browser/providers/playwright');"#
        );
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_browser_preview_provider() {
        let content = r#"const p = await import('@vitest/browser-preview/provider');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"const p = await import('vite-plus/test/browser/providers/preview');"#
        );
    }

    #[test]
    fn test_rewrite_dynamic_import_vitest_browser_webdriverio_provider() {
        let content = r#"const p = await import('@vitest/browser-webdriverio/provider');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_dynamic_import_tsdown() {
        let content = r#"const m = await import('tsdown');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const m = await import('vite-plus/pack');"#);
    }

    #[test]
    fn test_rewrite_dynamic_import_tsdown_client() {
        let content = r#"const m = await import('tsdown/client');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const m = await import('vite-plus/pack/client');"#);
    }

    #[test]
    fn test_rewrite_ts_import_type_vitest_browser_context() {
        // TS type-position `typeof import('@vitest/browser/context')` is also
        // a `call_expression` with the special `import` token as callee, so
        // the same rule covers it.
        let content = r#"type C = typeof import('@vitest/browser/context');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"type C = typeof import('vite-plus/test/browser/context');"#);
    }

    #[test]
    fn test_rewrite_ts_import_type_vitest_browser_playwright() {
        let content = r#"type P = typeof import('@vitest/browser-playwright');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"type P = typeof import('vite-plus/test/browser-playwright');"#
        );
    }

    #[test]
    fn test_rewrite_dynamic_import_does_not_touch_string_literal_args() {
        // A string literal that *contains* an `import('@vitest/browser')`-looking
        // payload must NOT be rewritten — it is not a real dynamic import.
        let content = r#"const x = "import('@vitest/browser')";"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_dynamic_import_does_not_touch_member_call_named_import() {
        // A property-access call like `obj.import('@vitest/browser')` is a
        // user-defined function, not a dynamic import expression. Its callee
        // node-kind is `member_expression`, not `import`, so the rule must
        // not match.
        let content = r#"const p = obj.import('@vitest/browser');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_dynamic_import_mixed_with_static_imports() {
        // Verifies a mixed file with static, dynamic, and TS-type imports.
        let content = r#"import { describe } from 'vitest';
const browser = await import('@vitest/browser');
type C = typeof import('@vitest/browser/context');
const provider = await import('@vitest/browser-playwright');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { describe } from 'vite-plus/test';
const browser = await import('vite-plus/test/browser');
type C = typeof import('vite-plus/test/browser/context');
const provider = await import('vite-plus/test/browser-playwright');"#
        );
    }

    // `vitest/package.json` is a metadata-access pattern (typically used to
    // read the vitest version). Rewriting it to `vite-plus/test/package.json`
    // would fail at runtime with `ERR_PACKAGE_PATH_NOT_EXPORTED` because
    // `syncTestPackageExports()` deliberately skips the upstream
    // `./package.json` export. The catch-all `vitest/*` subpath rules MUST
    // leave it alone so the original specifier still resolves through the
    // transitively-installed `vitest` dependency.

    #[test]
    fn test_rewrite_import_content_vitest_package_json_static_import() {
        let content = r#"import pkg from 'vitest/package.json';

console.log(pkg.version);"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_vitest_package_json_static_import_double_quotes() {
        let content = r#"import pkg from "vitest/package.json";

console.log(pkg.version);"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_vitest_package_json_require() {
        let content = r#"const pkg = require('vitest/package.json');

console.log(pkg.version);"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_vitest_package_json_dynamic_import() {
        let content = r#"const pkg = await import('vitest/package.json');

console.log(pkg.version);"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_vitest_package_json_typeof_import() {
        let content = r#"type Pkg = typeof import('vitest/package.json');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_vitest_package_json_export_from() {
        let content = r#"export { version } from 'vitest/package.json';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_vitest_config_still_rewritten() {
        // Sanity check: the `package.json` exclusion must not interfere with
        // the existing `vitest/config` → `vite-plus` rule (which produces a
        // bare `vite-plus` target, NOT `vite-plus/test/config`).
        let content = r#"import 'vitest/config';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"import 'vite-plus';"#);
    }

    #[test]
    fn test_rewrite_import_content_vitest_unknown_package_json_suffix_is_preserved() {
        let content = r#"import 'vitest/package.json.js';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    // The `rewrite-vitest-subpath-*` rules now explicitly exclude `vitest/config`
    // via `not: regex: ^['"]vitest/(package\.json|config)['"]$` to make the intent
    // robust against rule-reordering or ast-grep conflict-resolution changes.
    // Unknown paths such as `vitest/config-extra` must remain untouched too.

    #[test]
    fn test_rewrite_import_content_vitest_config_export_not_subpath_rewritten() {
        // `export ... from 'vitest/config'` must collapse to `vite-plus` (bare),
        // NOT `vite-plus/test/config`. The subpath rule's `not` exclusion prevents
        // the wrong fix from firing.
        let content = r#"export type { Config } from 'vitest/config';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"export type { Config } from 'vite-plus';"#);
    }

    #[test]
    fn test_rewrite_import_content_vitest_config_require_not_subpath_rewritten() {
        // `require('vitest/config')` must collapse to `vite-plus` (bare),
        // NOT `vite-plus/test/config`.
        let content = r#"const { defineConfig } = require('vitest/config');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const { defineConfig } = require('vite-plus');"#);
    }

    #[test]
    fn test_rewrite_import_content_vitest_config_dynamic_import_not_subpath_rewritten() {
        // `import('vitest/config')` must collapse to `vite-plus` (bare),
        // NOT `vite-plus/test/config`.
        let content = r#"const m = await import('vitest/config');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(result.updated);
        assert_eq!(result.content, r#"const m = await import('vite-plus');"#);
    }

    #[test]
    fn test_rewrite_import_content_vitest_config_extra_subpath_static_import() {
        let content = r#"import { something } from 'vitest/config-extra';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_vitest_config_extra_subpath_export() {
        // Same sanity check for export_statement shape.
        let content = r#"export { something } from 'vitest/config-extra';"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_vitest_config_extra_subpath_require() {
        // Same sanity check for require() shape.
        let content = r#"const m = require('vitest/config-extra');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_rewrite_import_content_vitest_config_extra_subpath_dynamic_import() {
        // Same sanity check for dynamic import() shape.
        let content = r#"const m = await import('vitest/config-extra');"#;
        let result = rewrite_import_content(content, &SkipPackages::default()).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, content);
    }

    #[test]
    fn test_vitest_v5_canonical_entry_points() {
        for (source, target) in VITEST_V5_ENTRY_POINTS.iter() {
            for template in [
                "import { value } from 'SOURCE';",
                "import * as values from 'SOURCE';",
                "export { value } from 'SOURCE';",
                "export * from 'SOURCE';",
                "const value = require('SOURCE');",
                "const value = import('SOURCE');",
                "type Value = typeof import('SOURCE');",
                "/// <reference types=\"SOURCE\" /> // retain comment",
            ] {
                let content = template.replace("SOURCE", source);
                let result = rewrite_import_content(&content, &SkipPackages::default()).unwrap();
                assert_eq!(result.content, template.replace("SOURCE", target), "{content}");
                let repeated =
                    rewrite_import_content(&result.content, &SkipPackages::default()).unwrap();
                assert!(!repeated.updated, "{content}");
                assert_eq!(repeated.content, result.content, "{content}");
            }
        }
    }

    #[test]
    fn test_vitest_v5_removed_entry_points_are_preserved() {
        for source in [
            "vitest/runners",
            "vitest/suite",
            "vitest/internal/module-runner",
            "vitest/plugins/expect",
            "vitest/unknown",
        ] {
            let content = format!("import {{ value }} from '{source}';");
            let result = rewrite_import_content(&content, &SkipPackages::default()).unwrap();
            assert!(!result.updated, "{source}");
            assert_eq!(result.content, content);
        }
    }
}
