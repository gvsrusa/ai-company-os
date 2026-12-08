//! Cowork 23a (ADR-0238): the spreadsheet lane of artifact production.
//!
//! [`producer`] turns one pinned CSV dataset into an editable XLSX workbook (typed data sheet,
//! producer-authored formulas, number formats and a chart) and, when asked, a CSV of the summary
//! with its stated loss. [`validator`] is written separately: it opens the delivered archive with
//! its own bounded reader ([`xlsx`]), recomputes every expected count and total from the pinned
//! source with its own parser and arithmetic, evaluates the admitted formulas over the cells it
//! read and compares them with the values the workbook carries. Neither runs a process, opens a
//! file or reaches the network: the lane is network-denied by construction.
pub(in crate::resources) mod producer;
pub(in crate::resources) mod validator;
pub(in crate::resources) mod xlsx;

/// The producer build recorded with every output (bump on any change to what it writes).
pub(in crate::resources) const PRODUCER_BUILD: &str = "aicos-xlsx-producer@2026.12.1";
/// The validator build recorded with every validation receipt.
pub(in crate::resources) const VALIDATOR_BUILD: &str = "aicos-xlsx-validator@2026.12.1";
/// The writer library the producer links (recorded as provenance; the validator does not use it).
pub(in crate::resources) const WRITER: &str = "rust_xlsxwriter@0.104.0";

pub(in crate::resources) const XLSX_MIME: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
pub(in crate::resources) const CSV_MIME: &str = "text/csv; charset=utf-8";
/// The fixed name of the summary sheet (the data sheet is named by the request).
pub(in crate::resources) const SUMMARY: &str = "Summary";
/// Most groups a summary (and its chart) holds.
pub(in crate::resources) const GROUPS_MAX: usize = 200;
/// Most characters of one text cell.
pub(in crate::resources) const TEXT_CELL_MAX: usize = 1_000;
/// Decimal places kept from the source (finer values are refused, not rounded silently).
pub(in crate::resources) const SOURCE_SCALE: u32 = 6;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) enum Kind {
    Text,
    Number,
    Integer,
    Date,
}

impl Kind {
    pub(in crate::resources) fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "text" => Self::Text,
            "number" => Self::Number,
            "integer" => Self::Integer,
            "date" => Self::Date,
            _ => return None,
        })
    }
    pub(in crate::resources) fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Number => "number",
            Self::Integer => "integer",
            Self::Date => "date",
        }
    }
}

#[derive(Clone, Debug)]
pub(in crate::resources) struct Column {
    pub header: String,
    pub kind: Kind,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) enum ChartKind {
    Column,
    Bar,
    Pie,
}

impl ChartKind {
    pub(in crate::resources) fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "column" => Self::Column,
            "bar" => Self::Bar,
            "pie" => Self::Pie,
            _ => return None,
        })
    }
    pub(in crate::resources) fn name(self) -> &'static str {
        match self {
            Self::Column => "column",
            Self::Bar => "bar",
            Self::Pie => "pie",
        }
    }
}

/// What the person asked for, already validated against the contract (`SpreadsheetSpec`).
#[derive(Clone, Debug)]
pub(in crate::resources) struct Spec {
    pub sheet: String,
    pub columns: Vec<Column>,
    pub dedupe: bool,
    pub group_by: String,
    pub measure: String,
    pub decimals: u32,
    pub chart: Option<(ChartKind, String)>,
    pub csv: bool,
    pub expected_rows: Option<u64>,
    /// A decimal string such as "1234.50".
    pub expected_total: Option<String>,
}

impl Spec {
    pub(in crate::resources) fn group_index(&self) -> usize {
        self.columns
            .iter()
            .position(|c| c.header == self.group_by)
            .unwrap_or(0)
    }
    pub(in crate::resources) fn measure_index(&self) -> usize {
        self.columns
            .iter()
            .position(|c| c.header == self.measure)
            .unwrap_or(0)
    }
}

#[derive(Clone, Copy, Debug)]
pub(in crate::resources) struct Limits {
    pub max_input_bytes: usize,
    pub max_rows: usize,
    pub max_output_bytes: usize,
    pub timeout_seconds: u32,
}

/// The CSV loss stated for the optional summary CSV, in the contract's vocabulary.
pub(in crate::resources) fn csv_loss(spec: &Spec) -> Vec<&'static str> {
    let mut loss = vec!["formulas_as_values", "formatting_dropped", "data_sheet_dropped"];
    if spec.chart.is_some() {
        loss.push("chart_dropped");
    }
    loss
}

/// Excel column letters for a zero-based column index (0 → A, 26 → AA).
pub(in crate::resources) fn letters(mut col: usize) -> String {
    let mut out = Vec::new();
    loop {
        out.push(b'A' + (col % 26) as u8);
        if col < 26 {
            break;
        }
        col = col / 26 - 1;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// The admitted formulas for a summary of `groups` over `rows` data rows, as the producer writes
/// them and the validator expects them (without the leading `=`). Index `i` < `groups` is group
/// `i`'s (total, count); index `groups` is the grand (total, count).
pub(in crate::resources) fn formulas(spec: &Spec, rows: usize, groups: usize) -> Vec<(String, String)> {
    let last = rows + 1;
    let g = letters(spec.group_index());
    let m = letters(spec.measure_index());
    let s = &spec.sheet;
    let d = spec.decimals;
    let mut out: Vec<(String, String)> = (0..groups)
        .map(|i| {
            let r = i + 2;
            (
                format!("ROUND(SUMPRODUCT(({s}!${g}$2:${g}${last}=A{r})*{s}!${m}$2:${m}${last}),{d})"),
                format!("SUMPRODUCT(({s}!${g}$2:${g}${last}=A{r})*1)"),
            )
        })
        .collect();
    out.push((
        format!("ROUND(SUM({s}!${m}$2:${m}${last}),{d})"),
        format!("SUM(C2:C{})", groups + 1),
    ));
    out
}

/// The chart's category and value ranges on the summary sheet.
pub(in crate::resources) fn chart_ranges(groups: usize) -> [String; 2] {
    let last = groups + 1;
    [
        format!("{SUMMARY}!$A$2:$A${last}"),
        format!("{SUMMARY}!$B$2:$B${last}"),
    ]
}

/// The number format of the measure column and of summary totals.
pub(in crate::resources) fn number_format(decimals: u32) -> String {
    if decimals == 0 {
        "#,##0".into()
    } else {
        format!("#,##0.{}", "0".repeat(decimals as usize))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn column_letters() {
        assert_eq!(letters(0), "A");
        assert_eq!(letters(25), "Z");
        assert_eq!(letters(26), "AA");
        assert_eq!(letters(51), "AZ");
        assert_eq!(letters(52), "BA");
        assert_eq!(letters(701), "ZZ");
        assert_eq!(letters(702), "AAA");
    }
}
