//! Unit tests for the snapshot redaction rules, covering the edge cases that
//! cannot be exercised deterministically through cross-platform fixtures:
//! ConPTY row padding, Debug-escaped separators, and URL survival. The
//! Windows-gated assertions run for real in the Windows nextest-archive job.
#![expect(clippy::disallowed_types, reason = "standalone test uses std types")]
#![expect(clippy::disallowed_macros, reason = "standalone test uses std macros")]
#![expect(clippy::disallowed_methods, reason = "standalone test uses std methods")]

#[path = "cli_snapshots/redact.rs"]
mod redact;

use redact::{redact_output, redact_version_probe_output};

const TS7_WARNING: &str = "warn: The `tsgo` generator on TypeScript 7.0 is deprecated and will be removed in the next minor. Upgrade to TypeScript 7.1 or later.";

#[test]
fn normalizes_pack_warning_interleavings_without_dropping_messages() {
    let startup = [
        "ℹ entry: ./src/index.ts",
        "ℹ tsconfig: tsconfig.json",
        "ℹ Build start",
        "ℹ Emit types with typescript@<version>",
    ];
    for copies in [1, 2] {
        for position in 0..=startup.len() {
            for ending in ["", "\n"] {
                let mut lines = startup.to_vec();
                lines.splice(position..position, std::iter::repeat_n(TS7_WARNING, copies));
                let mut expected = startup.to_vec();
                expected.splice(3..3, std::iter::repeat_n(TS7_WARNING, copies));
                let expected = format!("{}{}", expected.join("\n"), ending);
                let input = format!("{}{}", lines.join("\n"), ending);
                for input in [input.clone(), input.replace('\n', "\r\n")] {
                    assert_eq!(redact_output(input, &[], true), expected);
                }
            }
        }
    }
}

#[test]
fn keeps_pack_warnings_outside_a_complete_startup_block_in_place() {
    for lines in [
        vec![TS7_WARNING, "ℹ Emit types with typescript@<version>"],
        vec!["ℹ entry: a.ts", TS7_WARNING, "warn: plugin failed", "ℹ Build start"],
        vec!["ℹ entry: a.ts", TS7_WARNING, "", "ℹ Build start"],
        vec!["ℹ entry: a.ts", TS7_WARNING, "$ vp pack", "ℹ Build start"],
        vec!["ℹ entry: a.ts", TS7_WARNING, "ℹ Build start", "ℹ Build start"],
        vec!["ℹ entry: a.ts", TS7_WARNING, "ℹ entry: b.ts", "ℹ Build start"],
        vec!["ℹ entry: a.ts", "warn: another warning", "ℹ Build start"],
    ] {
        let input = lines.join("\n");
        assert_eq!(redact_output(input.clone(), &[], true), input);
    }
}

#[test]
fn masks_the_compiler_version_only_in_the_pack_emit_line() {
    let input = concat!(
        "ℹ Emit types with tsrs@7.1.0\n",
        "ℹ Emit types with typescript@7.1.0-beta\n",
        "ℹ Emit types with @typescript/native-preview@7.0.0-dev.20250101.1\n",
        "Package compiler: typescript@7.1.2\n",
    );
    let expected = concat!(
        "ℹ Emit types with tsrs@<version>\n",
        "ℹ Emit types with typescript@<version>\n",
        "ℹ Emit types with @typescript/native-preview@<version>\n",
        "Package compiler: typescript@7.1.2\n",
    );
    assert_eq!(redact_output(input.into(), &[], true), expected);
}

#[test]
fn normalizes_concurrent_tsup_workers_without_changing_each_workers_order() {
    let js =
        ["CJS Build start", "CJS dist/index.cjs <size> B", "CJS ⚡️ Build success in <duration>"];
    let dts =
        ["DTS Build start", "DTS ⚡️ Build success in <duration>", "DTS dist/index.d.cts <size> B"];
    // Enumerate every interleaving while preserving each worker's own order.
    for mask in (0u32..64).filter(|mask| mask.count_ones() == 3) {
        let mut js_lines = js.iter();
        let mut dts_lines = dts.iter();
        let lines: Vec<_> = (0..6)
            .map(|bit| {
                if mask & (1 << bit) == 0 {
                    *js_lines.next().unwrap()
                } else {
                    *dts_lines.next().unwrap()
                }
            })
            .collect();
        for ending in ["", "\n"] {
            let input = format!("{}{}", lines.join("\n"), ending);
            let expected = format!("{}{}", [js, dts].concat().join("\n"), ending);
            for input in [input.clone(), input.replace('\n', "\r\n")] {
                assert_eq!(redact_output(input, &[], true), expected);
            }
        }
    }
}

#[test]
fn preserves_tsup_artifacts_and_separate_builds() {
    let input = concat!(
        "ESM Build start\nDTS Build start\nCJS Build start\n",
        "ESM dist/index.mjs 10 B\nCJS dist/z.cjs 20 B\nCJS dist/a.cjs 30 B\n",
        "CJS dist/a.cjs 30 B\nDTS ⚡️ Build success in 1.5s\n",
        "DTS dist/index.d.ts 15 B\nCJS ⚡️ Build success in 20ms\n",
        "ESM ⚡️ Build success in 30ms\n",
    );
    let expected = concat!(
        "CJS Build start\nCJS dist/z.cjs <size> B\nCJS dist/a.cjs <size> B\n",
        "CJS dist/a.cjs <size> B\nCJS ⚡️ Build success in <duration>\n",
        "ESM Build start\nESM dist/index.mjs <size> B\nESM ⚡️ Build success in <duration>\n",
        "DTS Build start\nDTS ⚡️ Build success in <duration>\nDTS dist/index.d.ts <size> B\n",
    );
    assert_eq!(
        redact_output(format!("$ vp run build a\n{input}$ vp run build b\n{input}"), &[], true),
        format!("$ vp run build a\n{expected}$ vp run build b\n{expected}")
    );
}

#[test]
fn preserves_incomplete_or_failed_tsup_builds() {
    for input in [
        "DTS Build start\nCJS Build start\nCJS ⚡️ Build success in <duration>\n",
        "DTS Build start\nCJS Build start\nCJS Build start\nCJS ⚡️ Build success in <duration>\nDTS ⚡️ Build success in <duration>\n",
        "DTS Build start\nCJS Build start\nCJS ⚡️ Build success in <duration>\nCJS ⚡️ Build success in <duration>\nDTS ⚡️ Build success in <duration>\n",
        "DTS Build start\nCJS Build start\nError: build failed\nCJS ⚡️ Build success in <duration>\nDTS ⚡️ Build success in <duration>\n",
        "DTS Build start\nCJS Build start\nwarn: plugin warning\nCJS ⚡️ Build success in <duration>\nDTS ⚡️ Build success in <duration>\n",
    ] {
        assert_eq!(redact_output(input.into(), &[], true), input);
    }
}

#[test]
fn masks_yarn_compound_elapsed_times_as_one_duration() {
    for elapsed in ["999ms", "1s", "1s 0ms", "1m 2s", "1h 2m 3s 4ms"] {
        let input = format!(
            "➤ YN0000: Done in {elapsed}\n\
             ➤ YN0000: · Done with warnings in {elapsed}\n\
             ➤ YN0000: · Done with errors in {elapsed}\n\
             ➤ YN0000: · Failed with errors in {elapsed}\n\
             [app]: Process exited (exit code 0), completed in {elapsed}\n"
        );
        assert_eq!(
            redact_output(input, &[], true),
            "➤ YN0000: Done in <duration>\n\
             ➤ YN0000: · Done with warnings in <duration>\n\
             ➤ YN0000: · Done with errors in <duration>\n\
             ➤ YN0000: · Failed with errors in <duration>\n\
             [app]: Process exited (exit code 0), completed in <duration>\n"
        );
    }
    assert_eq!(
        redact_output("timings: 1s 200ms\ntransform 1s, tests 200ms\n".to_owned(), &[], true),
        "timings: <duration> <duration>\ntransform <duration>, tests <duration>\n"
    );
}

#[test]
fn masks_durations_with_a_space_before_the_unit() {
    assert_eq!(
        redact_output("  VITE+ v1.2.0  ready in 123 ms\n".to_owned(), &[], true),
        "  VITE+ <version>  ready in <duration>\n"
    );
}

#[test]
fn omits_optional_yarn_step_timing_without_hiding_completion_text() {
    for suffix in ["", " in 999ms", " in 1s", " in 1s 0ms", " in 1m 2s"] {
        assert_eq!(
            redact_output(format!("➤ YN0000: └ Completed{suffix}\n"), &[], true),
            "➤ YN0000: └ Completed\n"
        );
    }
    assert_eq!(
        redact_output("Completed in 1s 2ms\n".to_owned(), &[], true),
        "Completed in <duration>\n"
    );
}

#[test]
fn masks_only_the_vitest_help_version_banner() {
    for version in ["4.1.11", "5.0.1", "5.1.0-rc.1+build.2"] {
        let input = format!("vitest/{version}\n\nUsage:\n  $ vitest [...filters]\n");
        assert_eq!(
            redact_output(input, &[], true),
            "vitest/<version>\n\nUsage:\n  $ vitest [...filters]\n"
        );
    }
    let input = concat!(
        "fixture: vitest/5.0.1\n",
        "vitest/5.0.1/config.js\n",
        "https://example.com/vitest/5.0.1\n",
        "installed vitest@5.0.1\n",
        "5.0.1\n",
    );
    assert_eq!(redact_output(input.to_owned(), &[], true), input);
}

#[test]
fn masks_vitest_v5_timing_but_preserves_coverage_percentages() {
    let input = " Duration  112ms (transform 57%, import 28%, worker 8%, tests 6%)\nCoverage 90%\n";
    assert_eq!(
        redact_output(input.to_owned(), &[], true),
        " Duration  <duration> (<timing>)\nCoverage 90%\n"
    );
}

#[test]
fn omits_optional_vitest_transform_cache_hint() {
    let summary = " Tests  1 passed (1)\n Duration  3.4s (transform 84%, tests 16%)\n";
    for project in ["", "[unit] "] {
        for ci_hint in [
            "",
            "           on CI this only helps when the cache directory is persisted between runs\n",
        ] {
            let hint = format!(
                "\n Transform {project}transforming modules took 2.8s · 84% of tracked time, re-done on every run\n\
                 {}persist transforms across runs with fsModuleCache: true\n\
                 {ci_hint}{}learn more: https://vitest.dev/guide/improving-performance#caching-between-reruns\n",
                "           ", "           "
            );
            let expected = redact_output(summary.to_owned(), &[], true);
            assert_eq!(redact_output(format!("{summary}{hint}"), &[], true), expected);
            assert_eq!(
                redact_output(format!("{summary}{}", hint.trim_end_matches('\n')), &[], true),
                expected
            );
            assert_eq!(
                redact_output(format!("{summary}{hint}").replace('\n', "\r\n"), &[], true),
                expected
            );
            assert_eq!(
                redact_output(format!("{summary}{hint}\nnext command\n"), &[], true),
                format!("{expected}\nnext command\n")
            );
        }
    }
}

#[test]
fn preserves_transform_errors_and_incomplete_cache_hints() {
    for input in [
        "Transform failed: cannot load module\n",
        "\n Transform transforming modules took 2.8s · 84% of tracked time, re-done on every run\n",
        "persist transforms across runs with fsModuleCache: true\n",
        "learn more: https://example.com/improving-performance\n",
    ] {
        assert_eq!(redact_output(input.to_owned(), &[], true), input.replace("2.8s", "<duration>"));
    }
}

const ROLLDOWN_TIMINGS_HEADER: &str =
    "[PLUGIN_TIMINGS] JavaScript callbacks ran for 1.3s of the 1.31s build (99%).\n";
const ROLLDOWN_TIMINGS_LEARN_MORE: &str =
    "Learn more at https://rolldown.rs/reference/InputOptions.checks#bundlertimings\n";

#[test]
fn omits_optional_rolldown_bundler_timings_block() {
    let summary = "ℹ 2 files, total: 0.21 kB\n";
    let done = "✔ Build complete in 1306ms\n";
    for rows in [
        "   1.22s     93%      1  1.22s  1.22s  plugin rolldown-plugin-dts:generate · buildStart\n",
        concat!(
            "  980ms     84%      1  980ms  980ms  plugin rolldown-plugin-dts:generate · buildStart\n",
            "  120ms     10%      3   40ms   60ms  plugin vite-plus:external-dts-type-only · resolveId\n",
        ),
    ] {
        let block = format!(
            "{ROLLDOWN_TIMINGS_HEADER}\n  total  %build  calls   avg   max  callback\n{rows}\n{ROLLDOWN_TIMINGS_LEARN_MORE}\n"
        );
        let expected = redact_output(format!("{summary}{done}"), &[], true);
        assert_eq!(redact_output(format!("{summary}{block}{done}"), &[], true), expected);
        assert_eq!(
            redact_output(format!("{summary}{block}{done}").replace('\n', "\r\n"), &[], true),
            expected
        );
        assert_eq!(
            redact_output(format!("{summary}{block}"), &[], true),
            redact_output(summary.to_owned(), &[], true)
        );
    }
}

// The block body differs between builds and Rolldown versions: notes after the
// table, another headline when `closeBundle` outruns the build, or new text.
#[test]
fn omits_rolldown_bundler_timings_block_with_any_body() {
    let summary = "ℹ 2 files, total: 0.21 kB\n";
    let done = "✔ Build complete in 1306ms\n";
    let longer_header = concat!(
        "[PLUGIN_TIMINGS] JavaScript callbacks ran for 7.4s, longer than the 7.1s build.\n",
        "Hooks like `closeBundle` run after the build ends.\n",
    );
    for (header, rows, notes) in [
        (
            ROLLDOWN_TIMINGS_HEADER,
            concat!(
                "   1.3s     99%      2   650ms  1.3s  plugin tsdown:node-protocol · resolveId\n",
                "   1.3s     99%      4  325ms  1.3s  plugin tsdown:deps · resolveId\n",
                "   1.3s     99%      1   1.3s  1.3s  plugin rolldown-plugin-dts:fake-js · transform\n",
            ),
            "\nSome callbacks overlapped, so the rows add up to more than 1.3s.\n",
        ),
        (
            ROLLDOWN_TIMINGS_HEADER,
            concat!(
                "  980ms     75%      1  980ms  980ms  plugin rolldown-plugin-dts:generate · buildStart\n",
                "      -       -      3      -      -  plugin vite:css · transform\n",
                "  … and 2 more callbacks over 1s\n",
                "  … and 1 more callback without a time\n",
            ),
            concat!(
                "\nA \"-\" means calls of that hook overlapped, so their times include other work.\n",
                "To see how much CPU time that hook uses, run the build with `node --cpu-prof`.\n",
            ),
        ),
        (
            longer_header,
            "   7.4s    100%      1   7.4s   7.4s  plugin vite-plus:report · closeBundle\n",
            "",
        ),
        (
            ROLLDOWN_TIMINGS_HEADER,
            "   1.3s     99%      1   1.3s   1.3s  plugin a · transform\n",
            "\nA note that a later Rolldown version adds.\n",
        ),
    ] {
        let block = format!(
            "{header}\n  total  %build  calls    avg    max  callback\n{rows}{notes}\n{ROLLDOWN_TIMINGS_LEARN_MORE}\n"
        );
        let expected = redact_output(format!("{summary}{done}"), &[], true);
        assert_eq!(redact_output(format!("{summary}{block}{done}"), &[], true), expected);
    }
}

#[test]
fn preserves_other_rolldown_diagnostics_and_incomplete_timing_blocks() {
    let warning = "[PLUGIN_WARNING] plugin rolldown-plugin-dts: declaration output is missing\n";
    for input in [
        ROLLDOWN_TIMINGS_HEADER.to_owned(),
        warning.to_owned(),
        format!("{ROLLDOWN_TIMINGS_HEADER}{warning}\n{ROLLDOWN_TIMINGS_LEARN_MORE}"),
    ] {
        assert_eq!(
            redact_output(input.clone(), &[], true),
            input.replace("1.31s", "<duration>").replace("1.3s", "<duration>")
        );
    }
    // A block without its last line ends at the next header, so the match
    // cannot remove the output between two blocks.
    let truncated = format!("{ROLLDOWN_TIMINGS_HEADER}other output\n");
    assert_eq!(
        redact_output(
            format!("{truncated}{ROLLDOWN_TIMINGS_HEADER}\n{ROLLDOWN_TIMINGS_LEARN_MORE}"),
            &[],
            true
        ),
        redact_output(truncated, &[], true)
    );
}

#[test]
fn masks_vitest_api_port_but_preserves_other_localhost_urls() {
    let input = "API started at http://localhost:63316/\nBrowser runner started at http://localhost:63317/__vitest_test__/?sessionId=keep-session\nhttp://localhost:9229/\n";
    assert_eq!(
        redact_output(input.to_owned(), &[], true),
        "API started at http://localhost:<port>/\nBrowser runner started at http://localhost:<port>/__vitest_test__/?sessionId=keep-session\nhttp://localhost:9229/\n"
    );
}

#[test]
fn drops_pnpm_progress_lines_from_indented_install_errors() {
    // `vp create` indents the output of a failed install. pnpm prints its
    // progress line there only when the reporter ticks before the error.
    let input = "  This error happened while installing a direct dependency of <workspace>\n  Progress: resolved 0, reused 1, downloaded 0, added 0\n■\n".to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        "  This error happened while installing a direct dependency of <workspace>\n■\n"
    );
}

#[test]
fn masks_bare_version_block_only_for_version_probe_steps() {
    // `npm --version` / `npx --version` print a bare semver alone in the
    // step's code fence; the runner masks it via the probe-scoped helper.
    let probe = "```\n10.9.4\n```\n".to_owned();
    assert_eq!(redact_version_probe_output(probe), "```\n<version>\n```\n");
    // The generic pass leaves the same shape verbatim: a printed
    // `.node-version` file is a fixture-controlled assertion.
    let node_version_file = "```\n25.8.2\n```\n".to_owned();
    assert_eq!(redact_output(node_version_file.clone(), &[], true), node_version_file);
}

#[test]
fn normalizes_piped_windows_line_endings() {
    // Non-TTY Node version probes must share snapshots with Unix and PTY output.
    let input = "```\nv22.18.0\r\n\n```\n".to_owned();
    assert_eq!(redact_output(input, &[], true), "```\n<version>\n\n```\n");
}

#[test]
fn trims_trailing_row_padding_on_every_platform() {
    // ConPTY repaints rows padded to the grid width with explicit spaces.
    let input = "Tip: run this directly\u{20}\u{20}\u{20}\u{20}\n$ vp build\n".to_owned();
    assert_eq!(redact_output(input, &[], true), "Tip: run this directly\n$ vp build\n");
}

#[test]
fn keeps_meaningless_trim_a_noop_for_clean_screens() {
    let input = "line one\nline two\n".to_owned();
    assert_eq!(redact_output(input.clone(), &[], true), input);
}

#[test]
fn masks_size_numbers_keeping_units_and_spares_plain_stems() {
    let input = "dist/assets/index-Dra_-aT4.js  0.71 kB | gzip: 0.40 kB, 1MB total\nkeep vite-tsconfig.js\n"
        .to_owned();
    let redacted = redact_output(input, &[], true);
    assert_eq!(
        redacted,
        "dist/assets/index-<hash>.js  <size> kB | gzip: <size> kB, <size>MB total\nkeep vite-tsconfig.js\n"
    );
}

#[test]
fn masks_yarn_file_hashes_and_lockfile_diff_checksums() {
    let input = concat!(
        "➤ YN0085: │ + dep@file:./dep#./dep::hash=8572a9&locator=app%40workspace%3A.\n",
        "➤ YN0028: │ -  checksum: 10c0/deadbeef\n",
        "➤ YN0028: │ +  version: 2.0.0\n",
        "checksum: 10c0/deadbeef\n",
    );
    let expected = concat!(
        "➤ YN0085: │ + dep@file:./dep#./dep::hash=<hash>&locator=app%40workspace%3A.\n",
        "➤ YN0028: │ -  checksum: <hash>\n",
        "➤ YN0028: │ +  version: 2.0.0\n",
        "checksum: 10c0/deadbeef\n",
    );
    assert_eq!(redact_output(input.to_owned(), &[], true), expected);
}

#[test]
fn drops_the_vite_build_banner_line() {
    // The banner races the Rust reporter's same-line erase writes, so its
    // presence in a PTY grid depends on machine speed; the rule drops it in
    // both its raw and version-masked spellings.
    let input = "vite v8.1.5 building client environment for production...\n\u{2713} 2 modules transformed.\n".to_owned();
    assert_eq!(redact_output(input, &[], true), "\u{2713} 2 modules transformed.\n");
}

#[test]
fn masks_only_v_prefixed_versions() {
    let input =
        "vite v7.3.2 building; wrote app-1.0.0.tgz with \"vitest\": \"4.0.13\"\n".to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        "vite <version> building; wrote app-1.0.0.tgz with \"vitest\": \"4.0.13\"\n"
    );
}

#[test]
fn masks_bare_runtime_tool_versions_by_name_context() {
    // vp create prints these without the v prefix.
    let input = "Node 24.18.0  pnpm 10.34.4 (agents npm/11.4.2 vp/0.2.4)\n".to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        "Node <version>  pnpm <version> (agents npm/<version> vp/<version>)\n"
    );
}

#[test]
fn masks_bun_build_hash_only_in_bun_banners() {
    // bun banners append the build's short commit hash after the version,
    // which changes with every bun release.
    let input = "bun pm trust v1.4.0 (34cbb9a40)\n".to_owned();
    assert_eq!(redact_output(input, &[], true), "bun pm trust <version> (<hash>)\n");
    // Parenthesized hex without a preceding masked version stays verbatim.
    let unrelated = "commit (deadbeef1) applied\n".to_owned();
    assert_eq!(redact_output(unrelated.clone(), &[], true), unrelated);
}

#[test]
fn drops_bun_slow_filesystem_warning_with_optional_progress() {
    let result = concat!(
        "\n./node_modules/core-js @3.39.0\n",
        " ✓ [postinstall]: node -e \"try{require('./postinstall')}catch(e){}\"\n",
        "\n 1 script ran across 1 package [12ms]\n",
    );
    let expected = redact_output(format!("bun pm trust v1.4.0 (34cbb9a40)\n{result}"), &[], true);
    for prefix in ["", "  ⚙️  core-js [1/1] ", "  ⚙ @scope/pkg [12/34] ", "  🔍 Resolving [1/1] "]
    {
        for cache in ["/private/tmp/vp-local-registry-bun-PXkDcD", "C:/cache with spaces/bun"] {
            let input = format!(
                "bun pm trust v1.4.0 (34cbb9a40)\n\
                 {prefix}warn: Slow filesystem detected. If {cache} is a network drive, consider setting $BUN_INSTALL_CACHE_DIR to a local folder.\n\
                 {result}"
            );
            assert_eq!(redact_output(input, &[], true), expected);
        }
    }
}

#[test]
fn preserves_other_bun_warnings_and_script_failures() {
    let input = concat!(
        "warn: install failed for core-js\n",
        "  ⚙️  core-js [1/1] warn: postinstall failed\n",
        "  🔍 Resolving [1/1] warn: package not found\n",
        "warn: Slow filesystem detected. Custom diagnostic.\n",
        "error: postinstall script from \"core-js\" exited with 1\n",
    );
    assert_eq!(redact_output(input.to_owned(), &[], true), input);
}

#[test]
fn masks_lint_staged_backup_hashes() {
    let input = concat!(
        "✔ Backed up original state in git stash (a1b2c3d)\n",
        "✔ Done backing up original state (d4e5f6a)!\n",
        "commit (deadbeef1) applied\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "✔ Backed up original state in git stash (<hash>)\n",
            "✔ Done backing up original state (<hash>)!\n",
            "commit (deadbeef1) applied\n",
        )
    );
}

#[test]
fn masks_git_ids_in_restore_and_reset_commands_only() {
    let input = concat!(
        "→ Undo: git restore --source=0123456789abcdef0123456789abcdef01234567 --worktree -- :/\n",
        "Run git reset --soft 89abcdef0123456789abcdef0123456789abcdef to move HEAD back.\n",
        "HEAD was 0123456789abcdef0123456789abcdef01234567 before the run.\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "→ Undo: git restore --source=<tree> --worktree -- :/\n",
            "Run git reset --soft <commit> to move HEAD back.\n",
            "HEAD was 0123456789abcdef0123456789abcdef01234567 before the run.\n",
        )
    );
}

#[test]
fn normalizes_managed_executable_paths_and_missing_commands() {
    let input = concat!(
        r#""bin_path": "<home>/.vite-plus/js_runtime/node/24.18.1/node.exe""#,
        "\n",
        r#""pnpm": "<home>/.vite-plus/package_manager/pnpm/<version>/pnpm/bin/pnpm.cmd""#,
        "\n",
        r#""pnpx": "<home>/.vite-plus/package_manager/pnpm/.cache-v1/10.18.0/r-0123456789abcdef0123456789abcdef/pnpm/bin/pnpx.cmd""#,
        "\n",
        r#""yarn": "<home>/.vite-plus/package_manager/yarn/.verified-v1/4.17.1/0123456789abcdef0123456789abcdef/yarn/bin/yarn.cmd""#,
        "\n",
        "<home>/.vite-plus/package_manager/yarn/.cache-v1/4.17.1/p-0123456789abcdef0123456789abcdef/yarn/bin/yarn.js: file\n",
        r#""npm": "<home>/.vite-plus/js_runtime/node/22.18.0/npm.cmd""#,
        "\n",
        r#""npx": "<home>/.vite-plus/js_runtime/node/22.18.0/npx.cmd""#,
        "\n",
        r#"export PATH="<home>/.vite-plus/js_runtime/node/22.18.0:$PATH""#,
        "\n",
        "error: Command execution failed: No such file or directory (os error 2)\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            r#""bin_path": "<home>/.vite-plus/js_runtime/node/<version>/bin/node""#,
            "\n",
            r#""pnpm": "<home>/.vite-plus/package_manager/pnpm/<version>/pnpm/bin/pnpm""#,
            "\n",
            r#""pnpx": "<home>/.vite-plus/package_manager/pnpm/.cache-v1/<version>/r-<key>/pnpm/bin/pnpx""#,
            "\n",
            r#""yarn": "<home>/.vite-plus/package_manager/yarn/.verified-v1/<version>/<key>/yarn/bin/yarn""#,
            "\n",
            "<home>/.vite-plus/package_manager/yarn/.cache-v1/<version>/p-<key>/yarn/bin/yarn.js: file\n",
            r#""npm": "<home>/.vite-plus/js_runtime/node/<version>/bin/npm""#,
            "\n",
            r#""npx": "<home>/.vite-plus/js_runtime/node/<version>/bin/npx""#,
            "\n",
            r#"export PATH="<home>/.vite-plus/js_runtime/node/<version>/bin:$PATH""#,
            "\n",
            "error: Command execution failed: program not found\n",
        )
    );
}

#[test]
fn masks_managed_node_versions_in_environment_output() {
    let input = concat!(
        "Node: 24.18.1\n",
        "\"nodeVersion\": \"24.18.1\"\n",
        "✓ Default Node.js version set to lts (currently 24.18.1)\n",
        "No default Node.js version configured. Using latest LTS (24.18.1).\n",
        "  Currently resolves to: 24.18.1\n",
        "just-a-normal-package@0.0.0   24.18.1        just-a-normal-package\n",
        "fixture pin: 22.18.0\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "Node: <version>\n",
            "\"nodeVersion\": \"<version>\"\n",
            "✓ Default Node.js version set to lts (currently <version>)\n",
            "No default Node.js version configured. Using latest LTS (<version>).\n",
            "  Currently resolves to: <version>\n",
            "just-a-normal-package@0.0.0   <version>        just-a-normal-package\n",
            "fixture pin: 22.18.0\n",
        )
    );
}

#[test]
fn strips_pnpm_store_location_diagnostics() {
    let input = concat!(
        "✓ Lockfile passes supply-chain policies\n",
        "Packages are cloned from the content-addressable store to the virtual store.\n",
        "  Content-addressable store is at: /Users/runner/Library/pnpm/store/v11\n",
        "  Virtual store is at:             node_modules/.pnpm\n",
        "\n",
        "devDependencies:\n",
        " testnpm2 1.0.1\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        "✓ Lockfile passes supply-chain policies\n\ndevDependencies:\n testnpm2 1.0.1\n"
    );
}

#[test]
fn normalizes_pnpm_removed_dependency_versions() {
    // pnpm can report a removal with or without the package version, depending
    // on whether its manifest read finishes before the package is unlinked.
    for section in ["dependencies", "devDependencies", "optionalDependencies"] {
        for version in [" 1.0.0", "", " 1.0.0-beta.1+build.2"] {
            let input = format!(
                "Packages: -2\n--\n\n{section}:\n- testnpm2{version}\n- @scope/pkg{version}\n\nDone in 1s using pnpm 10.18.0\n"
            );
            let expected = format!(
                "Packages: -2\n--\n\n{section}:\n- testnpm2\n- @scope/pkg\n\nDone in <duration> using pnpm <version>\n"
            );
            assert_eq!(redact_output(input, &[], true), expected);
        }
    }
}

#[test]
fn normalizes_pnpm_dedupe_removed_versions_without_done_line() {
    for section in ["dependencies", "devDependencies", "optionalDependencies"] {
        for version in [" 1.0.0", "", " 1.0.0-beta.1+build.2"] {
            let input = format!(
                "Packages: -2\n--\n\n{section}:\n- testnpm2{version}\n- @scope/pkg{version}\n testnpm2 1.0.1\n\n- after-section 3.0.0\n"
            );
            let expected = format!(
                "Packages: -2\n--\n\n{section}:\n- testnpm2\n- @scope/pkg\n testnpm2 1.0.1\n\n- after-section 3.0.0\n"
            );
            assert_eq!(redact_output(input, &[], true), expected);
        }
    }
}

#[test]
fn preserves_pnpm_added_versions_and_text_outside_dependency_sections() {
    let input = concat!(
        "- outside 2.0.0\n\n",
        "optionalDependencies:\n",
        "- testnpm2 1.0.0\n",
        " testnpm2 1.0.1\n",
        " @scope/pkg 2.0.0 (3.0.0 is available)\n\n",
        "- after-section 3.0.0\n",
        "\"testnpm2\": \"1.0.1\"\n\n",
        "Done in 1s using pnpm 10.18.0\n",
    )
    .to_owned();
    let expected = input
        .replace("- testnpm2 1.0.0", "- testnpm2")
        .replace("1s using pnpm 10.18.0", "<duration> using pnpm <version>");
    assert_eq!(redact_output(input, &[], true), expected);
}

#[test]
fn preserves_dependency_versions_without_pnpm_output() {
    let input = "optionalDependencies:\n- testnpm2 1.0.0\n".to_owned();
    assert_eq!(redact_output(input.clone(), &[], true), input);
}

#[test]
fn masks_current_vite_plus_version_in_upgrade_check_output() {
    let input = concat!(
        "info: found vite-plus@0.1.21-alpha.7 (current: 0.2.4)\n",
        "Update available: 0.2.4 → 0.1.21-alpha.7\n",
        "vp update available: 0.2.4 → 0.3.0, run vp upgrade\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "info: found vite-plus@0.1.21-alpha.7 (current: <version>)\n",
            "Update available: <version> → 0.1.21-alpha.7\n",
            "vp update available: <version> → 0.3.0, run vp upgrade\n",
        )
    );
}

#[test]
fn masks_vite_plus_version_by_context_only() {
    // The workspace vite-plus/core version bumps every release and is masked by
    // package context; third-party dep versions, `catalog:` refs, and package
    // NAME values stay verbatim.
    let input = concat!(
        "  vite: npm:@voidzero-dev/vite-plus-core@0.2.3\n",
        "  vite-plus: 0.2.3\n",
        "    \"vite-plus\": \"0.2.3\",\n",
        "    \"vite-plus\": \"catalog:\",\n",
        "    \"core-js\": \"3.39.0\",\n",
        "    \"name\": \"vite-plus-application\"\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "  vite: npm:@voidzero-dev/vite-plus-core@<version>\n",
            "  vite-plus: <version>\n",
            "    \"vite-plus\": \"<version>\",\n",
            "    \"vite-plus\": \"catalog:\",\n",
            "    \"core-js\": \"3.39.0\",\n",
            "    \"name\": \"vite-plus-application\"\n",
        )
    );
}

#[test]
fn masks_scaffolded_dev_engines_pins_by_name_context() {
    // vp create/migrate pin the resolved runtime and package-manager version
    // into devEngines; both churn on upstream releases and must be masked,
    // while user-controlled semver in the same manifest stays verbatim.
    let input = concat!(
        "  \"devEngines\": {\n",
        "    \"packageManager\": {\n",
        "      \"name\": \"yarn\",\n",
        "      \"version\": \"4.17.0\",\n",
        "      \"onFail\": \"download\"\n",
        "    },\n",
        "    \"runtime\": {\n",
        "      \"name\": \"node\",\n",
        "      \"version\": \"24.18.0\"\n",
        "    }\n",
        "  },\n",
        "  \"name\": \"approved-app\",\n",
        "  \"version\": \"0.0.0\",\n",
        "  \"packageManager\": \"bun@1.3.11\",\n",
        "  \"core-js\": \"3.39.0\"\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "  \"devEngines\": {\n",
            "    \"packageManager\": {\n",
            "      \"name\": \"yarn\",\n",
            "      \"version\": \"<version>\",\n",
            "      \"onFail\": \"download\"\n",
            "    },\n",
            "    \"runtime\": {\n",
            "      \"name\": \"node\",\n",
            "      \"version\": \"<version>\"\n",
            "    }\n",
            "  },\n",
            "  \"name\": \"approved-app\",\n",
            "  \"version\": \"0.0.0\",\n",
            "  \"packageManager\": \"bun@1.3.11\",\n",
            "  \"core-js\": \"3.39.0\"\n",
        )
    );
}

#[test]
fn masks_vp_migrate_banner_version_but_not_the_header() {
    // The `vp migrate` banner prints the CLI's own version bare; it bumps on
    // every release and must be masked, while the all-caps toolchain header
    // (no version) and user semver on the same screen stay verbatim.
    let input = concat!(
        "VITE+ - The Unified Toolchain for the Web\n",
        "◇ Migrated . to Vite+ 0.2.4\n",
        "◇ Migrated foo to Vite+ 0.0.0-commit.0c515e3\n",
        "  \"core-js\": \"3.39.0\"\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "VITE+ - The Unified Toolchain for the Web\n",
            "◇ Migrated . to Vite+ <version>\n",
            "◇ Migrated foo to Vite+ <version>\n",
            "  \"core-js\": \"3.39.0\"\n",
        )
    );
}

#[test]
fn masks_migrate_upgrade_table_managed_targets_keeping_sources() {
    // Every managed-toolchain row (vite-plus/vite/vitest/@vitest/*) upgrades to
    // a CLI/bundled version that bumps on release, so all targets are masked;
    // the installed sources are fixture-controlled and stay assertable, and a
    // row with no source column (a newly added dep) is still handled.
    let input = concat!(
        "    vite-plus            latest → 0.2.4\n",
        "    vite                 8.0.0  → 8.1.3\n",
        "    vitest               3.2.4  → 4.1.10\n",
        "    @vitest/coverage-v8         → 4.1.10\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "    vite-plus            latest → <version>\n",
            "    vite                 8.0.0  → <version>\n",
            "    vitest               3.2.4  → <version>\n",
            "    @vitest/coverage-v8         → <version>\n",
        )
    );
}

#[test]
fn masks_vitest_ecosystem_versions_but_not_unrelated_deps() {
    // The vitest ecosystem (`vitest`, `@vitest/*`) is a managed toolchain
    // version and is masked by key context wherever it carries a bare semver
    // (YAML catalogs and JSON overrides/deps alike), matching the vite-plus
    // treatment. `catalog:` refs and unrelated deps (`typescript`) stay verbatim.
    let input = concat!(
        "  vitest: 4.1.10\n",
        "  '@vitest/browser-playwright': 4.1.10\n",
        "  vitest: 'catalog:'\n",
        "    \"@vitest/coverage-v8\": \"4.1.10\",\n",
        "    \"vitest\": \"4.0.13\",\n",
        "    \"typescript\": \"5.4.0\"\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "  vitest: <version>\n",
            "  '@vitest/browser-playwright': <version>\n",
            "  vitest: 'catalog:'\n",
            "    \"@vitest/coverage-v8\": \"<version>\",\n",
            "    \"vitest\": \"<version>\",\n",
            "    \"typescript\": \"5.4.0\"\n",
        )
    );
}

#[test]
fn masks_vitest_wildcard_override_versions_but_preserves_selectors_and_ranges() {
    for version in ["5.0.3", "5.1.0", "6.0.0-beta.1"] {
        let input = format!("  '@vitest/browser@*': {version}\n  \"vitest@*\": \"{version}\"\n");
        assert_eq!(
            redact_output(input, &[], true),
            "  '@vitest/browser@*': <version>\n  \"vitest@*\": \"<version>\"\n"
        );
    }
    let input = concat!(
        "  '@vitest/browser@*': 'catalog:'\n",
        "  '@vitest/browser@4.0.0': 4.0.13\n",
        "  '@vitest/browser@^4': 4.0.13\n",
        "  '@vitest/browser@*': ^5.0.0\n",
        "  '@vitest/browser-webdriverio': ^5.0.0\n",
        "  'typescript@*': 5.4.0\n",
    );
    assert_eq!(redact_output(input.to_owned(), &[], true), input);
}

#[test]
fn replaces_paths_with_labels() {
    let input = "built /tmp/stage-1/dist in 3ms\n".to_owned();
    assert_eq!(
        redact_output(input, &[("/tmp/stage-1", "<workspace>")], true),
        "built <workspace>/dist in <duration>\n"
    );
}

#[test]
fn masks_toolchain_build_time_in_human_and_json_output() {
    let input = concat!(
        "vite-task (built 2026-08-06T09:30:00Z, revision ebe5837)\n",
        "      \"builtAt\": \"2026-08-06T09:30:00Z\",\n",
    )
    .to_owned();
    assert_eq!(
        redact_output(input, &[], true),
        concat!(
            "vite-task (built <build-time>, revision ebe5837)\n",
            "      \"builtAt\": \"<build-time>\",\n",
        )
    );
}

#[test]
fn masks_toolchain_versions_and_revisions_in_human_hint_and_json_output() {
    let revision = "ebe583739b0b1e7828199b9ee9dd52273fa2fd20";
    let human = format!(
        "Vite+ toolchain (global)\n\nvite-plus@0.2.8\n├── bundles vite@8.2.1\n└── compiles vite-task (revision {revision})\n"
    );
    assert_eq!(
        redact_output(human, &[], true),
        "Vite+ toolchain (global)\n\nvite-plus@<version>\n├── bundles vite@<version>\n└── compiles vite-task (revision <revision>)\n"
    );

    let hint = "Vite+ also provides vite@8.2.1 through its toolchain.\n".to_owned();
    assert_eq!(
        redact_output(hint, &[], true),
        "Vite+ also provides vite@<version> through its toolchain.\n"
    );

    let json = format!(
        "{{\n  \"schemaVersion\": 1,\n  \"source\": {{\"vitePlusVersion\": \"0.2.8\"}},\n  \"nodes\": [{{\"version\": \"8.2.1\", \"revision\": \"{revision}\"}}],\n  \"edges\": []\n}}\n"
    );
    assert_eq!(
        redact_output(json, &[], true),
        "{\n  \"schemaVersion\": 1,\n  \"source\": {\"vitePlusVersion\": \"<version>\"},\n  \"nodes\": [{\"version\": \"<version>\", \"revision\": \"<revision>\"}],\n  \"edges\": []\n}\n"
    );
}

#[test]
fn keeps_unrelated_build_times_visible() {
    let input = "plugin built 2026-08-06T09:30:00Z\n".to_owned();
    assert_eq!(redact_output(input.clone(), &[], true), input);
}

#[test]
fn redacts_forward_slash_windows_path_variants() {
    // Windows children also print file:// and stack-frame forms with forward
    // slashes; those must redact even though the pair is backslash-form.
    let input = "at file:///E:/Temp/ws/src/main.ts\n".to_owned();
    assert_eq!(
        redact_output(input, &[("E:\\Temp\\ws", "<workspace>")], true),
        "at file://<workspace>/src/main.ts\n"
    );
}

#[test]
fn file_urls_redact_to_one_spelling_on_every_platform() {
    // The slash before a Windows drive letter is part of the URL, not the path.
    let windows = "Failed to transform file:///D:/a/ws/main.ts\n".to_owned();
    let unix = "Failed to transform file:///tmp/ws/main.ts\n".to_owned();
    let expected = "Failed to transform file://<workspace>/main.ts\n";
    assert_eq!(redact_output(windows, &[("D:\\a\\ws", "<workspace>")], true), expected);
    assert_eq!(redact_output(unix, &[("/tmp/ws", "<workspace>")], true), expected);
}

#[test]
fn file_urls_with_percent_encoded_paths_redact() {
    let windows = "at file:///C:/Users/First%20Last/ws/main.ts\n".to_owned();
    let unix = "at file:///home/first%20last/ws/main.ts\n".to_owned();
    let expected = "at file://<workspace>/main.ts\n";
    assert_eq!(
        redact_output(windows, &[("C:\\Users\\First Last\\ws", "<workspace>")], true),
        expected
    );
    assert_eq!(redact_output(unix, &[("/home/first last/ws", "<workspace>")], true), expected);
}

#[cfg(windows)]
#[test]
fn formatted_mode_preserves_escape_renderings() {
    // formatted-snapshot captures render SGR bytes literally; separator
    // normalization must not rewrite them into /x1b[...].
    let input = "\\x1b[31mred\\x1b[0m\n".to_owned();
    assert_eq!(redact_output(input.clone(), &[], false), input);
}

#[cfg(windows)]
#[test]
fn normalizes_native_separators_without_a_matching_path_redaction() {
    // Relative native paths never match an absolute-path redaction pair;
    // normalization must still happen.
    let input = "entry: src\\index.ts\ndist\\index.mjs written\n".to_owned();
    assert_eq!(redact_output(input, &[], true), "entry: src/index.ts\ndist/index.mjs written\n");
}

#[cfg(windows)]
#[test]
fn collapses_debug_escaped_separators_and_preserves_urls() {
    let input = "at \"E:\\\\Temp\\\\ws\\\\src\" see https://viteplus.dev/guide/\n".to_owned();
    assert_eq!(
        redact_output(input, &[("E:\\Temp\\ws", "<workspace>")], true),
        "at \"<workspace>/src\" see https://viteplus.dev/guide/\n"
    );
}

#[test]
fn strips_pnpm_slow_request_warning_but_preserves_request_errors() {
    let input = concat!(
        "devDependencies:\n test-vite-plus-package 1.0.0\n\n",
        "\u{2009}WARN\u{2009} Request took 12675ms: https://registry.npmjs.org/pnpm\n\n",
        " WARN Request took 10.5s: https://registry.npmjs.org/@scope%2Fpkg\n",
        "\u{2009}WARN\u{2009} GET https://registry.npmjs.org/pkg error (ETIMEDOUT). Will retry in 10 seconds.\n",
        "\u{2009}WARN\u{2009} deprecated example@1.0.0: use another package\n",
        "Done in 13s using pnpm 10.18.0\n",
    );
    let expected = concat!(
        "devDependencies:\n test-vite-plus-package 1.0.0\n\n",
        "\u{2009}WARN\u{2009} GET https://registry.npmjs.org/pkg error (ETIMEDOUT). Will retry in 10 seconds.\n",
        "\u{2009}WARN\u{2009} deprecated example@1.0.0: use another package\n\n",
        "Done in <duration> using pnpm <version>\n",
    );
    assert_eq!(redact_output(input.into(), &[], true), expected);
}
