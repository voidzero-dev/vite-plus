use ast_grep_config::{GlobalRules, RuleConfig, from_yaml_string};
use ast_grep_core::{AstGrep, replacer::Replacer, tree_sitter::StrDoc};
use ast_grep_language::{LanguageExt, SupportLang};
use vp_error::Error;

/// Load ast-grep rules from YAML string
pub fn load_rules(yaml: &str) -> Result<Vec<RuleConfig<SupportLang>>, Error> {
    let globals = GlobalRules::default();
    let rules: Vec<RuleConfig<SupportLang>> = from_yaml_string::<SupportLang>(yaml, &globals)?;
    Ok(rules)
}

/// Apply pre-loaded ast-grep rules to content
///
/// This is useful when you need to apply the same rules multiple times
/// (e.g., processing multiple scripts in a loop).
///
/// # Arguments
///
/// * `content` - The source content to transform
/// * `rules` - Pre-loaded ast-grep rules
///
/// # Returns
///
/// The transformed content (always returns a new string, even if unchanged)
pub fn apply_loaded_rules<'a>(
    content: &str,
    rules: impl IntoIterator<Item = &'a RuleConfig<SupportLang>>,
) -> String {
    let mut current = content.to_string();
    let mut parsed: Option<AstGrep<StrDoc<SupportLang>>> = None;

    for rule in rules {
        // Get the fixer if available (rules without fix are pure lint, skip them)
        let fixers = match rule.get_fixer() {
            Ok(f) if !f.is_empty() => f,
            _ => continue,
        };

        // Rules usually leave a file unchanged. Reuse its tree until an edit or
        // a different rule language requires parsing the current text again.
        if parsed.as_ref().is_none_or(|grep| *grep.lang() != rule.language) {
            parsed = Some(rule.language.ast_grep(&current));
        }
        let root = parsed.as_ref().unwrap().root();

        // Collect all matches and their replacements
        let mut replacements = Vec::new();
        for node in root.find_all(&rule.matcher) {
            let range = node.range();
            let replacement_bytes = fixers[0].generate_replacement(&node);
            let replacement_str = String::from_utf8_lossy(&replacement_bytes).to_string();
            replacements.push((range.start, range.end, replacement_str));
        }

        if replacements.is_empty() {
            continue;
        }

        // Replace from back to front to maintain correct positions
        replacements.sort_by_key(|(start, _, _)| std::cmp::Reverse(*start));

        for (start, end, replacement) in replacements {
            current.replace_range(start..end, &replacement);
        }
        parsed = None;
    }

    current
}

#[cfg(test)]
mod tests {
    use super::{apply_loaded_rules, load_rules};

    #[test]
    fn later_rules_see_earlier_edits_and_updated_offsets() {
        let rules = r#"
id: unchanged
language: TypeScript
rule:
  pattern: missing()
fix: present()
---
id: rename
language: TypeScript
rule:
  pattern: before()
fix: intermediateName()
---
id: rename-again
language: TypeScript
rule:
  pattern: intermediateName()
fix: after()
"#;
        let result = apply_loaded_rules("before(); before();", &load_rules(rules).unwrap());
        assert_eq!(result, "after(); after();");
    }

    #[test]
    fn unchanged_content_is_reparsed_when_the_rule_language_changes() {
        let rules = r#"
id: typescript
language: TypeScript
rule:
  pattern: missing()
fix: present()
---
id: bash
language: Bash
rule:
  pattern: echo $TEXT
fix: printf $TEXT
"#;
        let result = apply_loaded_rules("echo hello", &load_rules(rules).unwrap());
        assert_eq!(result, "printf hello");
    }
}
