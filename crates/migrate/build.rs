use std::{env, fmt::Write, fs, path::PathBuf};

fn main() -> std::io::Result<()> {
    let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/database/migrations")
        .canonicalize()?;
    println!("cargo:rerun-if-changed={}", directory.display());
    let mut entries = fs::read_dir(&directory)?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    let mut output = String::from("&[\n");
    for entry in entries {
        let filename = entry.file_name();
        let Some(name) = filename.to_str().and_then(|s| s.strip_suffix(".up.sql")) else {
            continue;
        };
        let down = directory.join(format!("{name}.down.sql"));
        let down = if down.is_file() {
            format!("Some(include_str!({down:?}))")
        } else {
            String::from("None")
        };
        writeln!(
            output,
            "Migration {{name: {name:?}, up: include_str!({:?}), down: {down}}},",
            entry.path()
        )
        .unwrap();
    }
    output.push(']');
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("catalog.rs"),
        output,
    )
}
