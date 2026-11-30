use std::{
    env,
    fs::File,
    io::{BufRead, BufReader},
    path::PathBuf,
};

fn parse(line: &str, keep_escapes: bool) -> Option<Vec<String>> {
    if line.trim_start().starts_with('#') {
        return None;
    }
    let mut fields = Vec::with_capacity(5);
    let mut start = 0;
    for (idx, b) in line.bytes().enumerate() {
        if b == b':' && idx > 0 && line.as_bytes()[idx - 1] != b'\\' && fields.len() < 4 {
            fields.push(&line[start..idx]);
            start = idx + 1;
        }
    }
    fields.push(&line[start..]);
    if fields.len() != 5 || fields.iter().any(|f| f.is_empty()) {
        return None;
    }
    Some(
        fields
            .into_iter()
            .map(|s| {
                if keep_escapes {
                    return s.to_owned();
                }
                let mut chars = s.chars().peekable();
                let mut out = String::new();
                while let Some(c) = chars.next() {
                    if c == '\\' && matches!(chars.peek(), Some(':' | '\\')) {
                        out.push(chars.next().unwrap());
                    } else {
                        out.push(c);
                    }
                }
                out
            })
            .collect(),
    )
}

// node-postgres matches pgpass against the address passed to the client after network policy.
// Only a regular private password file supplies credentials on Unix.
pub(super) fn password(host: &str, port: u16, db: &str, user: &str) -> Option<String> {
    if let Ok(p) = env::var("PGPASSWORD") {
        return (!p.is_empty()).then_some(p);
    }
    let path = env::var_os("PGPASSFILE")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            #[cfg(windows)]
            {
                PathBuf::from(env::var_os("APPDATA").unwrap_or_default())
                    .join("postgresql/pgpass.conf")
            }
            #[cfg(not(windows))]
            {
                PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".pgpass")
            }
        });
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let file = File::open(path).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 {
            return None;
        }
    }
    let keep = env::var_os("PGPASS_NO_DEESCAPE").is_some();
    BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| parse(&line, keep))
        .find_map(|fields| {
            let matches = |f: &str, value: &str| f == "*" || f == value;
            (matches(&fields[0], host)
                && (fields[1] == "*" || fields[1].parse::<u16>() == Ok(port))
                && matches(&fields[2], db)
                && matches(&fields[3], user))
            .then(|| fields[4].clone())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_comments_and_keeps_escaped_delimiters_in_their_fields() {
        assert!(parse("  # ignored", false).is_none());
        assert!(parse("host:5432:db:user:", false).is_none());
        let example = r"host:5432:db\:name:login:fixture\:value\\end";
        let fields = parse(example, false).unwrap();
        assert_eq!(&fields[2], "db:name");
        assert_eq!(&fields[4], r"fixture:value\end");
        assert_eq!(&parse(example, true).unwrap()[4], r"fixture\:value\\end");
    }
}
