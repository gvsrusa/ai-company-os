//! Built-in skills: published by the platform, identical for every company, installed only
//! through the same review as any other source. Their bytes live here, so a company cannot claim
//! the platform publisher for content of its own.
use super::manifest::{self, Package, RUNTIME, SCHEMA};
use serde_json::{Value, json};

struct Builtin {
    key: &'static str,
    name: &'static str,
    version: &'static str,
    description: &'static str,
    tools: &'static [&'static str],
    inputs: &'static [(&'static str, &'static str)],
    outputs: &'static [(&'static str, &'static str)],
    instructions: &'static str,
}

const CATALOG: &[Builtin] = &[
    Builtin {
        key: "criteria-check",
        name: "Criteria check",
        version: "1.0.0",
        description: "Writes one note per acceptance criterion of the task: met, not met or not shown, with the evidence it relied on.",
        tools: &["task_details"],
        inputs: &[("task", "The task and its acceptance criteria")],
        outputs: &[(
            "criterionNotes",
            "One note per criterion, in the task's order",
        )],
        instructions: "Before you finish, read the task with task_details and list every acceptance criterion in order.\n\
For each criterion write one line: the criterion, then \"met\", \"not met\" or \"not shown\", then the evidence you relied on (a file, a test result or your own output).\n\
Say \"not shown\" when you cannot point to evidence; never claim a criterion is met without it.\n\
Put the notes at the end of your final answer under the heading \"Criteria\".",
    },
    Builtin {
        key: "pull-request-write-up",
        name: "Pull request write-up",
        version: "1.0.0",
        description: "Drafts a pull request description and test notes from the task, its criteria and the change made.",
        tools: &["task_details"],
        inputs: &[("task", "The task the change answers")],
        outputs: &[
            ("description", "Markdown pull request description"),
            ("testNotes", "How the change was tested and what was not"),
        ],
        instructions: "When your work changes a repository, end your final answer with a pull request write-up.\n\
Use three headings: \"What changed\" (the behaviour, not the diff), \"Why\" (the task and the criteria it answers) and \"Testing\" (the commands or checks you ran and their results, and anything you could not test).\n\
Keep it under 300 words. Do not invent test results.",
    },
    Builtin {
        key: "mermaid-diagrams",
        name: "Mermaid diagrams",
        version: "1.0.0",
        description: "Draws architecture, sequence and state diagrams as Mermaid source from the task and the repository's existing diagrams.",
        tools: &["task_details", "workspace_read"],
        inputs: &[("task", "The task describing what to draw")],
        outputs: &[("diagram", "Mermaid source in a fenced code block")],
        instructions: "When the task asks for a diagram, answer with Mermaid source in a fenced ```mermaid block.\n\
Read existing diagrams in the repository first (workspace_read) and keep their names and direction.\n\
Prefer flowchart for architecture, sequenceDiagram for interactions and stateDiagram-v2 for lifecycles.\n\
Label every edge; keep each diagram under 40 nodes; say what you left out.",
    },
];

fn package(b: &Builtin) -> Package {
    let files = [("SKILL.md", "instructions", b.instructions)];
    let params = |items: &[(&str, &str)]| {
        json!(
            items
                .iter()
                .map(|(n, d)| json!({"name":n,"description":d}))
                .collect::<Vec<_>>()
        )
    };
    let manifest = json!({
        "schema": SCHEMA, "key": b.key, "name": b.name, "version": b.version,
        "description": b.description,
        "publisher": {"kind":"platform","name":"AI Company OS"},
        "source": {"kind":"builtin","ref":null},
        "requiredTools": b.tools,
        "inputs": params(b.inputs), "outputs": params(b.outputs),
        "compatibility": {"runtime": RUNTIME},
        "files": manifest::manifest_files(&files),
    });
    Package {
        digest: manifest::package_digest(&manifest),
        manifest,
        files: files
            .iter()
            .map(|(p, k, c)| ((*p).to_owned(), (*k).to_owned(), (*c).to_owned()))
            .collect(),
    }
}

/// Every built-in package.
pub(crate) fn all() -> Vec<Package> {
    CATALOG.iter().map(package).collect()
}

/// One built-in package by key.
pub(crate) fn find(key: &str) -> Option<Package> {
    CATALOG.iter().find(|b| b.key == key).map(package)
}

/// The catalog entry the web shows for a built-in, with the company's installed version if any.
pub(crate) fn entry(p: &Package, installed: Option<&Value>) -> Value {
    json!({
        "key": p.key(), "name": p.name(), "version": p.version(),
        "description": p.manifest["description"], "packageDigest": p.digest,
        "requiredTools": p.manifest["requiredTools"],
        "installedVersion": installed.cloned().unwrap_or(Value::Null),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_ins_are_valid_packages_of_the_platform_publisher() {
        for p in all() {
            let again = manifest::parse(Some(&p.import()), "builtin")
                .ok()
                .expect("a valid package");
            assert_eq!(again.digest, p.digest, "{}", p.key());
            assert_eq!(p.publisher(), ("platform", "AI Company OS"));
        }
        assert!(find("criteria-check").is_some());
        assert!(find("nope").is_none());
    }
}
