//! The spreadsheet producer (ADR-0238): one pinned CSV dataset in, an editable XLSX out.
//!
//! Cleaning is bounded and stated: cells are trimmed, thousands separators removed from numbers,
//! and (when asked) exact duplicate rows dropped. Every kept cell must parse as its declared type;
//! a cell that does not refuses the job rather than being guessed. Imported text is written as a
//! string cell, never as a formula, so only the producer's own formulas are in the workbook.
//! Arithmetic is exact (integers scaled by 10^6); totals are rounded half away from zero.
use super::{
    CSV_MIME, ChartKind, GROUPS_MAX, Kind, Limits, SOURCE_SCALE, SUMMARY, Spec, TEXT_CELL_MAX,
    chart_ranges, csv_loss, formulas, number_format,
};
use rust_xlsxwriter::{
    Chart, ChartType, DocProperties, ExcelDateTime, Format, Formula, Workbook, XlsxError,
};
use std::collections::{BTreeMap, HashSet};

const SCALE: i128 = 1_000_000;

/// Why a job's input could not be produced; `reason` is the contract's `failureReason`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::resources) struct Refusal {
    pub reason: &'static str,
    pub detail: String,
}

fn refuse(reason: &'static str, detail: impl Into<String>) -> Refusal {
    Refusal {
        reason,
        detail: detail.into(),
    }
}

/// One group of the summary, as the producer computed it.
#[derive(Debug, Clone)]
pub(in crate::resources) struct Group {
    pub name: String,
    pub total: i128,
    pub rows: u64,
}

#[derive(Debug, Clone)]
pub(in crate::resources) struct Produced {
    pub workbook: Vec<u8>,
    pub csv: Option<Vec<u8>>,
    pub csv_loss: Vec<&'static str>,
    pub rows_in: u64,
    pub duplicates_removed: u64,
    pub rows_out: u64,
    pub groups: Vec<Group>,
    pub total: i128,
}

/// Refuse archives, legacy Office files and anything that is not UTF-8 text before parsing.
pub(in crate::resources) fn screen(bytes: &[u8]) -> Result<&str, Refusal> {
    if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
        let macro_bearing = bytes
            .windows(b"vbaProject.bin".len())
            .any(|w| w.eq_ignore_ascii_case(b"vbaProject.bin"));
        return Err(if macro_bearing {
            refuse(
                "macro_bearing",
                "The input is an archive carrying macros (vbaProject.bin). Macro-bearing inputs are refused in this lane.",
            )
        } else {
            refuse(
                "unsupported_input",
                "The input is an archive, not a CSV dataset. Only CSV inputs are produced in this lane.",
            )
        });
    }
    if bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) {
        return Err(refuse(
            "macro_bearing",
            "The input is a legacy Office file, which can carry macros. It is refused in this lane.",
        ));
    }
    let text = std::str::from_utf8(bytes)
        .map_err(|_| refuse("invalid_encoding", "The input is not valid UTF-8 text."))?;
    if text.contains('\0') {
        return Err(refuse("invalid_encoding", "The input contains NUL bytes."));
    }
    Ok(text.strip_prefix('\u{FEFF}').unwrap_or(text))
}

/// RFC 4180 records (quoted fields, doubled quotes, CRLF or LF), at most `max_rows` data rows.
pub(in crate::resources) fn records(text: &str, max_rows: usize) -> Result<Vec<Vec<String>>, Refusal> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut at_start = true;
    let mut chars = text.chars().peekable();
    let push_row = |rows: &mut Vec<Vec<String>>, row: Vec<String>| -> Result<(), Refusal> {
        if row.len() == 1 && row[0].is_empty() {
            return Ok(()); // a blank line
        }
        if rows.len() > max_rows {
            return Err(refuse(
                "exceeds_limits",
                format!("The input has more than {max_rows} data rows."),
            ));
        }
        rows.push(row);
        Ok(())
    };
    while let Some(c) = chars.next() {
        if quoted {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    quoted = false;
                }
            } else {
                field.push(c);
            }
            continue;
        }
        match c {
            '"' if at_start => {
                quoted = true;
                at_start = false;
            }
            ',' => {
                row.push(std::mem::take(&mut field));
                at_start = true;
            }
            '\r' if chars.peek() == Some(&'\n') => {}
            '\n' | '\r' => {
                row.push(std::mem::take(&mut field));
                push_row(&mut rows, std::mem::take(&mut row))?;
                at_start = true;
            }
            _ => {
                field.push(c);
                at_start = false;
            }
        }
    }
    if quoted {
        return Err(refuse("invalid_table", "The CSV has an unbalanced quote."));
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        push_row(&mut rows, row)?;
    }
    Ok(rows)
}

/// A decimal string scaled by 10^6; `None` when it is not a plain decimal within bounds.
pub(in crate::resources) fn scaled(raw: &str, integer: bool) -> Option<i128> {
    let s: String = raw.trim().chars().filter(|c| *c != ',').collect();
    let (neg, digits) = match s.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, s.as_str()),
    };
    let (whole, frac) = match digits.split_once('.') {
        Some((w, f)) => (w, Some(f)),
        None => (digits, None),
    };
    if whole.is_empty() || whole.len() > 15 || !whole.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let frac = match frac {
        Some(f) if integer => {
            if f.bytes().all(|b| b == b'0') && !f.is_empty() {
                ""
            } else {
                return None;
            }
        }
        Some(f)
            if f.is_empty()
                || f.len() > SOURCE_SCALE as usize
                || !f.bytes().all(|b| b.is_ascii_digit()) =>
        {
            return None;
        }
        Some(f) => f,
        None => "",
    };
    let mut v: i128 = whole.parse::<i128>().ok()? * SCALE;
    if !frac.is_empty() {
        let padded = format!("{frac:0<6}");
        v += padded.parse::<i128>().ok()?;
    }
    Some(if neg { -v } else { v })
}

/// Round a scaled value to `decimals` places, half away from zero (still scaled by 10^6).
pub(in crate::resources) fn round(v: i128, decimals: u32) -> i128 {
    let unit = 10i128.pow(SOURCE_SCALE - decimals.min(SOURCE_SCALE));
    let q = v.abs() / unit;
    let r = v.abs() % unit;
    let q = if r * 2 >= unit { q + 1 } else { q };
    let out = q * unit;
    if v < 0 { -out } else { out }
}

/// A scaled value as a decimal string with exactly `decimals` places.
pub(in crate::resources) fn decimal(v: i128, decimals: u32) -> String {
    let v = round(v, decimals);
    let neg = v < 0;
    let a = v.abs();
    let whole = a / SCALE;
    let frac = a % SCALE;
    let mut s = whole.to_string();
    if decimals > 0 {
        let f = format!("{frac:06}");
        s.push('.');
        s.push_str(&f[..decimals as usize]);
    }
    if neg && v != 0 { format!("-{s}") } else { s }
}

fn to_f64(v: i128) -> f64 {
    // Exact for the bounded values here: parse the exact decimal text.
    decimal(v, SOURCE_SCALE).parse().unwrap_or(0.0)
}

/// Days since 1899-12-30, the Excel serial of a `YYYY-MM-DD` date.
fn serial(date: &str) -> Option<f64> {
    if date.len() != 10 || date.as_bytes()[4] != b'-' || date.as_bytes()[7] != b'-' {
        return None;
    }
    let d = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
    let base = chrono::NaiveDate::from_ymd_opt(1899, 12, 30)?;
    Some((d - base).num_days() as f64)
}

enum Value {
    Text(String),
    Number(i128),
    Date(f64),
}

fn xerr(e: XlsxError) -> Refusal {
    refuse("producer_error", format!("The workbook could not be written: {e}"))
}

/// Produce the workbook (and optional CSV) from the pinned source bytes.
pub(in crate::resources) fn produce(source: &[u8], spec: &Spec, limits: &Limits) -> Result<Produced, Refusal> {
    if source.len() > limits.max_input_bytes {
        return Err(refuse(
            "exceeds_limits",
            format!("The input is larger than {} bytes.", limits.max_input_bytes),
        ));
    }
    let text = screen(source)?;
    let mut rows = records(text, limits.max_rows)?;
    if rows.is_empty() {
        return Err(refuse("invalid_table", "The CSV has no header row."));
    }
    let header: Vec<String> = rows.remove(0).into_iter().map(|h| h.trim().to_owned()).collect();
    let mut index = Vec::with_capacity(spec.columns.len());
    for c in &spec.columns {
        let found: Vec<usize> = header
            .iter()
            .enumerate()
            .filter(|(_, h)| **h == c.header)
            .map(|(i, _)| i)
            .collect();
        match found.as_slice() {
            [i] => index.push(*i),
            [] => {
                return Err(refuse(
                    "missing_column",
                    format!("The input has no column “{}”.", c.header),
                ));
            }
            _ => {
                return Err(refuse(
                    "invalid_table",
                    format!("The input has more than one column “{}”.", c.header),
                ));
            }
        }
    }
    let rows_in = rows.len() as u64;
    let mut seen = HashSet::new();
    let mut kept: Vec<Vec<Value>> = Vec::new();
    let mut duplicates = 0u64;
    for (n, row) in rows.iter().enumerate() {
        let line = n + 2;
        if row.len() != header.len() {
            return Err(refuse(
                "invalid_table",
                format!(
                    "Row {line} has {} fields; the header has {}.",
                    row.len(),
                    header.len()
                ),
            ));
        }
        let cells: Vec<String> = index.iter().map(|i| row[*i].trim().to_owned()).collect();
        if spec.dedupe && !seen.insert(cells.clone()) {
            duplicates += 1;
            continue;
        }
        let mut values = Vec::with_capacity(cells.len());
        for (cell, col) in cells.into_iter().zip(&spec.columns) {
            let bad = |what: &str| {
                refuse(
                    "invalid_value",
                    format!("Row {line}, column “{}”: “{cell}” is not {what}.", col.header),
                )
            };
            values.push(match col.kind {
                Kind::Text => {
                    if cell.chars().count() > TEXT_CELL_MAX {
                        return Err(bad("text of at most 1,000 characters"));
                    }
                    if col.header == spec.group_by && cell.is_empty() {
                        return Err(bad("a group name (it is empty)"));
                    }
                    Value::Text(cell)
                }
                Kind::Number => Value::Number(scaled(&cell, false).ok_or_else(|| bad("a number"))?),
                Kind::Integer => Value::Number(scaled(&cell, true).ok_or_else(|| bad("a whole number"))?),
                Kind::Date => Value::Date(serial(&cell).ok_or_else(|| bad("a YYYY-MM-DD date"))?),
            });
        }
        kept.push(values);
    }
    if kept.is_empty() {
        return Err(refuse("invalid_table", "The input has no data rows."));
    }
    let gi = spec.group_index();
    let mi = spec.measure_index();
    let mut groups: BTreeMap<String, (i128, u64)> = BTreeMap::new();
    let mut total: i128 = 0;
    for row in &kept {
        let (Value::Text(g), Value::Number(m)) = (&row[gi], &row[mi]) else {
            return Err(refuse("producer_error", "The group or measure column has the wrong type."));
        };
        let e = groups.entry(g.clone()).or_insert((0, 0));
        e.0 += *m;
        e.1 += 1;
        total += *m;
    }
    // Readers compare text without regard to case: groups that differ only by case would merge.
    let mut folded = HashSet::new();
    for g in groups.keys() {
        if !folded.insert(g.to_lowercase()) {
            return Err(refuse(
                "invalid_value",
                format!("Group “{g}” differs from another group only by letter case; spreadsheet readers would merge them."),
            ));
        }
    }
    if groups.len() > GROUPS_MAX {
        return Err(refuse(
            "exceeds_limits",
            format!("The summary would have more than {GROUPS_MAX} groups."),
        ));
    }
    let groups: Vec<Group> = groups
        .into_iter()
        .map(|(name, (total, rows))| Group { name, total, rows })
        .collect();

    let workbook = write_workbook(spec, &kept, &groups, total).map_err(xerr)?;
    let csv = spec.csv.then(|| summary_csv(spec, &groups, total));
    let size = workbook.len() + csv.as_ref().map_or(0, |(b, _)| b.len());
    if size > limits.max_output_bytes {
        return Err(refuse(
            "exceeds_limits",
            format!("The output is larger than {} bytes.", limits.max_output_bytes),
        ));
    }
    let mut loss = if spec.csv { csv_loss(spec) } else { vec![] };
    if csv.as_ref().is_some_and(|(_, escaped)| *escaped) {
        loss.push("formula_like_text_escaped");
    }
    Ok(Produced {
        workbook,
        csv: csv.map(|(b, _)| b),
        csv_loss: loss,
        rows_in,
        duplicates_removed: duplicates,
        rows_out: kept.len() as u64,
        groups,
        total,
    })
}

fn write_workbook(spec: &Spec, rows: &[Vec<Value>], groups: &[Group], total: i128) -> Result<Vec<u8>, XlsxError> {
    let mut book = Workbook::new();
    // A fixed creation time: the same input and request always produce the same bytes.
    book.set_properties(
        &DocProperties::new()
            .set_title("Workbook produced by AI Company OS")
            .set_creation_datetime(&ExcelDateTime::from_ymd(2026, 1, 1)?),
    );
    let bold = Format::new().set_bold();
    let money = Format::new().set_num_format(number_format(spec.decimals));
    let whole = Format::new().set_num_format("0");
    let day = Format::new().set_num_format("yyyy-mm-dd");
    let money_bold = Format::new().set_bold().set_num_format(number_format(spec.decimals));
    let count_bold = Format::new().set_bold().set_num_format("0");

    let data = book.add_worksheet();
    data.set_name(&spec.sheet)?;
    for (c, col) in spec.columns.iter().enumerate() {
        data.write_string_with_format(0, c as u16, &col.header, &bold)?;
        data.set_column_width(c as u16, 16)?;
    }
    data.set_freeze_panes(1, 0)?;
    for (r, row) in rows.iter().enumerate() {
        let r = (r + 1) as u32;
        for (c, (v, col)) in row.iter().zip(&spec.columns).enumerate() {
            let c = c as u16;
            match v {
                Value::Text(s) => {
                    data.write_string(r, c, s)?;
                }
                Value::Number(n) => {
                    let f = if col.kind == Kind::Integer { &whole } else { &money };
                    data.write_number_with_format(r, c, to_f64(*n), f)?;
                }
                Value::Date(d) => {
                    data.write_number_with_format(r, c, *d, &day)?;
                }
            }
        }
    }

    let fs = formulas(spec, rows.len(), groups.len());
    let sum = book.add_worksheet();
    sum.set_name(SUMMARY)?;
    sum.write_string_with_format(0, 0, &spec.group_by, &bold)?;
    sum.write_string_with_format(0, 1, format!("Total {}", spec.measure), &bold)?;
    sum.write_string_with_format(0, 2, "Rows", &bold)?;
    sum.set_column_width(0, 24)?;
    sum.set_column_width(1, 18)?;
    for (i, g) in groups.iter().enumerate() {
        let r = (i + 1) as u32;
        sum.write_string(r, 0, &g.name)?;
        let (t, n) = &fs[i];
        sum.write_formula_with_format(
            r,
            1,
            Formula::new(format!("={t}")).set_result(decimal(g.total, spec.decimals)),
            &money,
        )?;
        sum.write_formula_with_format(
            r,
            2,
            Formula::new(format!("={n}")).set_result(g.rows.to_string()),
            &whole,
        )?;
    }
    let tr = (groups.len() + 1) as u32;
    let (t, n) = &fs[groups.len()];
    sum.write_string_with_format(tr, 0, "Total", &bold)?;
    sum.write_formula_with_format(
        tr,
        1,
        Formula::new(format!("={t}")).set_result(decimal(total, spec.decimals)),
        &money_bold,
    )?;
    sum.write_formula_with_format(
        tr,
        2,
        Formula::new(format!("={n}")).set_result(rows.len().to_string()),
        &count_bold,
    )?;
    if let Some((kind, title)) = &spec.chart {
        let mut chart = Chart::new(match kind {
            ChartKind::Column => ChartType::Column,
            ChartKind::Bar => ChartType::Bar,
            ChartKind::Pie => ChartType::Pie,
        });
        let [cats, vals] = chart_ranges(groups.len());
        chart
            .add_series()
            .set_categories(cats.as_str())
            .set_values(vals.as_str())
            .set_name(&format!("Total {}", spec.measure));
        chart.title().set_name(title);
        sum.insert_chart(1, 4, &chart)?;
    }
    book.save_to_buffer()
}

/// The summary as CSV (values only), with formula-like text escaped. Returns whether any was.
fn summary_csv(spec: &Spec, groups: &[Group], total: i128) -> (Vec<u8>, bool) {
    let mut escaped = false;
    let mut cell = |s: &str| -> String {
        let mut s = s.to_owned();
        if s.starts_with(['=', '+', '-', '@', '\t', '\r']) {
            escaped = true;
            s.insert(0, '\'');
        }
        if s.contains([',', '"', '\n', '\r']) {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else {
            s
        }
    };
    let mut out = String::new();
    out.push_str(&format!(
        "{},{},Rows\r\n",
        cell(&spec.group_by),
        cell(&format!("Total {}", spec.measure))
    ));
    for g in groups {
        out.push_str(&format!(
            "{},{},{}\r\n",
            cell(&g.name),
            decimal(g.total, spec.decimals),
            g.rows
        ));
    }
    let rows: u64 = groups.iter().map(|g| g.rows).sum();
    out.push_str(&format!("Total,{},{rows}\r\n", decimal(total, spec.decimals)));
    let _ = CSV_MIME;
    (out.into_bytes(), escaped)
}

#[cfg(test)]
pub(in crate::resources) mod tests {
    use super::super::{Column, Kind};
    use super::*;

    pub(in crate::resources) fn orders_spec() -> Spec {
        Spec {
            sheet: "Orders".into(),
            columns: vec![
                Column { header: "order_id".into(), kind: Kind::Text },
                Column { header: "region".into(), kind: Kind::Text },
                Column { header: "ordered_on".into(), kind: Kind::Date },
                Column { header: "quantity".into(), kind: Kind::Integer },
                Column { header: "amount".into(), kind: Kind::Number },
            ],
            dedupe: true,
            group_by: "region".into(),
            measure: "amount".into(),
            decimals: 2,
            chart: Some((ChartKind::Column, "Amount by region".into())),
            csv: true,
            expected_rows: Some(6),
            expected_total: Some("1416.20".into()),
        }
    }

    pub(in crate::resources) const ORDERS: &str = "order_id,region,ordered_on,quantity,amount,note\r\n\
        A-1,North,2026-11-02,2,\"1,200.50\",first\r\n\
        A-2,South,2026-11-03,1,19.99,\r\n\
        A-2,South,2026-11-03,1,19.99,\r\n\
        A-3,North,2026-11-04,3,0.105,\"=HYPERLINK(\"\"http://x.test\"\")\"\r\n\
        A-4,=cmd|' /C calc'!A0,2026-11-05,1,100.00,\r\n\
        A-5,South,2026-11-06,5,95.555,\r\n\
        A-6,East,2026-11-07,1,0.05,\r\n";

    pub(in crate::resources) const LIMITS: Limits = Limits {
        max_input_bytes: 5_242_880,
        max_rows: 10_000,
        max_output_bytes: 5_242_880,
        timeout_seconds: 60,
    };

    #[test]
    fn decimals_are_exact_and_rounded_half_away_from_zero() {
        assert_eq!(scaled("1,200.50", false), Some(1_200_500_000));
        assert_eq!(scaled(" -0.105 ", false), Some(-105_000));
        assert_eq!(scaled("1.2345678", false), None);
        assert_eq!(scaled("1e3", false), None);
        assert_eq!(scaled("3", true), Some(3_000_000));
        assert_eq!(scaled("3.5", true), None);
        assert_eq!(decimal(105_000, 2), "0.11");
        assert_eq!(decimal(-105_000, 2), "-0.11");
        assert_eq!(decimal(95_555_000, 2), "95.56");
        assert_eq!(decimal(1_200_500_000, 0), "1201");
        assert_eq!(decimal(-4_000, 2), "0.00");
    }

    #[test]
    fn csv_records_follow_rfc_4180() {
        let r = records("a,b\r\n\"x, y\",\"say \"\"hi\"\"\"\n\nz,\n", 10).unwrap();
        assert_eq!(r, vec![vec!["a", "b"], vec!["x, y", "say \"hi\""], vec!["z", ""]]);
        assert_eq!(records("a\n\"b\n", 10).unwrap_err().reason, "invalid_table");
        assert_eq!(records("h\n1\n2\n3\n", 1).unwrap_err().reason, "exceeds_limits");
    }

    #[test]
    fn refuses_archives_macros_and_binary() {
        assert_eq!(screen(b"PK\x03\x04....xl/vbaProject.bin").unwrap_err().reason, "macro_bearing");
        assert_eq!(screen(b"PK\x03\x04....xl/workbook.xml").unwrap_err().reason, "unsupported_input");
        assert_eq!(
            screen(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0]).unwrap_err().reason,
            "macro_bearing"
        );
        assert_eq!(screen(&[0xff, 0xfe, 0]).unwrap_err().reason, "invalid_encoding");
    }

    #[test]
    fn produces_a_deterministic_workbook_with_reconciled_groups() {
        let spec = orders_spec();
        let a = produce(ORDERS.as_bytes(), &spec, &LIMITS).unwrap();
        let b = produce(ORDERS.as_bytes(), &spec, &LIMITS).unwrap();
        assert_eq!(a.workbook, b.workbook, "same input, same bytes");
        assert!(a.workbook.starts_with(b"PK\x03\x04"));
        assert_eq!((a.rows_in, a.duplicates_removed, a.rows_out), (7, 1, 6));
        let groups: Vec<(String, String, u64)> = a
            .groups
            .iter()
            .map(|g| (g.name.clone(), decimal(g.total, 2), g.rows))
            .collect();
        assert_eq!(
            groups,
            vec![
                ("=cmd|' /C calc'!A0".into(), "100.00".into(), 1),
                ("East".into(), "0.05".into(), 1),
                ("North".into(), "1200.61".into(), 2),
                ("South".into(), "115.55".into(), 2),
            ]
        );
        assert_eq!(decimal(a.total, 2), "1416.20");
        let csv = String::from_utf8(a.csv.unwrap()).unwrap();
        assert!(csv.starts_with("region,Total amount,Rows\r\n'=cmd|' /C calc'!A0,100.00,1\r\n"));
        assert!(csv.ends_with("Total,1416.20,6\r\n"));
        assert!(a.csv_loss.contains(&"formula_like_text_escaped"));
        assert!(a.csv_loss.contains(&"chart_dropped"));
    }

    /// Writes the sample workbook for an independent reader (`AICOS_XLSX_SAMPLE=<path>`).
    #[test]
    #[ignore = "writes a file for manual qualification"]
    fn write_sample_for_an_independent_reader() {
        let path = std::env::var("AICOS_XLSX_SAMPLE").expect("AICOS_XLSX_SAMPLE");
        let p = produce(ORDERS.as_bytes(), &orders_spec(), &LIMITS).unwrap();
        std::fs::write(path, p.workbook).unwrap();
    }

    #[test]
    fn refuses_values_that_do_not_parse_and_inputs_over_limits() {
        let spec = orders_spec();
        let bad = "order_id,region,ordered_on,quantity,amount\nA,North,2026-13-01,1,1\n";
        assert_eq!(produce(bad.as_bytes(), &spec, &LIMITS).unwrap_err().reason, "invalid_value");
        let missing = "order_id,region,ordered_on,quantity\nA,North,2026-11-01,1\n";
        assert_eq!(produce(missing.as_bytes(), &spec, &LIMITS).unwrap_err().reason, "missing_column");
        let small = Limits { max_input_bytes: 10, ..LIMITS };
        assert_eq!(produce(ORDERS.as_bytes(), &spec, &small).unwrap_err().reason, "exceeds_limits");
        let tiny = Limits { max_output_bytes: 100, ..LIMITS };
        assert_eq!(produce(ORDERS.as_bytes(), &spec, &tiny).unwrap_err().reason, "exceeds_limits");
    }
}
