//! The math viewer (`math-v1`): a qualified subset of TeX math into a whitelisted MathML tree.
//!
//! Supported: letters, numbers and operators; `^`/`_` scripts; groups; `\frac`, `\dfrac`,
//! `\tfrac`, `\binom`, `\sqrt[n]{}`; Greek letters, relations, arrows and common symbols; big
//! operators with limits; named functions; `\left…\right` delimiters; accents; `\text`-style
//! text; `\mathbf`-style alphabets (as Unicode mathematical letters); spacing; and the matrix,
//! cases and aligned environments. There is no macro definition or expansion, so nothing can
//! grow; anything that reaches outside the formula (`\href`, `\url`, `\includegraphics`, HTML
//! extensions, `\def`, `\newcommand`, `\input`, `\require`…) is refused as `command_not_qualified`.
//!
//! Output nodes are `{"t":tag,"c":text?,"a":{attr:value}?,"k":[children]?}` with `t` from
//! `TAGS` and attributes from `ATTRS`; the browser maps them to MathML elements one to one.
use super::{Rendered, clip, fallback};
use serde_json::{Value, json};

pub(in crate::resources) const BUILD: &str = "aicos-viewer-math@2026.12.1";
pub(in crate::resources) const PROFILE: &str = "math-v1";

/// One formula: characters, nesting depth, output nodes, table rows and columns.
const CHARS_MAX: usize = 4_000;
const DEPTH_MAX: usize = 24;
const NODES_MAX: usize = 2_000;
const ROWS_MAX: usize = 50;
const COLS_MAX: usize = 20;
const TEXT_MAX: usize = 200;

/// The MathML elements a model may name (the browser refuses anything else).
/// The client's whitelist (`MATH_TAGS` in the contracts) must equal this one.
#[cfg(test)]
const TAGS: &[&str] = &[
    "math",
    "mrow",
    "mi",
    "mn",
    "mo",
    "mtext",
    "mspace",
    "msup",
    "msub",
    "msubsup",
    "munder",
    "mover",
    "munderover",
    "mfrac",
    "msqrt",
    "mroot",
    "mtable",
    "mtr",
    "mtd",
];
/// The attributes a model may set.
#[cfg(test)]
const ATTRS: &[&str] = &[
    "display",
    "mathvariant",
    "stretchy",
    "width",
    "linethickness",
    "accent",
    "columnalign",
];

pub(super) fn bounds() -> Value {
    json!({"formulaChars":CHARS_MAX,"depth":DEPTH_MAX,"nodes":NODES_MAX,"rows":ROWS_MAX,
        "columns":COLS_MAX})
}

#[derive(Clone, PartialEq)]
#[cfg_attr(test, derive(Debug))]
enum Tok {
    Cmd(String),
    Open,
    Close,
    Sup,
    Sub,
    Amp,
    Row,
    Space,
    Char(char),
}

fn lex(s: &str) -> Vec<Tok> {
    let mut out = Vec::new();
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        out.push(match c {
            '\\' => match it.peek().copied() {
                Some('\\') => {
                    it.next();
                    Tok::Row
                }
                Some(n) if n.is_ascii_alphabetic() => {
                    let mut name = String::new();
                    while let Some(&n) = it.peek().filter(|n| n.is_ascii_alphabetic()) {
                        name.push(n);
                        it.next();
                    }
                    if it.peek() == Some(&'*') {
                        name.push('*');
                        it.next();
                    }
                    Tok::Cmd(name)
                }
                Some(n) => {
                    it.next();
                    Tok::Cmd(n.to_string())
                }
                None => Tok::Char('\\'),
            },
            '{' => Tok::Open,
            '}' => Tok::Close,
            '^' => Tok::Sup,
            '_' => Tok::Sub,
            '&' => Tok::Amp,
            '%' => {
                // A TeX comment runs to the end of the line.
                for n in it.by_ref() {
                    if n == '\n' {
                        break;
                    }
                }
                Tok::Space
            }
            c if c.is_whitespace() => Tok::Space,
            c => Tok::Char(c),
        });
    }
    out
}

struct Fail(&'static str, Option<String>);

fn syntax(detail: &str) -> Fail {
    Fail("invalid_syntax", Some(detail.to_owned()))
}

/// What ended a row.
#[derive(PartialEq)]
#[cfg_attr(test, derive(Debug))]
enum End {
    Eof,
    Close,
    Right(String),
    Env(String),
    Amp,
    Row,
    Bracket,
}

struct P {
    toks: Vec<Tok>,
    at: usize,
    depth: usize,
    nodes: usize,
    /// Open `\sqrt[…]` indices: inside one, `]` ends the row.
    bracket: usize,
}

fn leaf(t: &str, c: impl Into<String>) -> Value {
    json!({"t":t,"c":c.into()})
}
fn node(t: &str, k: Vec<Value>) -> Value {
    json!({"t":t,"k":k})
}
fn with(mut v: Value, k: &str, val: &str) -> Value {
    if v.get("a").is_none() {
        v["a"] = json!({});
    }
    v["a"][k] = json!(val);
    v
}
fn mrow(mut k: Vec<Value>) -> Value {
    if k.len() == 1 {
        k.pop().expect("one")
    } else {
        node("mrow", k)
    }
}

const GREEK: &[(&str, char)] = &[
    ("alpha", 'α'),
    ("beta", 'β'),
    ("gamma", 'γ'),
    ("delta", 'δ'),
    ("epsilon", 'ϵ'),
    ("varepsilon", 'ε'),
    ("zeta", 'ζ'),
    ("eta", 'η'),
    ("theta", 'θ'),
    ("vartheta", 'ϑ'),
    ("iota", 'ι'),
    ("kappa", 'κ'),
    ("lambda", 'λ'),
    ("mu", 'μ'),
    ("nu", 'ν'),
    ("xi", 'ξ'),
    ("pi", 'π'),
    ("varpi", 'ϖ'),
    ("rho", 'ρ'),
    ("varrho", 'ϱ'),
    ("sigma", 'σ'),
    ("varsigma", 'ς'),
    ("tau", 'τ'),
    ("upsilon", 'υ'),
    ("phi", 'ϕ'),
    ("varphi", 'φ'),
    ("chi", 'χ'),
    ("psi", 'ψ'),
    ("omega", 'ω'),
    ("Gamma", 'Γ'),
    ("Delta", 'Δ'),
    ("Theta", 'Θ'),
    ("Lambda", 'Λ'),
    ("Xi", 'Ξ'),
    ("Pi", 'Π'),
    ("Sigma", 'Σ'),
    ("Upsilon", 'Υ'),
    ("Phi", 'Φ'),
    ("Psi", 'Ψ'),
    ("Omega", 'Ω'),
    ("ell", 'ℓ'),
    ("hbar", 'ℏ'),
    ("Re", 'ℜ'),
    ("Im", 'ℑ'),
    ("aleph", 'ℵ'),
];
const SYMBOLS: &[(&str, &str)] = &[
    ("pm", "±"),
    ("mp", "∓"),
    ("times", "×"),
    ("div", "÷"),
    ("cdot", "⋅"),
    ("ast", "∗"),
    ("star", "⋆"),
    ("circ", "∘"),
    ("bullet", "∙"),
    ("leq", "≤"),
    ("le", "≤"),
    ("geq", "≥"),
    ("ge", "≥"),
    ("neq", "≠"),
    ("ne", "≠"),
    ("approx", "≈"),
    ("equiv", "≡"),
    ("sim", "∼"),
    ("simeq", "≃"),
    ("cong", "≅"),
    ("propto", "∝"),
    ("ll", "≪"),
    ("gg", "≫"),
    ("subset", "⊂"),
    ("supset", "⊃"),
    ("subseteq", "⊆"),
    ("supseteq", "⊇"),
    ("in", "∈"),
    ("notin", "∉"),
    ("ni", "∋"),
    ("cup", "∪"),
    ("cap", "∩"),
    ("setminus", "∖"),
    ("wedge", "∧"),
    ("vee", "∨"),
    ("land", "∧"),
    ("lor", "∨"),
    ("neg", "¬"),
    ("lnot", "¬"),
    ("forall", "∀"),
    ("exists", "∃"),
    ("nexists", "∄"),
    ("to", "→"),
    ("rightarrow", "→"),
    ("leftarrow", "←"),
    ("gets", "←"),
    ("Rightarrow", "⇒"),
    ("Leftarrow", "⇐"),
    ("leftrightarrow", "↔"),
    ("Leftrightarrow", "⇔"),
    ("implies", "⟹"),
    ("iff", "⟺"),
    ("mapsto", "↦"),
    ("uparrow", "↑"),
    ("downarrow", "↓"),
    ("partial", "∂"),
    ("nabla", "∇"),
    ("infty", "∞"),
    ("emptyset", "∅"),
    ("varnothing", "∅"),
    ("ldots", "…"),
    ("dots", "…"),
    ("cdots", "⋯"),
    ("vdots", "⋮"),
    ("ddots", "⋱"),
    ("prime", "′"),
    ("angle", "∠"),
    ("perp", "⊥"),
    ("parallel", "∥"),
    ("mid", "∣"),
    ("triangle", "△"),
    ("oplus", "⊕"),
    ("otimes", "⊗"),
    ("langle", "⟨"),
    ("rangle", "⟩"),
    ("lfloor", "⌊"),
    ("rfloor", "⌋"),
    ("lceil", "⌈"),
    ("rceil", "⌉"),
    ("vert", "|"),
    ("lvert", "|"),
    ("rvert", "|"),
    ("Vert", "‖"),
    ("lVert", "‖"),
    ("rVert", "‖"),
    ("{", "{"),
    ("}", "}"),
    ("|", "‖"),
    ("%", "%"),
    ("$", "$"),
    ("&", "&"),
    ("#", "#"),
    ("_", "_"),
];
const LARGE: &[(&str, &str)] = &[
    ("sum", "∑"),
    ("prod", "∏"),
    ("coprod", "∐"),
    ("int", "∫"),
    ("iint", "∬"),
    ("iiint", "∭"),
    ("oint", "∮"),
    ("bigcup", "⋃"),
    ("bigcap", "⋂"),
    ("bigoplus", "⨁"),
    ("bigotimes", "⨂"),
    ("bigvee", "⋁"),
    ("bigwedge", "⋀"),
];
const FUNCTIONS: &[&str] = &[
    "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
    "log", "ln", "exp", "det", "dim", "ker", "deg", "gcd", "arg", "lg", "Pr",
];
const LIMIT_FUNCTIONS: &[&str] = &["lim", "limsup", "liminf", "max", "min", "sup", "inf"];
const ACCENTS: &[(&str, &str, bool)] = &[
    ("hat", "^", true),
    ("widehat", "^", true),
    ("bar", "¯", true),
    ("overline", "‾", true),
    ("vec", "→", true),
    ("dot", "˙", true),
    ("ddot", "¨", true),
    ("tilde", "~", true),
    ("widetilde", "~", true),
    ("overbrace", "⏞", true),
    ("underline", "_", false),
    ("underbrace", "⏟", false),
];
const SPACES: &[(&str, &str)] = &[
    (",", "0.1667em"),
    (":", "0.2222em"),
    (">", "0.2222em"),
    (";", "0.2778em"),
    (" ", "0.25em"),
    ("quad", "1em"),
    ("qquad", "2em"),
];
/// Commands that would reach outside the formula: never qualified.
const REFUSED: &[&str] = &[
    "href",
    "url",
    "includegraphics",
    "def",
    "gdef",
    "edef",
    "xdef",
    "newcommand",
    "renewcommand",
    "providecommand",
    "newenvironment",
    "let",
    "input",
    "include",
    "require",
    "class",
    "cssId",
    "style",
    "html",
    "htmlClass",
    "htmlId",
    "htmlStyle",
    "htmlData",
    "unicode",
    "char",
    "csname",
];
const VARIANTS: &[(&str, &str)] = &[
    ("mathbf", "bold"),
    ("boldsymbol", "bold"),
    ("mathit", "italic"),
    ("mathbb", "double-struck"),
    ("mathcal", "script"),
    ("mathscr", "script"),
    ("mathfrak", "fraktur"),
    ("mathsf", "sans-serif"),
    ("mathtt", "monospace"),
    ("mathrm", "normal"),
];
const TEXT_CMDS: &[&str] = &["text", "textrm", "textit", "textbf", "mbox", "operatorname"];
const ENVS: &[&str] = &[
    "matrix",
    "pmatrix",
    "bmatrix",
    "Bmatrix",
    "vmatrix",
    "Vmatrix",
    "cases",
    "aligned",
    "gathered",
    "align",
    "align*",
    "equation",
    "equation*",
    "split",
];
const IGNORED: &[&str] = &[
    "displaystyle",
    "textstyle",
    "scriptstyle",
    "limits",
    "nolimits",
    "!",
    "big",
    "Big",
    "bigg",
    "Bigg",
    "nonumber",
    "notag",
];

/// A letter or digit in one of the mathematical alphabets (Unicode Mathematical Alphanumeric
/// Symbols), so the alphabet shows without fonts or styles.
#[allow(clippy::type_complexity)]
fn styled(c: char, variant: &str) -> char {
    let exception = |table: &[(char, u32)]| table.iter().find(|(x, _)| *x == c).map(|(_, u)| *u);
    let (upper, lower, digit, ex): (u32, Option<u32>, Option<u32>, &[(char, u32)]) = match variant {
        "bold" => (0x1D400, Some(0x1D41A), Some(0x1D7CE), &[]),
        "italic" => (0x1D434, Some(0x1D44E), None, &[('h', 0x210E)]),
        "double-struck" => (
            0x1D538,
            Some(0x1D552),
            Some(0x1D7D8),
            &[
                ('C', 0x2102),
                ('H', 0x210D),
                ('N', 0x2115),
                ('P', 0x2119),
                ('Q', 0x211A),
                ('R', 0x211D),
                ('Z', 0x2124),
            ],
        ),
        "script" => (
            0x1D49C,
            Some(0x1D4B6),
            None,
            &[
                ('B', 0x212C),
                ('E', 0x2130),
                ('F', 0x2131),
                ('H', 0x210B),
                ('I', 0x2110),
                ('L', 0x2112),
                ('M', 0x2133),
                ('R', 0x211B),
                ('e', 0x212F),
                ('g', 0x210A),
                ('o', 0x2134),
            ],
        ),
        "fraktur" => (
            0x1D504,
            Some(0x1D51E),
            None,
            &[
                ('C', 0x212D),
                ('H', 0x210C),
                ('I', 0x2111),
                ('R', 0x211C),
                ('Z', 0x2128),
            ],
        ),
        "sans-serif" => (0x1D5A0, Some(0x1D5BA), Some(0x1D7E2), &[]),
        "monospace" => (0x1D670, Some(0x1D68A), Some(0x1D7F6), &[]),
        _ => return c,
    };
    let code = if let Some(u) = exception(ex) {
        Some(u)
    } else if c.is_ascii_uppercase() {
        Some(upper + (c as u32 - 'A' as u32))
    } else if c.is_ascii_lowercase() {
        lower.map(|l| l + (c as u32 - 'a' as u32))
    } else if c.is_ascii_digit() {
        digit.map(|d| d + (c as u32 - '0' as u32))
    } else {
        None
    };
    code.and_then(char::from_u32).unwrap_or(c)
}

/// Apply an alphabet to every identifier and number below `v`.
fn variant(v: &mut Value, var: &str) {
    match v["t"].as_str() {
        Some("mi" | "mn") => {
            if var == "normal" {
                if v["t"] == "mi" {
                    *v = with(v.take(), "mathvariant", "normal");
                }
            } else if let Some(c) = v["c"].as_str() {
                let s: String = c.chars().map(|ch| styled(ch, var)).collect();
                v["c"] = json!(s);
                if v["t"] == "mi" && s.chars().count() == 1 {
                    // A styled letter is its own glyph: no further italic.
                    *v = with(v.take(), "mathvariant", "normal");
                }
            }
        }
        _ => {
            if let Some(k) = v.get_mut("k").and_then(Value::as_array_mut) {
                for c in k {
                    variant(c, var);
                }
            }
        }
    }
}

impl P {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.at)
    }
    fn skip_space(&mut self) {
        while self.peek() == Some(&Tok::Space) {
            self.at += 1;
        }
    }
    fn count(&mut self, n: usize) -> Result<(), Fail> {
        self.nodes += n;
        if self.nodes > NODES_MAX {
            return Err(Fail("exceeds_limits", Some("nodes".into())));
        }
        Ok(())
    }
    fn enter(&mut self) -> Result<(), Fail> {
        self.depth += 1;
        if self.depth > DEPTH_MAX {
            return Err(Fail("exceeds_limits", Some("depth".into())));
        }
        Ok(())
    }

    /// A row up to a terminator.
    fn row(&mut self) -> Result<(Vec<Value>, End), Fail> {
        self.enter()?;
        let mut out: Vec<Value> = Vec::new();
        let mut large: Vec<bool> = Vec::new();
        let end = loop {
            let Some(t) = self.peek().cloned() else {
                break End::Eof;
            };
            self.at += 1;
            match t {
                Tok::Space => {}
                Tok::Close => break End::Close,
                Tok::Amp => break End::Amp,
                Tok::Row => break End::Row,
                Tok::Char(']') if self.in_bracket() => break End::Bracket,
                Tok::Cmd(c) if c == "right" => break End::Right(self.delimiter()?),
                Tok::Cmd(c) if c == "end" => break End::Env(self.env_name()?),
                Tok::Sup | Tok::Sub => {
                    let base = out.pop().unwrap_or_else(|| node("mrow", vec![]));
                    let is_large = large.pop().unwrap_or(false);
                    let first = t == Tok::Sup;
                    let a = self.arg()?;
                    self.skip_space();
                    let other = match self.peek() {
                        Some(Tok::Sub) if first => Some(false),
                        Some(Tok::Sup) if !first => Some(true),
                        _ => None,
                    };
                    let b = if other.is_some() {
                        self.at += 1;
                        Some(self.arg()?)
                    } else {
                        None
                    };
                    let (sub, sup) = if first { (b, Some(a)) } else { (Some(a), b) };
                    self.count(1)?;
                    out.push(match (sub, sup, is_large) {
                        (Some(s), Some(p), true) => node("munderover", vec![base, s, p]),
                        (Some(s), Some(p), false) => node("msubsup", vec![base, s, p]),
                        (Some(s), None, true) => node("munder", vec![base, s]),
                        (Some(s), None, false) => node("msub", vec![base, s]),
                        (None, Some(p), true) => node("mover", vec![base, p]),
                        (None, Some(p), false) => node("msup", vec![base, p]),
                        (None, None, _) => base,
                    });
                    large.push(false);
                }
                t => {
                    let (v, l) = self.atom(t)?;
                    if let Some(v) = v {
                        out.push(v);
                        large.push(l);
                    }
                }
            }
        };
        self.depth -= 1;
        Ok((out, end))
    }

    /// Whether an optional `[...]` argument is being read (only `\sqrt[n]` opens one).
    fn in_bracket(&self) -> bool {
        self.bracket > 0
    }

    /// One argument: a group, or the next single token.
    fn arg(&mut self) -> Result<Value, Fail> {
        self.skip_space();
        let Some(t) = self.peek().cloned() else {
            return Err(syntax("missing argument"));
        };
        self.at += 1;
        match t {
            Tok::Open => self.group(),
            Tok::Close | Tok::Amp | Tok::Row | Tok::Sup | Tok::Sub => {
                Err(syntax("missing argument"))
            }
            t => match self.atom(t)?.0 {
                Some(v) => Ok(v),
                None => Ok(node("mrow", vec![])),
            },
        }
    }

    /// The rest of a `{…}` group (its `{` was read).
    fn group(&mut self) -> Result<Value, Fail> {
        let (k, end) = self.row()?;
        if end != End::Close {
            return Err(syntax("unbalanced braces"));
        }
        self.count(1)?;
        Ok(mrow(k))
    }

    /// Raw text of a `{…}` argument (for `\text`), braces balanced.
    fn text_arg(&mut self) -> Result<String, Fail> {
        self.skip_space();
        if self.peek() != Some(&Tok::Open) {
            return Err(syntax("\\text needs {…}"));
        }
        self.at += 1;
        let mut depth = 1;
        let mut s = String::new();
        while let Some(t) = self.peek().cloned() {
            self.at += 1;
            match t {
                Tok::Open => {
                    depth += 1;
                    s.push('{');
                }
                Tok::Close => {
                    depth -= 1;
                    if depth == 0 {
                        return Ok(clip(&s, TEXT_MAX).0);
                    }
                    s.push('}');
                }
                Tok::Space => s.push(' '),
                Tok::Char(c) => s.push(c),
                Tok::Sup => s.push('^'),
                Tok::Sub => s.push('_'),
                Tok::Amp => s.push('&'),
                Tok::Row => s.push(' '),
                Tok::Cmd(c) => {
                    if let Some((_, sym)) = SYMBOLS.iter().find(|(n, _)| *n == c) {
                        s.push_str(sym);
                    } else if c.len() == 1 {
                        s.push_str(&c);
                    } else {
                        return Err(Fail("unsupported_command", Some(format!("\\{c}"))));
                    }
                }
            }
        }
        Err(syntax("unbalanced braces"))
    }

    /// The delimiter after `\left` or `\right` (`.` is none).
    fn delimiter(&mut self) -> Result<String, Fail> {
        self.skip_space();
        let Some(t) = self.peek().cloned() else {
            return Err(syntax("missing delimiter"));
        };
        self.at += 1;
        let d = match t {
            Tok::Char('.') => String::new(),
            Tok::Char(c @ ('(' | ')' | '[' | ']' | '|' | '/')) => c.to_string(),
            Tok::Cmd(c) => SYMBOLS
                .iter()
                .find(|(n, _)| *n == c)
                .filter(|(n, _)| {
                    matches!(
                        *n,
                        "{" | "}"
                            | "|"
                            | "langle"
                            | "rangle"
                            | "lfloor"
                            | "rfloor"
                            | "lceil"
                            | "rceil"
                            | "vert"
                            | "lvert"
                            | "rvert"
                            | "Vert"
                            | "lVert"
                            | "rVert"
                    )
                })
                .map(|(_, s)| (*s).to_owned())
                .ok_or_else(|| syntax("unknown delimiter"))?,
            _ => return Err(syntax("unknown delimiter")),
        };
        Ok(d)
    }

    fn env_name(&mut self) -> Result<String, Fail> {
        self.skip_space();
        if self.peek() != Some(&Tok::Open) {
            return Err(syntax("environment name"));
        }
        self.at += 1;
        let mut name = String::new();
        loop {
            match self.peek().cloned() {
                Some(Tok::Char(c)) if c.is_ascii_alphabetic() || c == '*' => name.push(c),
                Some(Tok::Close) => {
                    self.at += 1;
                    break;
                }
                _ => return Err(syntax("environment name")),
            }
            self.at += 1;
            if name.len() > 20 {
                return Err(syntax("environment name"));
            }
        }
        Ok(name)
    }

    fn fence(&mut self, open: &str, close: &str, inner: Vec<Value>) -> Result<Value, Fail> {
        let mut k = Vec::new();
        if !open.is_empty() {
            k.push(with(leaf("mo", open), "stretchy", "true"));
        }
        k.extend(inner);
        if !close.is_empty() {
            k.push(with(leaf("mo", close), "stretchy", "true"));
        }
        self.count(2)?;
        Ok(node("mrow", k))
    }

    /// `\begin{name}` … `\end{name}` (the name was read).
    fn environment(&mut self, name: &str) -> Result<Value, Fail> {
        if !ENVS.contains(&name) {
            return Err(Fail(
                "unsupported_command",
                Some(format!("\\begin{{{name}}}")),
            ));
        }
        let mut rows: Vec<Value> = Vec::new();
        let mut cells: Vec<Value> = Vec::new();
        loop {
            let (k, end) = self.row()?;
            self.count(1)?;
            cells.push(node("mtd", vec![mrow(k)]));
            if cells.len() > COLS_MAX {
                return Err(Fail("exceeds_limits", Some("columns".into())));
            }
            match end {
                End::Amp => continue,
                End::Row | End::Env(_) => {
                    let done = matches!(&end, End::Env(_));
                    if let End::Env(n) = &end
                        && n != name
                    {
                        return Err(syntax("mismatched \\end"));
                    }
                    let blank = cells.len() == 1 && cells[0]["k"][0]["k"] == json!([]);
                    if !(done && blank) {
                        rows.push(node("mtr", std::mem::take(&mut cells)));
                    }
                    cells.clear();
                    if rows.len() > ROWS_MAX {
                        return Err(Fail("exceeds_limits", Some("rows".into())));
                    }
                    if done {
                        break;
                    }
                }
                _ => return Err(syntax("unterminated environment")),
            }
        }
        if matches!(name, "equation" | "equation*") {
            let k: Vec<Value> = rows
                .into_iter()
                .flat_map(|r| r["k"].as_array().cloned().unwrap_or_default())
                .flat_map(|c| c["k"].as_array().cloned().unwrap_or_default())
                .collect();
            return Ok(mrow(k));
        }
        let mut table = node("mtable", rows);
        if matches!(name, "cases" | "aligned" | "align" | "align*" | "split") {
            table = with(table, "columnalign", "left");
        }
        let (o, c) = match name {
            "pmatrix" => ("(", ")"),
            "bmatrix" => ("[", "]"),
            "Bmatrix" => ("{", "}"),
            "vmatrix" => ("|", "|"),
            "Vmatrix" => ("‖", "‖"),
            "cases" => ("{", ""),
            _ => ("", ""),
        };
        if o.is_empty() && c.is_empty() {
            Ok(table)
        } else {
            self.fence(o, c, vec![table])
        }
    }

    /// One atom from token `t` (already consumed), and whether it takes limits above and below.
    fn atom(&mut self, t: Tok) -> Result<(Option<Value>, bool), Fail> {
        self.count(1)?;
        let v = match t {
            Tok::Open => self.group()?,
            Tok::Char(c) if c.is_ascii_digit() || c == '.' => {
                let mut s = c.to_string();
                while let Some(Tok::Char(n)) = self.peek() {
                    let n = *n;
                    if n.is_ascii_digit() || (n == '.' && !s.contains('.')) {
                        s.push(n);
                        self.at += 1;
                    } else {
                        break;
                    }
                }
                if s == "." {
                    leaf("mo", ".")
                } else {
                    leaf("mn", s)
                }
            }
            Tok::Char(c) if c.is_alphabetic() => leaf("mi", c.to_string()),
            Tok::Char('~') => json!({"t":"mspace","a":{"width":"0.25em"}}),
            Tok::Char(c) => leaf(
                "mo",
                match c {
                    '-' => "−".to_owned(),
                    '*' => "∗".to_owned(),
                    '\'' => "′".to_owned(),
                    c => c.to_string(),
                },
            ),
            Tok::Cmd(c) => return self.command(&c),
            Tok::Space | Tok::Close | Tok::Amp | Tok::Row | Tok::Sup | Tok::Sub => {
                return Ok((None, false));
            }
        };
        Ok((Some(v), false))
    }

    fn command(&mut self, c: &str) -> Result<(Option<Value>, bool), Fail> {
        if REFUSED.contains(&c) || c.starts_with("html") {
            return Err(Fail("command_not_qualified", Some(format!("\\{c}"))));
        }
        if IGNORED.contains(&c) {
            return Ok((None, false));
        }
        if let Some((_, g)) = GREEK.iter().find(|(n, _)| *n == c) {
            let mut v = leaf("mi", g.to_string());
            if g.is_uppercase() {
                v = with(v, "mathvariant", "normal");
            }
            return Ok((Some(v), false));
        }
        if let Some((_, s)) = SYMBOLS.iter().find(|(n, _)| *n == c) {
            return Ok((Some(leaf("mo", *s)), false));
        }
        if let Some((_, s)) = LARGE.iter().find(|(n, _)| *n == c) {
            let integral = c.contains("int");
            return Ok((Some(leaf("mo", *s)), !integral));
        }
        if FUNCTIONS.contains(&c) {
            return Ok((Some(with(leaf("mi", c), "mathvariant", "normal")), false));
        }
        if LIMIT_FUNCTIONS.contains(&c) {
            let name = match c {
                "limsup" => "lim sup",
                "liminf" => "lim inf",
                c => c,
            };
            return Ok((Some(with(leaf("mi", name), "mathvariant", "normal")), true));
        }
        if let Some((_, w)) = SPACES.iter().find(|(n, _)| *n == c) {
            return Ok((Some(json!({"t":"mspace","a":{"width":*w}})), false));
        }
        if let Some((_, var)) = VARIANTS.iter().find(|(n, _)| *n == c) {
            let mut v = self.arg()?;
            variant(&mut v, var);
            return Ok((Some(v), false));
        }
        if TEXT_CMDS.contains(&c) {
            let s = self.text_arg()?;
            let v = if c == "operatorname" {
                with(leaf("mi", s), "mathvariant", "normal")
            } else {
                leaf("mtext", s)
            };
            return Ok((Some(v), false));
        }
        if let Some((_, mark, over)) = ACCENTS.iter().find(|(n, _, _)| *n == c) {
            let base = self.arg()?;
            self.count(1)?;
            let m = with(
                with(leaf("mo", *mark), "stretchy", "true"),
                "accent",
                "true",
            );
            return Ok((
                Some(node(if *over { "mover" } else { "munder" }, vec![base, m])),
                false,
            ));
        }
        let v = match c {
            "frac" | "dfrac" | "tfrac" | "cfrac" => {
                let a = self.arg()?;
                let b = self.arg()?;
                node("mfrac", vec![a, b])
            }
            "binom" | "dbinom" | "tbinom" => {
                let a = self.arg()?;
                let b = self.arg()?;
                let f = with(node("mfrac", vec![a, b]), "linethickness", "0");
                self.fence("(", ")", vec![f])?
            }
            "sqrt" => {
                self.skip_space();
                if self.peek() == Some(&Tok::Char('[')) {
                    self.at += 1;
                    self.bracket += 1;
                    let (k, end) = self.row()?;
                    self.bracket -= 1;
                    if end != End::Bracket {
                        return Err(syntax("unterminated root index"));
                    }
                    let base = self.arg()?;
                    node("mroot", vec![base, mrow(k)])
                } else {
                    let base = self.arg()?;
                    node("msqrt", vec![base])
                }
            }
            "left" => {
                let open = self.delimiter()?;
                let (k, end) = self.row()?;
                let End::Right(close) = end else {
                    return Err(syntax("\\left without \\right"));
                };
                self.fence(&open, &close, k)?
            }
            "begin" => {
                let name = self.env_name()?;
                self.environment(&name)?
            }
            "right" | "end" => return Err(syntax("unmatched delimiter")),
            _ => return Err(Fail("unsupported_command", Some(format!("\\{c}")))),
        };
        Ok((Some(v), false))
    }
}

/// Parse one formula into `{"display":"block","tree":<math>}`.
pub(super) fn render(source: &str) -> Rendered {
    let src = source.trim();
    if src.is_empty() {
        return fallback("invalid_syntax", Some("empty formula".to_owned()));
    }
    if src.chars().count() > CHARS_MAX {
        return fallback("exceeds_limits", Some("characters".to_owned()));
    }
    let mut p = P {
        toks: lex(src),
        at: 0,
        depth: 0,
        nodes: 0,
        bracket: 0,
    };
    let result = p.row().and_then(|(k, end)| match end {
        End::Eof => Ok(k),
        End::Close => Err(syntax("unbalanced braces")),
        End::Right(_) => Err(syntax("\\right without \\left")),
        End::Env(_) => Err(syntax("\\end without \\begin")),
        End::Amp | End::Row | End::Bracket => Ok(k),
    });
    match result {
        Ok(k) => {
            let tree = json!({"t":"math","a":{"display":"block"},"k":[node("mrow", k)]});
            Rendered::Model {
                model: json!({"kind":"math","display":"block","tree":tree}),
                alt: format!("Formula: {}", clip(src, 300).0),
                fidelity: vec![],
            }
        }
        Err(Fail(reason, detail)) => fallback(reason, detail),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(s: &str) -> Value {
        match render(s) {
            Rendered::Model { model, .. } => model["tree"]["k"][0].clone(),
            Rendered::Fallback { reason, detail } => panic!("{s}: {reason} {detail:?}"),
        }
    }
    fn refused(s: &str) -> (&'static str, Option<String>) {
        match render(s) {
            Rendered::Fallback { reason, detail } => (reason, detail),
            Rendered::Model { .. } => panic!("{s} rendered"),
        }
    }
    /// Every tag and attribute anywhere in a model is on the whitelist.
    fn whitelisted(v: &Value) {
        assert!(TAGS.contains(&v["t"].as_str().unwrap()), "{v}");
        if let Some(a) = v.get("a").and_then(Value::as_object) {
            for k in a.keys() {
                assert!(ATTRS.contains(&k.as_str()), "{k}");
            }
        }
        for c in v["k"].as_array().into_iter().flatten() {
            whitelisted(c);
        }
    }

    #[test]
    fn scripts_fractions_and_roots() {
        let t = tree("x^2 + y_{i,j} = \\frac{a}{b}");
        let k = t["k"].as_array().unwrap();
        assert_eq!(
            k[0],
            json!({"t":"msup","k":[{"t":"mi","c":"x"},{"t":"mn","c":"2"}]})
        );
        assert_eq!(k[1], json!({"t":"mo","c":"+"}));
        assert_eq!(k[2]["t"], "msub");
        assert_eq!(k[4]["t"], "mfrac");
        assert_eq!(tree("\\sqrt{2}")["k"][0]["t"], "msqrt");
        let r = tree("\\sqrt[3]{x}");
        assert_eq!(r["k"][0]["t"], "mroot");
        assert_eq!(r["k"][0]["k"][1], json!({"t":"mn","c":"3"}));
        assert_eq!(tree("3.14")["k"][0], json!({"t":"mn","c":"3.14"}));
        assert_eq!(tree("a-b")["k"][1]["c"], "−");
        whitelisted(&tree("x_1^2"));
    }

    #[test]
    fn big_operators_take_limits_and_integrals_scripts() {
        let s = tree("\\sum_{i=1}^{n} i");
        assert_eq!(s["k"][0]["t"], "munderover");
        assert_eq!(s["k"][0]["k"][0]["c"], "∑");
        assert_eq!(tree("\\int_0^1 f")["k"][0]["t"], "msubsup");
        assert_eq!(tree("\\lim_{x\\to 0} x")["k"][0]["t"], "munder");
        assert_eq!(tree("\\sin x")["k"][0]["a"]["mathvariant"], "normal");
    }

    #[test]
    fn delimiters_environments_text_and_alphabets() {
        // The formula is one row; a fence is its own row inside it.
        let f = &tree("\\left( \\frac{1}{2} \\right]")["k"][0];
        assert_eq!(f["k"][0]["c"], "(");
        assert_eq!(f["k"][2]["c"], "]");
        let m = tree("\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}");
        let table = &m["k"][0]["k"][1];
        assert_eq!(table["t"], "mtable");
        assert_eq!(table["k"].as_array().unwrap().len(), 2);
        assert_eq!(table["k"][1]["k"].as_array().unwrap().len(), 2);
        let c = tree("f(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & \\text{otherwise} \\end{cases}");
        whitelisted(&c);
        assert!(c.to_string().contains("otherwise"));
        assert_eq!(tree("\\mathbb{R}")["k"][0]["c"], "ℝ");
        assert_eq!(tree("\\mathbf{v}")["k"][0]["c"], "𝐯");
        assert_eq!(tree("\\alpha + \\Omega")["k"][2]["c"], "Ω");
        assert_eq!(tree("\\hat{x}")["k"][0]["t"], "mover");
        assert_eq!(
            tree("\\binom{n}{k}")["k"][0]["k"][1]["a"]["linethickness"],
            "0"
        );
        assert_eq!(tree("a \\quad b")["k"][1]["t"], "mspace");
    }

    #[test]
    fn text_is_text_never_markup() {
        let t = tree("\\text{<script>alert(1)</script>}");
        assert_eq!(t["k"][0]["t"], "mtext");
        assert_eq!(t["k"][0]["c"], "<script>alert(1)</script>");
    }

    #[test]
    fn commands_that_reach_outside_are_refused() {
        for (src, cmd) in [
            ("\\href{https://evil.test}{x}", "\\href"),
            ("\\url{https://evil.test}", "\\url"),
            (
                "\\includegraphics{https://evil.test/a.png}",
                "\\includegraphics",
            ),
            ("\\def\\x{\\x\\x} \\x", "\\def"),
            ("\\newcommand{\\a}{b}", "\\newcommand"),
            ("\\htmlClass{x}{y}", "\\htmlClass"),
            ("\\require{cancel}", "\\require"),
        ] {
            assert_eq!(
                refused(src),
                ("command_not_qualified", Some(cmd.to_owned())),
                "{src}"
            );
        }
        assert_eq!(refused("\\foo").0, "unsupported_command");
        assert_eq!(refused("\\begin{tikzpicture}").0, "unsupported_command");
    }

    #[test]
    fn invalid_and_exhausting_input_falls_back() {
        assert_eq!(refused("{x").0, "invalid_syntax");
        assert_eq!(refused("x}").0, "invalid_syntax");
        assert_eq!(refused("\\frac{a}").0, "invalid_syntax");
        assert_eq!(refused("\\left( x").0, "invalid_syntax");
        assert_eq!(refused("x \\right)").0, "invalid_syntax");
        assert_eq!(
            refused("\\begin{matrix} a \\end{pmatrix}").0,
            "invalid_syntax"
        );
        assert_eq!(refused("").0, "invalid_syntax");
        let deep = format!("{}x{}", "{".repeat(100), "}".repeat(100));
        assert_eq!(refused(&deep), ("exceeds_limits", Some("depth".into())));
        let long = "x+".repeat(CHARS_MAX);
        assert_eq!(
            refused(&long),
            ("exceeds_limits", Some("characters".into()))
        );
        let many = "x".repeat(NODES_MAX + 1);
        assert_eq!(refused(&many), ("exceeds_limits", Some("nodes".into())));
        let rows = format!(
            "\\begin{{matrix}}{}\\end{{matrix}}",
            "a\\\\".repeat(ROWS_MAX + 1)
        );
        assert_eq!(refused(&rows), ("exceeds_limits", Some("rows".into())));
    }
}
