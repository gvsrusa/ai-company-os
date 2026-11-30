//! Judge the output of the two pinned offline runners before a worker can publish.
use regex::{Captures, Regex};
use serde::Serialize;
use std::sync::LazyLock;

static NODE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"# tests ([0-9]+)\n# suites [0-9]+\n# pass ([0-9]+)\n# fail ([0-9]+)\n# cancelled ([0-9]+)\n# skipped ([0-9]+)\n# todo ([0-9]+)\n# duration_ms [0-9]+(?:\.[0-9]+)?\n"
).unwrap()
});
static PYTHON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"Ran ([0-9]+) tests? in [0-9]+(?:\.[0-9]+)?s\n\n(OK|FAILED|NO TESTS RAN)(?: \(([^)\n]*)\))?\n"
).unwrap()
});
static NODE_MISSING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"Cannot find package '[^']+'|ERR_MODULE_NOT_FOUND[^\n]*package").unwrap()
});

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    tests: Option<u64>,
    failed: Option<u64>,
    passing: Option<u64>,
    skipped: Option<u64>,
    todo: Option<u64>,
    expected_failures: Option<u64>,
}
#[derive(Serialize)]
pub struct Report {
    outcome: &'static str,
    #[serde(flatten)]
    counts: Counts,
}

fn count(s: &str) -> Option<u64> {
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u64>()
        .ok()
        .filter(|n| *n <= 9_007_199_254_740_991)
}

fn footer<'a>(text: &'a str, regex: &Regex) -> Option<Captures<'a>> {
    let mut matches = regex.captures_iter(text).filter(|c| {
        let i = c.get(0).unwrap().start();
        i == 0 || text[..i].ends_with(['\n', '\r', '\u{2028}', '\u{2029}'])
    });
    let c = matches.next()?;
    let rest = &text[c.get(0)?.end()..];
    let trailing_space = rest
        .chars()
        .all(|ch| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}');
    (trailing_space && matches.next().is_none()).then_some(c)
}

fn node_summary(stdout: &str) -> Option<Counts> {
    let c = footer(stdout, &NODE)?;
    let tests = count(&c[1])?;
    let passing = count(&c[2])?;
    let failed = count(&c[3])? + count(&c[4])?;
    let skipped = count(&c[5])?;
    let todo = count(&c[6])?;
    (passing + failed + skipped + todo == tests).then_some(Counts {
        tests: Some(tests),
        failed: Some(failed),
        passing: Some(passing),
        skipped: Some(skipped),
        todo: Some(todo),
        expected_failures: None,
    })
}

fn python_summary(stderr: &str) -> Option<Counts> {
    let c = footer(stderr, &PYTHON)?;
    let tests = count(&c[1])?;
    let mut failures = 0;
    let mut errors = 0;
    let mut unexpected = 0;
    let mut skipped = 0;
    let mut expected = 0;
    if let Some(list) = c.get(3) {
        for part in list.as_str().split(", ") {
            let (key, n) = part.split_once('=')?;
            *match key {
                "failures" => &mut failures,
                "errors" => &mut errors,
                "unexpected successes" => &mut unexpected,
                "skipped" => &mut skipped,
                "expected failures" => &mut expected,
                _ => return None,
            } = count(n)?;
        }
    }
    let failed = failures + errors + unexpected;
    let passing = tests.checked_sub(failed + skipped + expected)?;
    if (&c[2] == "FAILED") != (failed > 0)
        || (&c[2] == "NO TESTS RAN" && tests != 0)
        || (&c[2] == "OK" && tests == 0 && skipped == 0)
    {
        return None;
    }
    Some(Counts {
        tests: Some(tests),
        failed: Some(failed),
        passing: Some(passing),
        skipped: Some(skipped),
        todo: None,
        expected_failures: Some(expected),
    })
}

pub struct Output<'a> {
    pub stdout: &'a str,
    pub stderr: &'a str,
    pub success: bool,
    pub timed_out: bool,
}

pub enum Runner {
    Node,
    Python,
}

pub fn classify(runner: Runner, output: Option<Output<'_>>) -> Report {
    let Some(output) = output else {
        return Report {
            outcome: "unsupported_runner",
            counts: Counts::default(),
        };
    };
    let counts = match runner {
        Runner::Node => node_summary(output.stdout),
        Runner::Python => python_summary(output.stderr),
    }
    .unwrap_or_default();
    let outcome = if output.timed_out {
        "timed_out"
    } else if !output.success {
        let missing = match runner {
            Runner::Node => NODE_MISSING.is_match(&format!("{}\n{}", output.stdout, output.stderr)),
            Runner::Python => [output.stdout, output.stderr]
                .iter()
                .any(|s| s.contains("ModuleNotFoundError: No module named ")),
        };
        if missing {
            "missing_dependencies"
        } else if counts.tests == Some(0) {
            "no_tests"
        } else {
            "failed"
        }
    } else {
        match (counts.tests, counts.failed, counts.passing) {
            (None, _, _) => "unreadable_report",
            (_, Some(f), _) if f > 0 => "failed",
            (Some(0), _, _) => "no_tests",
            (_, _, Some(0)) => "all_skipped",
            _ => "passed",
        }
    };
    Report { outcome, counts }
}
