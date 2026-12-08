//! The deck producer (ADR-0238 addendum): writes an editable PresentationML package.
//!
//! Every slide's title and bullets are placeholder text, every requested shape is a preset-geometry
//! shape named `!!<key>` (the name Morph pairs objects by) carrying its own text, a chart is a
//! native chart part whose data lives in an embedded workbook, and an image is the pinned input's
//! bytes, unchanged, as a picture with its alternative text. A requested Morph transition is
//! written as PowerPoint writes it (`p159:morph` with a fade fallback for readers without Morph).
//! Nothing is rendered to a picture. The package is deterministic: the same spec and inputs give
//! the same bytes. It opens no file, process or connection.
use super::{DeckIn, SLIDE_CX, SLIDE_CY, SlideIn, image_info};
use std::io::Write as _;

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

pub(in crate::resources) struct Produced {
    pub deck: Vec<u8>,
    pub slides: usize,
    pub objects: usize,
    pub charts: usize,
    pub images: usize,
    pub transitions: usize,
}

const NS_A: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_R: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_P: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS_C: &str = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const NS_MC: &str = "http://schemas.openxmlformats.org/markup-compatibility/2006";
const NS_P159: &str = "http://schemas.microsoft.com/office/powerpoint/2015/09/main";
const DECL: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";

fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&apos;"),
            c => o.push(c),
        }
    }
    o
}

fn emu(pct: u32, of: u64) -> u64 {
    u64::from(pct) * of / 100
}

fn run(text: &str) -> String {
    format!("<a:r><a:rPr lang=\"en-US\" dirty=\"0\"/><a:t>{}</a:t></a:r>", esc(text))
}

fn group_props() -> &'static str {
    "<p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>\
     <p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/>\
     <a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr>"
}

fn placeholder(id: usize, name: &str, ph: &str, xfrm: &str, paras: &str) -> String {
    format!(
        "<p:sp><p:nvSpPr><p:cNvPr id=\"{id}\" name=\"{name}\"/><p:cNvSpPr><a:spLocks noGrp=\"1\"/></p:cNvSpPr>\
         <p:nvPr>{ph}</p:nvPr></p:nvSpPr><p:spPr>{xfrm}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>{paras}</p:txBody></p:sp>"
    )
}

fn xfrm(x: u64, y: u64, cx: u64, cy: u64) -> String {
    format!("<a:xfrm><a:off x=\"{x}\" y=\"{y}\"/><a:ext cx=\"{cx}\" cy=\"{cy}\"/></a:xfrm>")
}

/// The content area under the title, in EMU: (x, y, cx, cy).
const BODY: (u64, u64, u64, u64) = (838_200, 1_825_625, 10_515_600, 4_351_338);
const TITLE: (u64, u64, u64, u64) = (838_200, 365_125, 10_515_600, 1_325_563);

struct Rels {
    items: Vec<(String, &'static str, String)>,
}

impl Rels {
    fn add(&mut self, ty: &'static str, target: String) -> String {
        let id = format!("rId{}", self.items.len() + 1);
        self.items.push((id.clone(), ty, target));
        id
    }
    fn xml(&self) -> String {
        let mut s = format!("{DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">");
        for (id, ty, target) in &self.items {
            s.push_str(&format!("<Relationship Id=\"{id}\" Type=\"{ty}\" Target=\"{target}\"/>"));
        }
        s.push_str("</Relationships>");
        s
    }
}

fn slide_xml(s: &SlideIn, rels: &mut Rels, chart_no: Option<usize>, image: Option<(&str, u32, u32, usize)>) -> (String, usize) {
    let mut tree = String::from(group_props());
    let mut id = 2;
    tree.push_str(&placeholder(
        id,
        "Title",
        "<p:ph type=\"title\"/>",
        "",
        &format!("<a:p>{}</a:p>", run(&s.title)),
    ));
    let mut objects = 1;
    id += 1;
    let media = s.chart.is_some() || image.is_some();
    if !s.bullets.is_empty() {
        let paras: String = s.bullets.iter().map(|b| format!("<a:p>{}</a:p>", run(b))).collect();
        // With a chart or image beside them, the bullets take the left half of the content area.
        let x = if media {
            xfrm(BODY.0, BODY.1, BODY.2 / 2 - 76_200, BODY.3)
        } else {
            String::new()
        };
        tree.push_str(&placeholder(id, "Body", "<p:ph idx=\"1\"/>", &x, &paras));
        objects += 1;
        id += 1;
    }
    let (mx, mw) = if s.bullets.is_empty() {
        (BODY.0, BODY.2)
    } else {
        (BODY.0 + BODY.2 / 2 + 76_200, BODY.2 / 2 - 76_200)
    };
    if let (Some(c), Some(n)) = (&s.chart, chart_no) {
        let rid = rels.add(
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart",
            format!("../charts/chart{n}.xml"),
        );
        tree.push_str(&format!(
            "<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"{id}\" name=\"Chart {n}\" descr=\"{}\"/>\
             <p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>\
             <p:xfrm><a:off x=\"{mx}\" y=\"{}\"/><a:ext cx=\"{mw}\" cy=\"{}\"/></p:xfrm>\
             <a:graphic><a:graphicData uri=\"{NS_C}\"><c:chart xmlns:c=\"{NS_C}\" r:id=\"{rid}\"/></a:graphicData></a:graphic>\
             </p:graphicFrame>",
            esc(&c.title),
            BODY.1,
            BODY.3
        ));
        objects += 1;
        id += 1;
    }
    if let (Some(m), Some((ext, w, h, n))) = (&s.image, image) {
        let rid = rels.add(
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
            format!("../media/image{n}.{ext}"),
        );
        // Fit inside the media box keeping the aspect ratio.
        let (bw, bh) = (mw, BODY.3);
        let (cx, cy) = if u64::from(w) * bh > u64::from(h) * bw {
            (bw, bw * u64::from(h) / u64::from(w))
        } else {
            (bh * u64::from(w) / u64::from(h), bh)
        };
        tree.push_str(&format!(
            "<p:pic><p:nvPicPr><p:cNvPr id=\"{id}\" name=\"Picture {n}\" descr=\"{}\"/>\
             <p:cNvPicPr><a:picLocks noChangeAspect=\"1\"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>\
             <p:blipFill><a:blip r:embed=\"{rid}\"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>\
             <p:spPr>{}<a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></p:spPr></p:pic>",
            esc(&m.alt),
            xfrm(mx, BODY.1, cx.max(1), cy.max(1))
        ));
        objects += 1;
        id += 1;
    }
    for sh in &s.shapes {
        let prst = match sh.kind.as_str() {
            "ellipse" => "ellipse",
            "round_rect" => "roundRect",
            _ => "rect",
        };
        let body = if sh.text.is_empty() {
            "<a:p><a:endParaRPr lang=\"en-US\" dirty=\"0\"/></a:p>".to_owned()
        } else {
            format!("<a:p><a:pPr algn=\"ctr\"/>{}</a:p>", run(&sh.text))
        };
        tree.push_str(&format!(
            "<p:sp><p:nvSpPr><p:cNvPr id=\"{id}\" name=\"!!{}\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>\
             <p:spPr>{}<a:prstGeom prst=\"{prst}\"><a:avLst/></a:prstGeom>\
             <a:solidFill><a:schemeClr val=\"accent1\"/></a:solidFill></p:spPr>\
             <p:txBody><a:bodyPr rtlCol=\"0\" anchor=\"ctr\"/><a:lstStyle/>{body}</p:txBody></p:sp>",
            sh.key,
            xfrm(emu(sh.x, SLIDE_CX), emu(sh.y, SLIDE_CY), emu(sh.w, SLIDE_CX), emu(sh.h, SLIDE_CY)),
        ));
        objects += 1;
        id += 1;
    }
    let transition = if s.transition.as_deref() == Some("morph") {
        format!(
            "<mc:AlternateContent xmlns:mc=\"{NS_MC}\"><mc:Choice xmlns:p159=\"{NS_P159}\" Requires=\"p159\">\
             <p:transition spd=\"slow\"><p159:morph option=\"byObject\"/></p:transition></mc:Choice>\
             <mc:Fallback><p:transition spd=\"slow\"><p:fade/></p:transition></mc:Fallback></mc:AlternateContent>"
        )
    } else {
        String::new()
    };
    let xml = format!(
        "{DECL}<p:sld xmlns:a=\"{NS_A}\" xmlns:r=\"{NS_R}\" xmlns:p=\"{NS_P}\"><p:cSld name=\"{}\"><p:spTree>{tree}</p:spTree></p:cSld>\
         <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>{transition}</p:sld>",
        s.key
    );
    (xml, objects)
}

fn chart_xml(c: &super::ChartIn) -> String {
    let n = c.categories.len();
    let last = n + 1;
    let cats: String = c
        .categories
        .iter()
        .enumerate()
        .map(|(i, v)| format!("<c:pt idx=\"{i}\"><c:v>{}</c:v></c:pt>", esc(v)))
        .collect();
    let vals: String = c
        .values
        .iter()
        .enumerate()
        .map(|(i, v)| format!("<c:pt idx=\"{i}\"><c:v>{v}</c:v></c:pt>"))
        .collect();
    let ser = format!(
        "<c:ser><c:idx val=\"0\"/><c:order val=\"0\"/><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val=\"1\"/>\
         <c:pt idx=\"0\"><c:v>{title}</c:v></c:pt></c:strCache></c:strRef></c:tx>\
         <c:cat><c:strRef><c:f>Sheet1!$A$2:$A${last}</c:f><c:strCache><c:ptCount val=\"{n}\"/>{cats}</c:strCache></c:strRef></c:cat>\
         <c:val><c:numRef><c:f>Sheet1!$B$2:$B${last}</c:f><c:numCache><c:formatCode>General</c:formatCode>\
         <c:ptCount val=\"{n}\"/>{vals}</c:numCache></c:numRef></c:val></c:ser>",
        title = esc(&c.title)
    );
    let plot = match c.kind.as_str() {
        "pie" => format!("<c:pieChart><c:varyColors val=\"1\"/>{ser}<c:firstSliceAng val=\"0\"/></c:pieChart>"),
        kind => format!(
            "<c:barChart><c:barDir val=\"{}\"/><c:grouping val=\"clustered\"/><c:varyColors val=\"0\"/>{ser}\
             <c:gapWidth val=\"150\"/><c:axId val=\"500000001\"/><c:axId val=\"500000002\"/></c:barChart>\
             <c:catAx><c:axId val=\"500000001\"/><c:scaling><c:orientation val=\"minMax\"/></c:scaling><c:delete val=\"0\"/>\
             <c:axPos val=\"{}\"/><c:crossAx val=\"500000002\"/></c:catAx>\
             <c:valAx><c:axId val=\"500000002\"/><c:scaling><c:orientation val=\"minMax\"/></c:scaling><c:delete val=\"0\"/>\
             <c:axPos val=\"{}\"/><c:majorGridlines/><c:crossAx val=\"500000001\"/></c:valAx>",
            if kind == "bar" { "bar" } else { "col" },
            if kind == "bar" { "l" } else { "b" },
            if kind == "bar" { "b" } else { "l" },
        ),
    };
    format!(
        "{DECL}<c:chartSpace xmlns:c=\"{NS_C}\" xmlns:a=\"{NS_A}\" xmlns:r=\"{NS_R}\">\
         <c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p>{}</a:p></c:rich></c:tx><c:overlay val=\"0\"/></c:title>\
         <c:autoTitleDeleted val=\"0\"/><c:plotArea><c:layout/>{plot}</c:plotArea><c:plotVisOnly val=\"1\"/></c:chart>\
         <c:externalData r:id=\"rId1\"><c:autoUpdate val=\"0\"/></c:externalData></c:chartSpace>",
        run(&c.title)
    )
}

/// The chart's data as an editable workbook (what PowerPoint opens under "Edit Data").
fn chart_workbook(c: &super::ChartIn) -> Result<Vec<u8>, rust_xlsxwriter::XlsxError> {
    use rust_xlsxwriter::{DocProperties, ExcelDateTime, Workbook};
    let mut book = Workbook::new();
    book.set_properties(&DocProperties::new().set_creation_datetime(&ExcelDateTime::from_ymd(2026, 1, 1)?));
    let sheet = book.add_worksheet();
    sheet.set_name("Sheet1")?;
    sheet.write_string(0, 1, c.title.as_str())?;
    for (i, (cat, v)) in c.categories.iter().zip(&c.values).enumerate() {
        let r = (i + 1) as u32;
        sheet.write_string(r, 0, cat.as_str())?;
        sheet.write_number(r, 1, v.parse::<f64>().unwrap_or(0.0))?;
    }
    book.save_to_buffer()
}

const THEME: &str = concat!(
    "<a:theme xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" name=\"AI Company OS\"><a:themeElements>",
    "<a:clrScheme name=\"AI Company OS\"><a:dk1><a:srgbClr val=\"1F2328\"/></a:dk1><a:lt1><a:srgbClr val=\"FFFFFF\"/></a:lt1>",
    "<a:dk2><a:srgbClr val=\"2B3036\"/></a:dk2><a:lt2><a:srgbClr val=\"F3F4F6\"/></a:lt2>",
    "<a:accent1><a:srgbClr val=\"2F5DA8\"/></a:accent1><a:accent2><a:srgbClr val=\"3E7C59\"/></a:accent2>",
    "<a:accent3><a:srgbClr val=\"A8662F\"/></a:accent3><a:accent4><a:srgbClr val=\"6B4FA8\"/></a:accent4>",
    "<a:accent5><a:srgbClr val=\"2F8CA8\"/></a:accent5><a:accent6><a:srgbClr val=\"A82F4F\"/></a:accent6>",
    "<a:hlink><a:srgbClr val=\"2F5DA8\"/></a:hlink><a:folHlink><a:srgbClr val=\"6B4FA8\"/></a:folHlink></a:clrScheme>",
    "<a:fontScheme name=\"AI Company OS\"><a:majorFont><a:latin typeface=\"Calibri\"/><a:ea typeface=\"\"/><a:cs typeface=\"\"/></a:majorFont>",
    "<a:minorFont><a:latin typeface=\"Calibri\"/><a:ea typeface=\"\"/><a:cs typeface=\"\"/></a:minorFont></a:fontScheme>",
    "<a:fmtScheme name=\"AI Company OS\"><a:fillStyleLst>",
    "<a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill>",
    "<a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:fillStyleLst><a:lnStyleLst>",
    "<a:ln w=\"6350\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:ln>",
    "<a:ln w=\"12700\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:ln>",
    "<a:ln w=\"19050\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:ln></a:lnStyleLst>",
    "<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>",
    "<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst>",
    "<a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill>",
    "<a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>",
    "</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>"
);

fn master_xml() -> String {
    let lvl = |sz: u32, font: &str| {
        format!(
            "<a:lvl1pPr><a:defRPr sz=\"{sz}\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"{font}\"/></a:defRPr></a:lvl1pPr>"
        )
    };
    format!(
        "{DECL}<p:sldMaster xmlns:a=\"{NS_A}\" xmlns:r=\"{NS_R}\" xmlns:p=\"{NS_P}\"><p:cSld>\
         <p:bg><p:bgRef idx=\"1001\"><a:schemeClr val=\"bg1\"/></p:bgRef></p:bg><p:spTree>{}{}{}</p:spTree></p:cSld>\
         <p:clrMap bg1=\"lt1\" tx1=\"dk1\" bg2=\"lt2\" tx2=\"dk2\" accent1=\"accent1\" accent2=\"accent2\" accent3=\"accent3\" \
         accent4=\"accent4\" accent5=\"accent5\" accent6=\"accent6\" hlink=\"hlink\" folHlink=\"folHlink\"/>\
         <p:sldLayoutIdLst><p:sldLayoutId id=\"2147483649\" r:id=\"rId1\"/></p:sldLayoutIdLst>\
         <p:txStyles><p:titleStyle>{}</p:titleStyle><p:bodyStyle>{}</p:bodyStyle><p:otherStyle>{}</p:otherStyle></p:txStyles></p:sldMaster>",
        group_props(),
        placeholder(2, "Title Placeholder", "<p:ph type=\"title\"/>", &xfrm(TITLE.0, TITLE.1, TITLE.2, TITLE.3), "<a:p><a:endParaRPr lang=\"en-US\"/></a:p>"),
        placeholder(3, "Body Placeholder", "<p:ph type=\"body\" idx=\"1\"/>", &xfrm(BODY.0, BODY.1, BODY.2, BODY.3), "<a:p><a:endParaRPr lang=\"en-US\"/></a:p>"),
        lvl(4000, "+mj-lt"),
        lvl(2400, "+mn-lt"),
        lvl(1800, "+mn-lt"),
    )
}

fn layout_xml() -> String {
    format!(
        "{DECL}<p:sldLayout xmlns:a=\"{NS_A}\" xmlns:r=\"{NS_R}\" xmlns:p=\"{NS_P}\" type=\"obj\" preserve=\"1\">\
         <p:cSld name=\"Title and Content\"><p:spTree>{}{}{}</p:spTree></p:cSld>\
         <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>",
        group_props(),
        placeholder(2, "Title 1", "<p:ph type=\"title\"/>", "", "<a:p><a:endParaRPr lang=\"en-US\"/></a:p>"),
        placeholder(3, "Content Placeholder 2", "<p:ph idx=\"1\"/>", "", "<a:p><a:endParaRPr lang=\"en-US\"/></a:p>"),
    )
}

/// Write the deck. `inputs` are the pinned input bytes in order; `input_shas` their digests (as
/// recorded on the job). Refusals: `unsupported_input` (an image that is not PNG/JPEG or is too
/// large), `exceeds_limits` (the package is over `max_output_bytes`), `producer_error`.
pub(in crate::resources) fn produce(
    d: &DeckIn,
    inputs: &[Vec<u8>],
    input_shas: &[String],
    max_output_bytes: usize,
) -> Result<Produced, Refusal> {
    let mut parts: Vec<(String, Vec<u8>)> = Vec::new();
    let mut overrides: Vec<(String, &'static str)> = Vec::new();
    let mut pres_rels = Rels { items: vec![] };
    pres_rels.add(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster",
        "slideMasters/slideMaster1.xml".into(),
    );
    pres_rels.add(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme",
        "theme/theme1.xml".into(),
    );
    for (ty, part) in [("presProps", "presProps.xml"), ("viewProps", "viewProps.xml"), ("tableStyles", "tableStyles.xml")] {
        let t: &'static str = match ty {
            "presProps" => "http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps",
            "viewProps" => "http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps",
            _ => "http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles",
        };
        pres_rels.add(t, part.into());
    }
    let mut slide_ids = String::new();
    let (mut objects, mut charts, mut images, mut transitions) = (0, 0, 0, 0);
    let mut media_ext: Vec<&'static str> = Vec::new();
    for (i, s) in d.slides.iter().enumerate() {
        let n = i + 1;
        let mut rels = Rels { items: vec![] };
        rels.add(
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout",
            "../slideLayouts/slideLayout1.xml".into(),
        );
        let chart_no = if let Some(c) = &s.chart {
            charts += 1;
            let wb = chart_workbook(c).map_err(|e| refuse("producer_error", format!("The chart's workbook could not be written: {e}")))?;
            parts.push((format!("ppt/embeddings/Microsoft_Excel_Worksheet{charts}.xlsx"), wb));
            let mut crels = Rels { items: vec![] };
            crels.add(
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/package",
                format!("../embeddings/Microsoft_Excel_Worksheet{charts}.xlsx"),
            );
            parts.push((format!("ppt/charts/_rels/chart{charts}.xml.rels"), crels.xml().into_bytes()));
            parts.push((format!("ppt/charts/chart{charts}.xml"), chart_xml(c).into_bytes()));
            overrides.push((format!("/ppt/charts/chart{charts}.xml"), "application/vnd.openxmlformats-officedocument.drawingml.chart+xml"));
            Some(charts)
        } else {
            None
        };
        let image = match &s.image {
            None => None,
            Some(m) => {
                let bytes = inputs
                    .get(m.input as usize)
                    .ok_or_else(|| refuse("producer_error", "An image names an input the job does not have."))?;
                let (ext, w, h) = image_info(bytes).map_err(|e| refuse("unsupported_input", e))?;
                images += 1;
                parts.push((format!("ppt/media/image{images}.{ext}"), bytes.clone()));
                if !media_ext.contains(&ext) {
                    media_ext.push(ext);
                }
                Some((ext, w, h, images))
            }
        };
        let (xml, o) = slide_xml(s, &mut rels, chart_no, image);
        objects += o;
        if s.transition.is_some() {
            transitions += 1;
        }
        parts.push((format!("ppt/slides/slide{n}.xml"), xml.into_bytes()));
        parts.push((format!("ppt/slides/_rels/slide{n}.xml.rels"), rels.xml().into_bytes()));
        overrides.push((format!("/ppt/slides/slide{n}.xml"), "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"));
        let rid = pres_rels.add(
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide",
            format!("slides/slide{n}.xml"),
        );
        slide_ids.push_str(&format!("<p:sldId id=\"{}\" r:id=\"{rid}\"/>", 255 + n));
    }
    let presentation = format!(
        "{DECL}<p:presentation xmlns:a=\"{NS_A}\" xmlns:r=\"{NS_R}\" xmlns:p=\"{NS_P}\" saveSubsetFonts=\"1\">\
         <p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId1\"/></p:sldMasterIdLst>\
         <p:sldIdLst>{slide_ids}</p:sldIdLst><p:sldSz cx=\"{SLIDE_CX}\" cy=\"{SLIDE_CY}\"/><p:notesSz cx=\"6858000\" cy=\"9144000\"/>\
         </p:presentation>"
    );
    // Each slide's source pin, by slide key, as custom document properties.
    let mut props = vec![("aicos.profile".to_owned(), d.profile.clone())];
    for s in &d.slides {
        if let Some(i) = s.source {
            let sha = input_shas
                .get(i as usize)
                .ok_or_else(|| refuse("producer_error", "A slide names an input the job does not have."))?;
            props.push((format!("aicos.source.{}", s.key), sha.clone()));
        }
    }
    let custom: String = props
        .iter()
        .enumerate()
        .map(|(i, (k, v))| {
            format!(
                "<property fmtid=\"{{D5CDD505-2E9C-101B-9397-08002B2CF9AE}}\" pid=\"{}\" name=\"{}\"><vt:lpwstr>{}</vt:lpwstr></property>",
                i + 2,
                esc(k),
                esc(v)
            )
        })
        .collect();
    let mut types = format!(
        "{DECL}<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
         <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
         <Default Extension=\"xml\" ContentType=\"application/xml\"/>\
         <Default Extension=\"xlsx\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\"/>"
    );
    for ext in &media_ext {
        types.push_str(&format!("<Default Extension=\"{ext}\" ContentType=\"image/{ext}\"/>"));
    }
    for (part, ct) in [
        ("/ppt/presentation.xml", "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"),
        ("/ppt/slideMasters/slideMaster1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"),
        ("/ppt/slideLayouts/slideLayout1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"),
        ("/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"),
        ("/ppt/presProps.xml", "application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"),
        ("/ppt/viewProps.xml", "application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"),
        ("/ppt/tableStyles.xml", "application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"),
        ("/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"),
        ("/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"),
        ("/docProps/custom.xml", "application/vnd.openxmlformats-officedocument.custom-properties+xml"),
    ] {
        types.push_str(&format!("<Override PartName=\"{part}\" ContentType=\"{ct}\"/>"));
    }
    for (part, ct) in &overrides {
        types.push_str(&format!("<Override PartName=\"{part}\" ContentType=\"{ct}\"/>"));
    }
    types.push_str("</Types>");
    let mut root = Rels { items: vec![] };
    root.add("http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument", "ppt/presentation.xml".into());
    root.add("http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml".into());
    root.add("http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties", "docProps/app.xml".into());
    root.add("http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties", "docProps/custom.xml".into());
    let mut master_rels = Rels { items: vec![] };
    master_rels.add(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout",
        "../slideLayouts/slideLayout1.xml".into(),
    );
    master_rels.add("http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme", "../theme/theme1.xml".into());
    let mut layout_rels = Rels { items: vec![] };
    layout_rels.add(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster",
        "../slideMasters/slideMaster1.xml".into(),
    );
    let mut fixed: Vec<(String, Vec<u8>)> = vec![
        ("[Content_Types].xml".into(), types.into_bytes()),
        ("_rels/.rels".into(), root.xml().into_bytes()),
        (
            "docProps/core.xml".into(),
            format!(
                "{DECL}<cp:coreProperties xmlns:cp=\"http://schemas.openxmlformats.org/package/2006/metadata/core-properties\" \
                 xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:dcterms=\"http://purl.org/dc/terms/\" \
                 xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\"><dc:title>{}</dc:title><dc:creator>AI Company OS</dc:creator>\
                 <dcterms:created xsi:type=\"dcterms:W3CDTF\">2026-01-01T00:00:00Z</dcterms:created></cp:coreProperties>",
                esc(&d.title)
            )
            .into_bytes(),
        ),
        (
            "docProps/app.xml".into(),
            format!(
                "{DECL}<Properties xmlns=\"http://schemas.openxmlformats.org/officeDocument/2006/extended-properties\">\
                 <Application>AI Company OS</Application><Slides>{}</Slides></Properties>",
                d.slides.len()
            )
            .into_bytes(),
        ),
        (
            "docProps/custom.xml".into(),
            format!(
                "{DECL}<Properties xmlns=\"http://schemas.openxmlformats.org/officeDocument/2006/custom-properties\" \
                 xmlns:vt=\"http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes\">{custom}</Properties>"
            )
            .into_bytes(),
        ),
        ("ppt/presentation.xml".into(), presentation.into_bytes()),
        ("ppt/_rels/presentation.xml.rels".into(), pres_rels.xml().into_bytes()),
        ("ppt/slideMasters/slideMaster1.xml".into(), master_xml().into_bytes()),
        ("ppt/slideMasters/_rels/slideMaster1.xml.rels".into(), master_rels.xml().into_bytes()),
        ("ppt/slideLayouts/slideLayout1.xml".into(), layout_xml().into_bytes()),
        ("ppt/slideLayouts/_rels/slideLayout1.xml.rels".into(), layout_rels.xml().into_bytes()),
        ("ppt/theme/theme1.xml".into(), format!("{DECL}{THEME}").into_bytes()),
        (
            "ppt/presProps.xml".into(),
            format!("{DECL}<p:presentationPr xmlns:a=\"{NS_A}\" xmlns:r=\"{NS_R}\" xmlns:p=\"{NS_P}\"/>").into_bytes(),
        ),
        (
            "ppt/viewProps.xml".into(),
            format!("{DECL}<p:viewPr xmlns:a=\"{NS_A}\" xmlns:r=\"{NS_R}\" xmlns:p=\"{NS_P}\"/>").into_bytes(),
        ),
        (
            "ppt/tableStyles.xml".into(),
            format!("{DECL}<a:tblStyleLst xmlns:a=\"{NS_A}\" def=\"{{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}}\"/>").into_bytes(),
        ),
    ];
    fixed.append(&mut parts);
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, bytes) in &fixed {
        zip.start_file(name.as_str(), opts)
            .and_then(|()| zip.write_all(bytes).map_err(Into::into))
            .map_err(|e| refuse("producer_error", format!("The package could not be written: {e}")))?;
    }
    let deck = zip
        .finish()
        .map_err(|e| refuse("producer_error", format!("The package could not be finished: {e}")))?
        .into_inner();
    if deck.len() > max_output_bytes {
        return Err(refuse(
            "exceeds_limits",
            format!("The deck is {} bytes, over the {max_output_bytes}-byte output limit.", deck.len()),
        ));
    }
    Ok(Produced {
        deck,
        slides: d.slides.len(),
        objects,
        charts,
        images,
        transitions,
    })
}
