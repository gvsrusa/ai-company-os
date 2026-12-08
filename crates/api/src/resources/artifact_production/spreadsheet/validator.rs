//! The workbook validator (ADR-0238), written apart from the producer.
//!
//! Its expected values come only from the pinned source bytes and the request: it parses the CSV
//! with its own reader, applies the requested cleaning, and totals each group with its own exact
//! decimal arithmetic. It then opens the delivered archive with [`super::xlsx`] (never the
//! writer), checks every data cell's type and value, requires that the only formulas present are
//! the admitted ones at their expected cells, evaluates those formulas over the cells it read,
//! and compares the results with both the cached values and the independently expected totals.
//! Chart source ranges, number formats and the optional CSV are checked the same way.
use super::xlsx::{self, Value};
use super::{Kind, SUMMARY, Spec};
use serde_json::{Value as Json, json};
use std::collections::{BTreeMap, HashSet};

const SCALE: i128 = 1_000_000;

#[derive(Debug, Clone)]
pub(in crate::resources) struct Check {
    pub id: &'static str,
    pub passed: bool,
    pub detail: String,
}

/// What the validator expects, from the source alone.
#[derive(Debug, Clone, Default)]
pub(in crate::resources) struct Expected {
    pub rows: u64,
    pub duplicates: u64,
    /// (group, total as a rounded decimal string, rows), groups in byte order.
    pub groups: Vec<(String, String, u64)>,
    pub total: String,
}

impl Expected {
    pub(in crate::resources) fn json(&self) -> Json {
        json!({"rows":self.rows,"duplicatesRemoved":self.duplicates,
            "groups":self.groups.iter().map(|(g,t,n)| json!({"group":g,"total":t,"rows":n})).collect::<Vec<_>>(),
            "total":self.total})
    }
    /// The cell → value pairs a recalculating reader must reproduce on the summary sheet.
    #[cfg(test)]
    pub(in crate::resources) fn cells(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for (i, (_, t, n)) in self.groups.iter().enumerate() {
            out.push((format!("{SUMMARY}!B{}", i + 2), t.clone()));
            out.push((format!("{SUMMARY}!C{}", i + 2), n.to_string()));
        }
        let r = self.groups.len() + 2;
        out.push((format!("{SUMMARY}!B{r}"), self.total.clone()));
        out.push((format!("{SUMMARY}!C{r}"), self.rows.to_string()));
        out
    }
}

#[derive(Debug, Clone)]
pub(in crate::resources) struct Validation {
    pub passed: bool,
    pub checks: Vec<Check>,
    pub expected: Option<Expected>,
}

impl Validation {
    pub(in crate::resources) fn checks_json(&self) -> Json {
        json!(self.checks.iter().map(|c| json!({"id":c.id,"outcome":if c.passed {"passed"} else {"failed"},"detail":c.detail})).collect::<Vec<_>>())
    }
}

/// The checks every spreadsheet validation runs, in order, for the preview.
pub(in crate::resources) const CHECKS: &[(&str, &str)] = &[
    ("archive_safe", "The archive opens within bounds and carries no macros or external links"),
    ("sheets", "The data and summary sheets are present"),
    ("header_row", "The data sheet's header row names the requested columns, in bold"),
    ("row_count", "The data sheet has the source's row count after cleaning"),
    ("cell_types", "Every data cell has its column's type and number format"),
    ("data_values", "Every data cell equals the cleaned source value"),
    ("formulas_admitted", "Only the producer's admitted formulas are present, at their cells"),
    ("group_totals", "Each group total and count, recalculated, equals the source"),
    ("grand_total", "The grand total and row count, recalculated, equal the source"),
    ("requested_totals", "The totals you expect, when given, equal the source"),
    ("number_format", "Totals use the requested rounding and number format"),
    ("chart_ranges", "The chart reads the summary's group and total ranges"),
    ("csv_summary", "The CSV, when requested, holds the summary values with its stated loss"),
];

// ---------------------------------------------------------------- the source, independently

fn csv_rows(text: &str) -> Option<Vec<Vec<String>>> {
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let mut rows = Vec::new();
    let mut fields = Vec::new();
    let mut cur = String::new();
    let mut i = 0;
    let b: Vec<char> = text.chars().collect();
    let mut in_q = false;
    let mut field_start = true;
    while i < b.len() {
        let c = b[i];
        if in_q {
            if c == '"' && b.get(i + 1) == Some(&'"') {
                cur.push('"');
                i += 2;
                continue;
            }
            if c == '"' {
                in_q = false;
            } else {
                cur.push(c);
            }
        } else if c == '"' && field_start {
            in_q = true;
            field_start = false;
        } else if c == ',' {
            fields.push(std::mem::take(&mut cur));
            field_start = true;
        } else if c == '\n' || c == '\r' {
            if c == '\r' && b.get(i + 1) == Some(&'\n') {
                i += 1;
            }
            fields.push(std::mem::take(&mut cur));
            let row = std::mem::take(&mut fields);
            if !(row.len() == 1 && row[0].is_empty()) {
                rows.push(row);
            }
            field_start = true;
        } else {
            cur.push(c);
            field_start = false;
        }
        i += 1;
    }
    if in_q {
        return None;
    }
    if !cur.is_empty() || !fields.is_empty() {
        fields.push(cur);
        rows.push(fields);
    }
    Some(rows)
}

/// A plain decimal (thousands separators allowed) scaled by 10^6.
fn dec(raw: &str) -> Option<i128> {
    let s = raw.trim().replace(',', "");
    let neg = s.starts_with('-');
    let body = s.trim_start_matches('-');
    let mut parts = body.splitn(2, '.');
    let w = parts.next()?;
    let f = parts.next().unwrap_or("");
    if w.is_empty() || !w.chars().all(|c| c.is_ascii_digit()) || f.len() > 6 {
        return None;
    }
    if !f.chars().all(|c| c.is_ascii_digit()) || (body.contains('.') && f.is_empty()) {
        return None;
    }
    let v = w.parse::<i128>().ok()? * SCALE + format!("{f:0<6}").parse::<i128>().ok()?;
    Some(if neg { -v } else { v })
}

fn fixed(v: i128, d: u32) -> String {
    let unit = 10i128.pow(6 - d);
    let mut q = v.abs() / unit;
    if (v.abs() % unit) * 2 >= unit {
        q += 1;
    }
    let p = 10i128.pow(d);
    let (w, f) = (q / p, q % p);
    let body = if d == 0 { w.to_string() } else { format!("{w}.{f:0width$}", width = d as usize) };
    if v < 0 && q != 0 { format!("-{body}") } else { body }
}

fn days(date: &str) -> Option<f64> {
    let d = chrono::NaiveDate::parse_from_str(date.trim(), "%Y-%m-%d").ok()?;
    Some((d - chrono::NaiveDate::from_ymd_opt(1899, 12, 30)?).num_days() as f64)
}

#[derive(Clone, PartialEq)]
enum Src {
    Text(String),
    Num(i128),
    Day(f64),
}

/// The cleaned source rows and the expected summary, computed from the pinned bytes alone.
fn expected(source: &[u8], spec: &Spec) -> Result<(Vec<Vec<Src>>, Expected), String> {
    let text = std::str::from_utf8(source).map_err(|_| "The source is not UTF-8.")?;
    let mut rows = csv_rows(text).ok_or("The source CSV has an unbalanced quote.")?;
    if rows.is_empty() {
        return Err("The source has no header.".into());
    }
    let header: Vec<String> = rows.remove(0).iter().map(|h| h.trim().to_owned()).collect();
    let idx: Vec<usize> = spec
        .columns
        .iter()
        .map(|c| header.iter().position(|h| *h == c.header).ok_or(format!("No column {}.", c.header)))
        .collect::<Result<_, _>>()?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut dups = 0;
    for r in &rows {
        let cells: Vec<String> = idx.iter().map(|i| r.get(*i).map_or("", |s| s.trim()).to_owned()).collect();
        if spec.dedupe && !seen.insert(cells.clone()) {
            dups += 1;
            continue;
        }
        let mut row = Vec::new();
        for (cell, col) in cells.iter().zip(&spec.columns) {
            row.push(match col.kind {
                Kind::Text => Src::Text(cell.clone()),
                Kind::Number | Kind::Integer => {
                    Src::Num(dec(cell).ok_or(format!("Source value “{cell}” is not a number."))?)
                }
                Kind::Date => Src::Day(days(cell).ok_or(format!("Source value “{cell}” is not a date."))?),
            });
        }
        out.push(row);
    }
    let gi = spec.columns.iter().position(|c| c.header == spec.group_by).ok_or("No group column.")?;
    let mi = spec.columns.iter().position(|c| c.header == spec.measure).ok_or("No measure column.")?;
    let mut groups: BTreeMap<String, (i128, u64)> = BTreeMap::new();
    let mut total = 0i128;
    for r in &out {
        if let (Src::Text(g), Src::Num(m)) = (&r[gi], &r[mi]) {
            let e = groups.entry(g.clone()).or_default();
            e.0 += m;
            e.1 += 1;
            total += m;
        }
    }
    let exp = Expected {
        rows: out.len() as u64,
        duplicates: dups,
        groups: groups.into_iter().map(|(g, (t, n))| (g, fixed(t, spec.decimals), n)).collect(),
        total: fixed(total, spec.decimals),
    };
    Ok((out, exp))
}

/// The shortest decimal text of an f64 cell value, scaled by 10^6 (None past six places).
fn cell_dec(v: f64) -> Option<i128> {
    if !v.is_finite() {
        return None;
    }
    let s = format!("{v}");
    dec(&s).or_else(|| dec(&format!("{v:.6}")))
}

fn col(n: usize) -> String {
    let mut n = n + 1;
    let mut s = String::new();
    while n > 0 {
        let r = (n - 1) % 26;
        s.insert(0, (b'A' + r as u8) as char);
        n = (n - 1) / 26;
    }
    s
}

// ---------------------------------------------------------------- the workbook

pub(in crate::resources) fn validate(source: &[u8], spec: &Spec, workbook: &[u8], csv: Option<&[u8]>) -> Validation {
    let mut checks: Vec<Check> = Vec::new();
    let mut push = |id: &'static str, passed: bool, detail: String| checks.push(Check { id, passed, detail });
    let exp = match expected(source, spec) {
        Ok(e) => e,
        Err(d) => {
            push("archive_safe", false, format!("The source could not be read independently: {d}"));
            return Validation { passed: false, checks, expected: None };
        }
    };
    let (src_rows, exp) = exp;
    let book = match xlsx::open(workbook) {
        Ok(b) => {
            push("archive_safe", true, format!("{} sheets, no macros or external links.", b.sheets.len()));
            b
        }
        Err(e) => {
            push("archive_safe", false, format!("{} ({})", e.detail, e.reason));
            return Validation { passed: false, checks, expected: Some(exp) };
        }
    };
    let names = book.sheet_names();
    let has = names.contains(&spec.sheet) && names.contains(&SUMMARY.to_owned());
    push("sheets", has, format!("Sheets: {}.", names.join(", ")));
    if !has {
        return Validation { passed: false, checks, expected: Some(exp) };
    }
    let (data, sum) = match (book.cells(&spec.sheet), book.cells(SUMMARY)) {
        (Ok(d), Ok(s)) => (d, s),
        (Err(e), _) | (_, Err(e)) => {
            push("sheets", false, e.detail);
            return Validation { passed: false, checks, expected: Some(exp) };
        }
    };
    let text = |m: &BTreeMap<(u32, u32), xlsx::Cell>, r: u32, c: u32| match m.get(&(r, c)).map(|c| &c.value) {
        Some(Value::Text(s)) => Some(s.clone()),
        _ => None,
    };
    let num = |m: &BTreeMap<(u32, u32), xlsx::Cell>, r: u32, c: u32| match m.get(&(r, c)).map(|c| &c.value) {
        Some(Value::Number(n)) => Some(*n),
        _ => None,
    };

    // Header row.
    let mut bad = Vec::new();
    for (i, c) in spec.columns.iter().enumerate() {
        let cell = data.get(&(0, i as u32));
        let ok = text(&data, 0, i as u32).as_deref() == Some(c.header.as_str())
            && cell.is_some_and(|c| book.bold(c.style));
        if !ok {
            bad.push(format!("{}1", col(i)));
        }
    }
    if data.keys().any(|(r, c)| *r == 0 && *c as usize >= spec.columns.len()) {
        bad.push("extra header cells".into());
    }
    push("header_row", bad.is_empty(), if bad.is_empty() { format!("{} columns.", spec.columns.len()) } else { format!("Differs at {}.", bad.join(", ")) });

    // Row count.
    let last = data.keys().map(|(r, _)| *r).max().unwrap_or(0);
    let rows_in_book = u64::from(last);
    push(
        "row_count",
        rows_in_book == exp.rows,
        format!("Expected {} data rows ({} duplicates removed); the workbook has {rows_in_book}.", exp.rows, exp.duplicates),
    );

    // Cell types, values and formats.
    let money = if spec.decimals == 0 { "#,##0".to_owned() } else { format!("#,##0.{}", "0".repeat(spec.decimals as usize)) };
    let mut type_bad = Vec::new();
    let mut value_bad = Vec::new();
    for (r, row) in src_rows.iter().enumerate() {
        let rr = (r + 1) as u32;
        for (c, (want, colspec)) in row.iter().zip(&spec.columns).enumerate() {
            let cc = c as u32;
            let at = format!("{}{}", col(c), rr + 1);
            let cell = data.get(&(rr, cc));
            let fmt = cell.map_or("General", |x| book.format(x.style));
            match want {
                Src::Text(s) => match text(&data, rr, cc) {
                    Some(v) if v == *s => {}
                    Some(_) => value_bad.push(at),
                    None if s.is_empty() && cell.is_none_or(|x| x.value == Value::Empty) => {}
                    None => type_bad.push(at),
                },
                Src::Num(n) => match num(&data, rr, cc) {
                    Some(v) => {
                        let want_fmt = if colspec.kind == Kind::Integer { "0" } else { money.as_str() };
                        if fmt != want_fmt {
                            type_bad.push(format!("{at} (format {fmt})"));
                        }
                        if cell_dec(v) != Some(*n) {
                            value_bad.push(at);
                        }
                    }
                    None => type_bad.push(at),
                },
                Src::Day(d) => match num(&data, rr, cc) {
                    Some(v) => {
                        if !fmt.to_ascii_lowercase().contains("yy") {
                            type_bad.push(format!("{at} (format {fmt})"));
                        }
                        if (v - d).abs() > f64::EPSILON {
                            value_bad.push(at);
                        }
                    }
                    None => type_bad.push(at),
                },
            }
        }
    }
    let list = |v: &Vec<String>| v.iter().take(10).cloned().collect::<Vec<_>>().join(", ");
    push("cell_types", type_bad.is_empty(), if type_bad.is_empty() { "Every data cell has its type.".into() } else { format!("Wrong type or format at {}.", list(&type_bad)) });
    push("data_values", value_bad.is_empty(), if value_bad.is_empty() { "Every data cell equals the source.".into() } else { format!("Differs from the source at {}.", list(&value_bad)) });

    // Admitted formulas only, at their cells (built here, apart from the producer).
    let k = exp.groups.len();
    let n_last = exp.rows + 1;
    let g = col(spec.columns.iter().position(|c| c.header == spec.group_by).unwrap_or(0));
    let m = col(spec.columns.iter().position(|c| c.header == spec.measure).unwrap_or(0));
    let s = &spec.sheet;
    let d = spec.decimals;
    let mut admitted: BTreeMap<(u32, u32), String> = BTreeMap::new();
    for i in 0..k {
        let r = i + 2;
        admitted.insert(((r - 1) as u32, 1), format!("ROUND(SUMPRODUCT(({s}!${g}$2:${g}${n_last}=A{r})*{s}!${m}$2:${m}${n_last}),{d})"));
        admitted.insert(((r - 1) as u32, 2), format!("SUMPRODUCT(({s}!${g}$2:${g}${n_last}=A{r})*1)"));
    }
    admitted.insert(((k + 1) as u32, 1), format!("ROUND(SUM({s}!${m}$2:${m}${n_last}),{d})"));
    admitted.insert(((k + 1) as u32, 2), format!("SUM(C2:C{})", k + 1));
    let mut stray = Vec::new();
    for ((r, c), cell) in &data {
        if cell.formula.is_some() {
            stray.push(format!("{}!{}{}", spec.sheet, col(*c as usize), r + 1));
        }
    }
    for ((r, c), cell) in &sum {
        let want = admitted.get(&(*r, *c));
        match (&cell.formula, want) {
            (Some(f), Some(w)) if f.trim_start_matches('=') == w => {}
            (None, None) => {}
            _ => stray.push(format!("{SUMMARY}!{}{}", col(*c as usize), r + 1)),
        }
    }
    for at in admitted.keys() {
        if !sum.contains_key(at) {
            stray.push(format!("{SUMMARY}!{}{} (missing)", col(at.1 as usize), at.0 + 1));
        }
    }
    push("formulas_admitted", stray.is_empty(), if stray.is_empty() { format!("{} admitted formulas, no others.", admitted.len()) } else { format!("Unexpected or missing formulas at {}.", list(&stray)) });

    // Evaluate the admitted formulas over the cells read, then compare with cached and expected.
    let mut eval_groups = Vec::new();
    let mut grp_bad = Vec::new();
    for (i, (name, want_total, want_rows)) in exp.groups.iter().enumerate() {
        let r = (i + 1) as u32;
        let label = text(&sum, r, 0);
        let mut t = 0i128;
        let mut n = 0u64;
        let gi = spec.columns.iter().position(|c| c.header == spec.group_by).unwrap_or(0) as u32;
        let mi = spec.columns.iter().position(|c| c.header == spec.measure).unwrap_or(0) as u32;
        for rr in 1..=last {
            if text(&data, rr, gi) == label {
                n += 1;
                t += num(&data, rr, mi).and_then(cell_dec).unwrap_or(i128::MIN / 4);
            }
        }
        let evaluated = fixed(t, spec.decimals);
        let cached_t = num(&sum, r, 1).and_then(cell_dec).map(|v| fixed(v, spec.decimals));
        let cached_n = num(&sum, r, 2);
        if label.as_deref() != Some(name.as_str())
            || evaluated != *want_total
            || n != *want_rows
            || cached_t.as_deref() != Some(want_total.as_str())
            || cached_n != Some(*want_rows as f64)
        {
            grp_bad.push(format!("{name}: expected {want_total} over {want_rows} rows, recalculated {evaluated} over {n}, cached {}", cached_t.unwrap_or_else(|| "none".into())));
        }
        eval_groups.push((t, n));
    }
    if text(&sum, (k + 1) as u32, 0).as_deref() != Some("Total") {
        grp_bad.push("the total row is not where it belongs".into());
    }
    if sum.keys().any(|(r, c)| *r > (k + 1) as u32 && *c < 3) {
        grp_bad.push("the summary has rows past its total".into());
    }
    push("group_totals", grp_bad.is_empty(), if grp_bad.is_empty() { format!("{k} groups reconcile.") } else { grp_bad.iter().take(5).cloned().collect::<Vec<_>>().join("; ") });

    let mi = spec.columns.iter().position(|c| c.header == spec.measure).unwrap_or(0) as u32;
    let all: i128 = (1..=last).map(|rr| num(&data, rr, mi).and_then(cell_dec).unwrap_or(0)).sum();
    let evaluated_total = fixed(all, spec.decimals);
    let evaluated_rows: u64 = eval_groups.iter().map(|(_, n)| n).sum();
    let tr = (k + 1) as u32;
    let cached_total = num(&sum, tr, 1).and_then(cell_dec).map(|v| fixed(v, spec.decimals));
    let cached_rows = num(&sum, tr, 2);
    let grand_ok = evaluated_total == exp.total
        && cached_total.as_deref() == Some(exp.total.as_str())
        && evaluated_rows == exp.rows
        && cached_rows == Some(exp.rows as f64);
    push(
        "grand_total",
        grand_ok,
        format!(
            "Expected {} over {} rows; recalculated {evaluated_total} over {evaluated_rows}; cached {} over {}.",
            exp.total,
            exp.rows,
            cached_total.unwrap_or_else(|| "none".into()),
            cached_rows.map_or("none".into(), |v| v.to_string())
        ),
    );

    // The requester's own expectation, when given.
    let mut req = Vec::new();
    if let Some(r) = spec.expected_rows {
        if r != exp.rows {
            req.push(format!("you expected {r} rows; the source has {}", exp.rows));
        }
    }
    if let Some(t) = &spec.expected_total {
        match dec(t) {
            Some(v) if fixed(v, spec.decimals) == exp.total => {}
            _ => req.push(format!("you expected a total of {t}; the source totals {}", exp.total)),
        }
    }
    let given = spec.expected_rows.is_some() || spec.expected_total.is_some();
    push(
        "requested_totals",
        req.is_empty(),
        if !given { "No expected totals were given.".into() } else if req.is_empty() { "Your expected totals match the source.".into() } else { format!("{}.", req.join("; ")) },
    );

    // Number formats of the totals.
    let fmt_bad: Vec<String> = (1..=tr)
        .filter(|r| sum.get(&(*r, 1)).is_none_or(|c| book.format(c.style) != money))
        .map(|r| format!("B{}", r + 1))
        .collect();
    push("number_format", fmt_bad.is_empty(), if fmt_bad.is_empty() { format!("Totals use {money}.") } else { format!("Not formatted {money} at {}.", fmt_bad.join(", ")) });

    // Chart ranges.
    match book.chart_refs() {
        Ok(refs) => {
            let want: Vec<String> = if spec.chart.is_some() {
                vec![format!("{SUMMARY}!$A$2:$A${}", k + 1), format!("{SUMMARY}!$B$2:$B${}", k + 1)]
            } else {
                vec![]
            };
            // A series name may be a reference too; only data ranges are compared.
            let data_refs: Vec<String> = refs.into_iter().filter(|r| r.contains(':')).collect();
            push(
                "chart_ranges",
                data_refs == want,
                if want.is_empty() { "No chart was requested.".into() } else { format!("Chart reads {}.", data_refs.join(" and ")) },
            );
        }
        Err(e) => push("chart_ranges", false, e.detail),
    }

    // The optional CSV.
    match (spec.csv, csv) {
        (false, None) => push("csv_summary", true, "No CSV was requested.".into()),
        (true, Some(bytes)) => {
            let esc = |s: &str| if s.starts_with(['=', '+', '-', '@', '\t', '\r']) { format!("'{s}") } else { s.to_owned() };
            let mut want = vec![vec![esc(&spec.group_by), esc(&format!("Total {}", spec.measure)), "Rows".into()]];
            for (g, t, n) in &exp.groups {
                want.push(vec![esc(g), t.clone(), n.to_string()]);
            }
            want.push(vec!["Total".into(), exp.total.clone(), exp.rows.to_string()]);
            let got = std::str::from_utf8(bytes).ok().and_then(csv_rows);
            push(
                "csv_summary",
                got.as_ref() == Some(&want),
                if got.as_ref() == Some(&want) { format!("{} rows of summary values; formulas, formatting, the data sheet and any chart are not in a CSV.", want.len()) } else { "The CSV does not hold the expected summary values.".into() },
            );
        }
        (true, None) => push("csv_summary", false, "A CSV was requested but none was produced.".into()),
        (false, Some(_)) => push("csv_summary", false, "A CSV was produced but not requested.".into()),
    }

    let passed = checks.iter().all(|c| c.passed);
    Validation { passed, checks, expected: Some(exp) }
}

/// The summary values a reader must show after one measure cell of the data sheet is changed to
/// `value`, recomputed from the delivered workbook's own data cells (cell → decimal text).
pub(in crate::resources) fn after_edit(workbook: &[u8], spec: &Spec, cell: &str, value: &str) -> Result<Vec<(String, String)>, String> {
    let (sheet, at) = cell.split_once('!').ok_or("Name the edited cell as Sheet!A1.")?;
    if sheet != spec.sheet {
        return Err(format!("The edited cell must be on the {} sheet.", spec.sheet));
    }
    let (er, ec) = xlsx::a1(at).ok_or("The edited cell is not an A1 reference.")?;
    let gi = spec.columns.iter().position(|c| c.header == spec.group_by).unwrap_or(0) as u32;
    let mi = spec.columns.iter().position(|c| c.header == spec.measure).unwrap_or(0) as u32;
    let new = dec(value).ok_or("The new value is not a decimal number.")?;
    let book = xlsx::open(workbook).map_err(|e| e.detail)?;
    let data = book.cells(&spec.sheet).map_err(|e| e.detail)?;
    let sum = book.cells(SUMMARY).map_err(|e| e.detail)?;
    let last = data.keys().map(|(r, _)| *r).max().unwrap_or(0);
    if ec != mi || er == 0 || er > last {
        return Err(format!("Edit a {} cell of a data row.", spec.measure));
    }
    let val = |r: u32| -> Option<i128> {
        if r == er {
            return Some(new);
        }
        match data.get(&(r, mi)).map(|c| &c.value) {
            Some(Value::Number(n)) => cell_dec(*n),
            _ => None,
        }
    };
    let label = |m: &BTreeMap<(u32, u32), xlsx::Cell>, r: u32, c: u32| match m.get(&(r, c)).map(|c| &c.value) {
        Some(Value::Text(s)) => Some(s.clone()),
        _ => None,
    };
    let mut out = Vec::new();
    // The total row is the one whose total is the grand ROUND(SUM(...)); groups are above it.
    let total_row = (1..=1_000u32)
        .find(|r| {
            sum.get(&(*r, 1))
                .and_then(|c| c.formula.as_deref())
                .is_some_and(|f| f.trim_start_matches('=').starts_with("ROUND(SUM("))
        })
        .ok_or("The summary has no total row.")?;
    let mut all = 0i128;
    let mut rows = 0u64;
    let mut r = 1u32;
    while r < total_row {
        let g = label(&sum, r, 0).ok_or("A group name is missing.")?;
        let (mut t, mut n) = (0i128, 0u64);
        for rr in 1..=last {
            if label(&data, rr, gi).as_deref() == Some(g.as_str()) {
                t += val(rr).ok_or("A data cell is not a number.")?;
                n += 1;
            }
        }
        out.push((format!("{SUMMARY}!B{}", r + 1), fixed(t, spec.decimals)));
        out.push((format!("{SUMMARY}!C{}", r + 1), n.to_string()));
        rows += n;
        r += 1;
    }
    for rr in 1..=last {
        all += val(rr).ok_or("A data cell is not a number.")?;
    }
    out.push((format!("{SUMMARY}!B{}", r + 1), fixed(all, spec.decimals)));
    out.push((format!("{SUMMARY}!C{}", r + 1), rows.to_string()));
    Ok(out)
}

/// Compare a reader's recalculated values with the expected ones (decimal text, rounded).
pub(in crate::resources) fn compare(expected: &[(String, String)], observed: &BTreeMap<String, String>) -> Vec<String> {
    let mut out = Vec::new();
    for (cell, want) in expected {
        let d = want.split_once('.').map_or(0, |(_, f)| f.len() as u32);
        match observed.get(cell).and_then(|v| dec(v)) {
            Some(v) if fixed(v, d) == *want => {}
            Some(_) => out.push(format!("{cell}: expected {want}, reader shows {}", observed[cell])),
            None => out.push(format!("{cell}: expected {want}, the reader reported no value")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::super::producer::{
        produce,
        tests::{LIMITS, ORDERS, orders_spec},
    };
    use super::*;
    use std::io::Write as _;

    fn by_id(v: &Validation, id: &str) -> bool {
        v.checks.iter().find(|c| c.id == id).map(|c| c.passed).unwrap_or(false)
    }

    #[test]
    fn a_produced_workbook_passes_every_check() {
        let spec = orders_spec();
        let p = produce(ORDERS.as_bytes(), &spec, &LIMITS).unwrap();
        let v = validate(ORDERS.as_bytes(), &spec, &p.workbook, p.csv.as_deref());
        let failed: Vec<_> = v.checks.iter().filter(|c| !c.passed).map(|c| format!("{}: {}", c.id, c.detail)).collect();
        assert!(v.passed, "{failed:?}");
        assert_eq!(v.checks.len(), CHECKS.len());
        let e = v.expected.unwrap();
        assert_eq!(e.total, "1416.20");
        assert_eq!(e.rows, 6);
        assert_eq!(e.groups[2], ("North".into(), "1200.61".into(), 2));
        assert_eq!(e.cells()[0], ("Summary!B2".into(), "100.00".into()));
    }

    #[test]
    fn requested_totals_that_disagree_fail_visibly() {
        let mut spec = orders_spec();
        spec.expected_total = Some("1416.21".into());
        let p = produce(ORDERS.as_bytes(), &spec, &LIMITS).unwrap();
        let v = validate(ORDERS.as_bytes(), &spec, &p.workbook, p.csv.as_deref());
        assert!(!v.passed);
        assert!(!by_id(&v, "requested_totals"));
        assert!(by_id(&v, "grand_total"));
    }

    #[test]
    fn a_workbook_from_another_source_fails_reconciliation() {
        let spec = orders_spec();
        let other = ORDERS.replace("19.99", "29.99");
        let p = produce(other.as_bytes(), &spec, &LIMITS).unwrap();
        let v = validate(ORDERS.as_bytes(), &spec, &p.workbook, p.csv.as_deref());
        assert!(!v.passed);
        assert!(!by_id(&v, "data_values"));
        assert!(!by_id(&v, "group_totals"));
        assert!(!by_id(&v, "grand_total"));
        assert!(!by_id(&v, "csv_summary"));
    }

    fn rezip(bytes: &[u8], f: impl Fn(&str, Vec<u8>) -> Option<Vec<u8>>, extra: &[(&str, &[u8])]) -> Vec<u8> {
        let mut src = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut out = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        for i in 0..src.len() {
            let mut e = src.by_index(i).unwrap();
            let name = e.name().unwrap().into_owned();
            let mut buf = Vec::new();
            std::io::Read::read_to_end(&mut e, &mut buf).unwrap();
            if let Some(b) = f(&name, buf) {
                out.start_file(name, opts).unwrap();
                out.write_all(&b).unwrap();
            }
        }
        for (n, b) in extra {
            out.start_file(*n, opts).unwrap();
            out.write_all(b).unwrap();
        }
        out.finish().unwrap().into_inner()
    }

    #[test]
    fn tampered_formulas_macros_and_links_are_refused() {
        let spec = orders_spec();
        let p = produce(ORDERS.as_bytes(), &spec, &LIMITS).unwrap();
        // A changed formula (a constant total) is not admitted even when its cached value agrees.
        let tampered = rezip(&p.workbook, |n, b| {
            Some(if n == "xl/worksheets/sheet2.xml" {
                String::from_utf8(b).unwrap().replace("ROUND(SUM(Orders!$E$2:$E$7),2)", "1416.2").into_bytes()
            } else {
                b
            })
        }, &[]);
        let v = validate(ORDERS.as_bytes(), &spec, &tampered, p.csv.as_deref());
        assert!(!by_id(&v, "formulas_admitted"));
        let with_macro = rezip(&p.workbook, |_, b| Some(b), &[("xl/vbaProject.bin", b"\0\0")]);
        let v = validate(ORDERS.as_bytes(), &spec, &with_macro, p.csv.as_deref());
        assert!(!v.passed);
        assert!(v.checks[0].detail.contains("macro_present"));
        let linked = rezip(&p.workbook, |_, b| Some(b), &[("xl/externalLinks/externalLink1.xml", b"<x/>")]);
        let v = validate(ORDERS.as_bytes(), &spec, &linked, p.csv.as_deref());
        assert!(v.checks[0].detail.contains("external_link_present"));
        let v = validate(ORDERS.as_bytes(), &spec, b"PK\x03\x04garbage", p.csv.as_deref());
        assert!(v.checks[0].detail.contains("archive_malformed"));
    }

    #[test]
    fn edited_values_are_recomputed_from_the_delivered_cells() {
        let spec = orders_spec();
        let p = produce(ORDERS.as_bytes(), &spec, &LIMITS).unwrap();
        let after = after_edit(&p.workbook, &spec, "Orders!E2", "1300.5").unwrap();
        assert!(after.contains(&("Summary!B4".into(), "1300.61".into())));
        assert!(after.contains(&("Summary!B6".into(), "1516.20".into())));
        assert!(after.contains(&("Summary!C6".into(), "6".into())));
        assert!(after_edit(&p.workbook, &spec, "Orders!B2", "1").is_err());
        assert!(after_edit(&p.workbook, &spec, "Summary!B2", "1").is_err());
    }

    #[test]
    fn reader_values_compare_by_rounded_decimal() {
        let exp = vec![("Summary!B2".to_owned(), "100.00".to_owned()), ("Summary!C2".to_owned(), "1".to_owned())];
        let mut seen = BTreeMap::new();
        seen.insert("Summary!B2".to_owned(), "100".to_owned());
        seen.insert("Summary!C2".to_owned(), "1".to_owned());
        assert!(compare(&exp, &seen).is_empty());
        seen.insert("Summary!B2".to_owned(), "100.01".to_owned());
        assert_eq!(compare(&exp, &seen).len(), 1);
        seen.remove("Summary!C2");
        assert_eq!(compare(&exp, &seen).len(), 2);
    }
}
