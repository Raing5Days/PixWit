//! Pure heuristics that turn PaddleOCR line boxes into a structured Markdown
//! document: headings, paragraphs, lists, GFM tables, code fences and basic
//! Unicode-math to LaTeX conversion. No network or extra model is required.

use super::ocr::OcrBox;
use serde::Serialize;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LayoutBlock {
    pub kind: String,
    pub text: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Clone, Debug)]
struct Line {
    blocks: Vec<OcrBox>,
    /// Vertical center of the line in pixels.
    y: i32,
    height: i32,
}

fn join_cjk_aware(parts: impl IntoIterator<Item = String>) -> String {
    let mut out = String::new();
    for part in parts {
        let text = part.trim();
        if text.is_empty() {
            continue;
        }
        if !out.is_empty() {
            let last = out.chars().last().unwrap_or(' ');
            let first = text.chars().next().unwrap_or(' ');
            if !(is_cjk(last) && is_cjk(first)) {
                out.push(' ');
            }
        }
        out.push_str(text);
    }
    out
}

impl Line {
    fn text(&self) -> String {
        join_cjk_aware(
            self.blocks
                .iter()
                .map(|b| b.text.trim().to_owned())
                .collect::<Vec<_>>(),
        )
    }
    fn x_min(&self) -> i32 {
        self.blocks.iter().map(|b| b.x).min().unwrap_or(0)
    }
    fn x_max(&self) -> i32 {
        self.blocks
            .iter()
            .map(|b| b.x + b.width)
            .max()
            .unwrap_or(0)
    }
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3000..=0x303F | 0xFF00..=0xFFEF)
}

fn group_lines(mut blocks: Vec<OcrBox>) -> Vec<Line> {
    blocks.retain(|b| !b.text.trim().is_empty() && b.height > 0);
    blocks.sort_by_key(|b| (b.y + b.height / 2, b.x));
    let mut lines: Vec<Line> = Vec::new();
    for b in blocks {
        let center = b.y + b.height / 2;
        let same_line = lines.last().map(|l| {
            let tol = ((l.height.min(b.height) as f32) * 0.55).max(5.0) as i32;
            let line_top = l.y - l.height / 2;
            let line_bottom = l.y + (l.height - l.height / 2);
            let block_top = b.y;
            let block_bottom = b.y + b.height;
            (center - l.y).abs() <= tol
                || (block_top < line_bottom && line_top < block_bottom)
        });
        if same_line == Some(true) {
            if let Some(l) = lines.last_mut() {
                let total = l.blocks.len() as i32;
                l.y = (l.y * total + center) / (total + 1);
                l.height = (l.height * total + b.height) / (total + 1);
                l.blocks.push(b);
            }
        } else {
            let height = b.height;
            lines.push(Line {
                blocks: vec![b],
                y: center,
                height,
            });
        }
    }
    for l in &mut lines {
        l.blocks.sort_by_key(|b| b.x);
    }
    lines.sort_by_key(|l| (l.y, l.blocks.first().map(|b| b.x).unwrap_or(0)));
    lines
}

fn median_height(lines: &[Line]) -> f32 {
    let mut hs: Vec<i32> = lines
        .iter()
        .flat_map(|l| l.blocks.iter().map(|b| b.height))
        .collect();
    if hs.is_empty() {
        return 16.0;
    }
    hs.sort_unstable();
    hs[hs.len() / 2] as f32
}

fn math_symbol_to_latex(c: char) -> Option<&'static str> {
    Some(match c {
        '∫' => "\\int ",
        '∑' => "\\sum ",
        '√' => "\\sqrt ",
        '≤' | '≦' => "\\le ",
        '≥' | '≧' => "\\ge ",
        '≠' => "\\ne ",
        '≈' => "\\approx ",
        '∞' => "\\infty ",
        'π' => "\\pi ",
        '±' => "\\pm ",
        '×' => "\\times ",
        '÷' => "\\div ",
        '∂' => "\\partial ",
        '∇' => "\\nabla ",
        '∈' => "\\in ",
        '∉' => "\\notin ",
        '⊂' => "\\subset ",
        '⊆' => "\\subseteq ",
        '∪' => "\\cup ",
        '∩' => "\\cap ",
        '→' => "\\to ",
        '⇒' => "\\Rightarrow ",
        '⟹' => "\\Longrightarrow ",
        'α' => "\\alpha ",
        'β' => "\\beta ",
        'γ' => "\\gamma ",
        'δ' => "\\delta ",
        'θ' => "\\theta ",
        'λ' => "\\lambda ",
        'μ' => "\\mu ",
        'σ' => "\\sigma ",
        'φ' => "\\phi ",
        'ω' => "\\omega ",
        'Δ' => "\\Delta ",
        'Σ' => "\\Sigma ",
        'Ω' => "\\Omega ",
        _ => return None,
    })
}

fn convert_math_symbols(input: &str) -> (String, bool) {
    let mut has_math = false;
    let mut out = String::with_capacity(input.len() + 16);
    for c in input.chars() {
        if let Some(replacement) = math_symbol_to_latex(c) {
            has_math = true;
            out.push_str(replacement);
        } else {
            out.push(c);
        }
    }
    (out, has_math)
}

fn collapse_latex_ws(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_strong_math_symbol(c: char) -> bool {
    matches!(
        c,
        '∫' | '∑' | '√' | '≤' | '≦' | '≥' | '≧' | '≠' | '≈' | '∞' | '∂' | '∇' | '∈' | '∉'
            | '⊂' | '⊆' | '∪' | '∩' | '⇒' | '⟹' | '±' | '×' | '÷'
    )
}

fn inline_math_with_cjk(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut out = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if is_cjk(ch) {
            out.push(ch);
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() {
            let c = chars[i];
            if is_cjk(c) {
                break;
            }
            let math_capable = math_symbol_to_latex(c).is_some()
                || c.is_ascii_alphanumeric()
                || " +-*/=^_()[]{}<>.,'~!|:;\\".contains(c);
            if !math_capable {
                break;
            }
            i += 1;
        }
        if i == start {
            out.push(ch);
            i += 1;
            continue;
        }
        let seg: String = chars[start..i].iter().collect();
        let has_symbol = seg.chars().any(|c| math_symbol_to_latex(c).is_some());
        if !has_symbol {
            out.push_str(&seg);
            continue;
        }
        let trimmed = seg.trim();
        if trimmed.is_empty() {
            out.push_str(&seg);
            continue;
        }
        if seg.starts_with(char::is_whitespace) {
            out.push(' ');
        }
        let (converted, _) = convert_math_symbols(trimmed);
        out.push('$');
        out.push_str(&collapse_latex_ws(&converted));
        out.push('$');
        if seg.ends_with(char::is_whitespace) {
            out.push(' ');
        }
    }
    out
}

pub fn latexify_math_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let math_count = trimmed
        .chars()
        .filter(|c| math_symbol_to_latex(*c).is_some())
        .count();
    if math_count == 0 {
        return None;
    }
    let has_cjk = trimmed.chars().any(is_cjk);
    if has_cjk {
        // Mixed prose keeps the original wording and converts only the math
        // run into inline LaTeX without duplicating the whole line.
        return Some(inline_math_with_cjk(trimmed));
    }
    let has_operand = trimmed.chars().any(|c| {
        c.is_ascii_alphanumeric() || "=+-*/^()[]{}<>.,'\"".contains(c)
    });
    let has_strong = trimmed.chars().any(is_strong_math_symbol);
    if math_count < 2 && !has_operand && !has_strong {
        return None;
    }
    let (converted, has_math) = convert_math_symbols(trimmed);
    if !has_math {
        return None;
    }
    let safe = collapse_latex_ws(&converted.replace('$', "\\$"));
    if safe.is_empty() {
        return None;
    }
    Some(format!("$$\n{safe}\n$$"))
}

fn vertical_gap(prev: &Line, cur: &Line) -> f32 {
    (cur.y - prev.y - (prev.height + cur.height) / 2) as f32
}

fn split_table_cell_spans(line: &Line) -> Vec<(String, i32)> {
    if line.blocks.len() < 2 {
        return Vec::new();
    }
    let gap_threshold = ((line.height as f32) * 1.6).max(32.0);
    let mut cells: Vec<(String, i32)> = Vec::new();
    let mut current = String::new();
    let mut current_x: Option<i32> = None;
    let mut prev_end: Option<i32> = None;
    for b in &line.blocks {
        let text = b.text.trim().to_owned();
        if let Some(end) = prev_end
            && (b.x - end) as f32 > gap_threshold
        {
            if !current.trim().is_empty() {
                cells.push((
                    current.trim().to_owned(),
                    current_x.unwrap_or(b.x),
                ));
            }
            current.clear();
            current_x = None;
        }
        if current_x.is_none() {
            current_x = Some(b.x);
        }
        if !current.is_empty() {
            let last_char = current.chars().last().unwrap_or(' ');
            let first_char = text.chars().next().unwrap_or(' ');
            if !(is_cjk(last_char) && is_cjk(first_char)) {
                current.push(' ');
            }
        }
        current.push_str(&text);
        prev_end = Some(b.x + b.width);
    }
    if !current.trim().is_empty() {
        cells.push((
            current.trim().to_owned(),
            current_x.unwrap_or(0),
        ));
    }
    cells
}

fn split_table_cells(line: &Line) -> Vec<String> {
    split_table_cell_spans(line)
        .into_iter()
        .map(|(text, _)| text)
        .collect()
}

fn escape_table_cell(cell: &str) -> String {
    cell.replace('|', "\\|").replace('\n', " ")
}

fn heading_prefix(line: &Line, median_h: f32, next_gap_ratio: f32) -> Option<&'static str> {
    let text = line.text();
    let chars = text.chars().count();
    if chars == 0 || chars > 64 {
        return None;
    }
    if text.ends_with(['。', '.', '；', ';', '，', ',']) {
        return None;
    }
    let ratio = line.height as f32 / median_h.max(1.0);
    if ratio >= 1.75 || (ratio >= 1.45 && next_gap_ratio > 0.7) {
        Some("# ")
    } else if ratio >= 1.38 {
        Some("## ")
    } else if ratio >= 1.2 && chars <= 36 {
        Some("### ")
    } else {
        None
    }
}

fn list_prefix(text: &str) -> Option<String> {
    let trimmed = text.trim();
    for bullet in ["• ", "· ", "● ", "○ ", "▪ ", "■ ", "◆ ", "- ", "* "] {
        if let Some(rest) = trimmed.strip_prefix(bullet)
            && !rest.trim().is_empty()
        {
            return Some(format!("- {}", rest.trim()));
        }
    }
    let bullet_chars = ['•', '·', '●', '○', '▪', '■', '◆'];
    if let Some(first) = trimmed.chars().next()
        && bullet_chars.contains(&first)
    {
        let rest = trimmed[first.len_utf8()..].trim();
        if !rest.is_empty() {
            return Some(format!("- {rest}"));
        }
    }
    let digits: String = trimmed.chars().take_while(|c| c.is_ascii_digit()).collect();
    if !digits.is_empty() {
        let rest = &trimmed[digits.len()..];
        if let Some(stripped) = rest
            .strip_prefix('.')
            .or_else(|| rest.strip_prefix('、'))
            .or_else(|| rest.strip_prefix(')'))
            .or_else(|| rest.strip_prefix('）'))
            .or_else(|| rest.strip_prefix('．'))
        {
            let body = stripped.trim();
            if !body.is_empty() && body.chars().count() <= 200 {
                return Some(format!("{digits}. {body}"));
            }
        }
    }
    None
}

fn looks_like_code(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return false;
    }
    if t.ends_with(';') || t.ends_with('{') || t.ends_with('}') {
        return true;
    }
    let starters = [
        "const ", "let ", "var ", "function ", "def ", "class ", "import ", "from ", "return ",
        "if (", "for (", "while (", "fn ", "pub fn ", "#include", "SELECT ", "INSERT ",
    ];
    if starters.iter().any(|s| t.starts_with(s)) {
        return true;
    }
    t.contains("=>") || t.contains("::") || t.contains("&&") || t.contains("||")
}

fn code_language(first_line: &str) -> &'static str {
    let t = first_line.trim();
    if t.starts_with("#include") {
        "c"
    } else if t.starts_with("fn ")
        || t.starts_with("pub fn ")
        || t.starts_with("let mut ")
        || t.starts_with("impl ")
        || t.contains("::")
    {
        "rust"
    } else if t.starts_with("def ") || t.starts_with("import ") && t.contains(" as ") {
        "python"
    } else if t.starts_with("function ")
        || t.starts_with("const ")
        || t.starts_with("let ")
        || t.starts_with("var ")
        || t.contains("=>")
    {
        if t.starts_with("interface ") || t.contains(": string") || t.contains(": number") {
            "ts"
        } else {
            "js"
        }
    } else if t.starts_with("SELECT ") || t.starts_with("INSERT ") {
        "sql"
    } else {
        ""
    }
}

fn estimate_char_width(lines: &[&Line]) -> f32 {
    let mut samples: Vec<f32> = Vec::new();
    for line in lines {
        for b in &line.blocks {
            let chars = b.text.trim().chars().count();
            if chars > 0 {
                samples.push(b.width as f32 / chars as f32);
            }
        }
    }
    if samples.is_empty() {
        return 10.0;
    }
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    samples[samples.len() / 2].clamp(6.0, 24.0)
}

fn emit_table(
    lines: &[Line],
    start: usize,
    median_h: f32,
) -> Option<(String, usize)> {
    let first = split_table_cell_spans(&lines[start]);
    if first.len() < 2 {
        return None;
    }
    let anchors: Vec<i32> = first.iter().map(|(_, x)| *x).collect();
    let mut rows: Vec<Vec<String>> = vec![first.iter().map(|(t, _)| t.clone()).collect()];
    let mut idx = start + 1;
    let mut prev = &lines[start];
    let align_tol = (median_h * 4.0).max(48.0);
    while idx < lines.len() {
        let cur = &lines[idx];
        let gap = vertical_gap(prev, cur);
        if gap > median_h * 1.8 && gap > 24.0 {
            break;
        }
        let spans = split_table_cell_spans(cur);
        if spans.len() < 2 || spans.len() > 8 {
            break;
        }
        let cur_text = cur.text();
        if list_prefix(&cur_text).is_some() || looks_like_code(&cur_text) {
            break;
        }
        let compare = anchors.len().min(spans.len());
        let aligned = spans
            .iter()
            .take(compare)
            .enumerate()
            .filter(|(i, (_, x))| (*x - anchors[*i]).abs() as f32 <= align_tol)
            .count();
        if aligned < 2 {
            break;
        }
        rows.push(spans.into_iter().map(|(t, _)| t).collect());
        prev = cur;
        idx += 1;
    }
    if rows.len() < 2 {
        return None;
    }
    let cols = rows.iter().map(|r| r.len()).max().unwrap_or(1);
    let mut out = String::new();
    let header = {
        let mut h = rows[0].clone();
        h.resize(cols, String::new());
        h
    };
    out.push_str("| ");
    out.push_str(
        &header
            .iter()
            .map(|c| escape_table_cell(c))
            .collect::<Vec<_>>()
            .join(" | "),
    );
    out.push_str(" |\n| ");
    out.push_str(&vec!["---"; cols].join(" | "));
    out.push_str(" |\n");
    for row in rows.iter().skip(1) {
        let mut normalized = row.clone();
        normalized.resize(cols, String::new());
        out.push_str("| ");
        out.push_str(
            &normalized
                .iter()
                .map(|c| escape_table_cell(c))
                .collect::<Vec<_>>()
                .join(" | "),
        );
        out.push_str(" |\n");
    }
    Some((out, idx))
}

fn ensure_block_break(out: &mut String) {
    if out.is_empty() || out.ends_with("\n\n") {
        return;
    }
    if out.ends_with('\n') {
        out.push('\n');
    } else {
        out.push_str("\n\n");
    }
}

/// Detects a clear vertical gutter in two-column prose/code layouts while
/// preserving short-cell tables intact. Returns ordered block sections
/// (optional spanning header, left column, right column, optional spanning footer).
fn split_column_sections(blocks: &[OcrBox]) -> Vec<Vec<OcrBox>> {
    let valid: Vec<OcrBox> = blocks
        .iter()
        .filter(|b| !b.text.trim().is_empty() && b.width > 0 && b.height > 0)
        .cloned()
        .collect();
    if valid.len() < 6 {
        return if valid.is_empty() { Vec::new() } else { vec![valid] };
    }
    let min_x = valid.iter().map(|b| b.x).min().unwrap_or(0);
    let max_x = valid.iter().map(|b| b.x + b.width).max().unwrap_or(0);
    let span = (max_x - min_x).max(0);
    if span < 360 {
        return vec![valid];
    }

    // Separate full-width spanning blocks (e.g., page titles or footers)
    // from candidate column blocks before searching for a vertical gutter.
    let wide_thresh = (span as f32 * 0.58) as i32;
    let column_candidates: Vec<&OcrBox> = valid.iter().filter(|b| b.width < wide_thresh).collect();
    if column_candidates.len() < 6 {
        return vec![valid];
    }

    let bins = 120usize;
    let mut coverage = vec![0u32; bins];
    for b in &column_candidates {
        let start = (((b.x - min_x) as f32 / span as f32) * bins as f32).floor().clamp(0.0, (bins - 1) as f32) as usize;
        let end = (((b.x + b.width - min_x) as f32 / span as f32) * bins as f32).ceil().clamp(1.0, bins as f32) as usize;
        for slot in &mut coverage[start..end.min(bins)] {
            *slot += 1;
        }
    }

    // Search for the widest zero-coverage vertical gutter in the middle [25%..75%].
    let lo = bins / 4;
    let hi = (bins * 3) / 4;
    let mut best_start = 0usize;
    let mut best_len = 0usize;
    let mut cur = lo;
    while cur < hi {
        if coverage[cur] == 0 {
            let s = cur;
            while cur < hi && coverage[cur] == 0 {
                cur += 1;
            }
            let len = cur - s;
            if len > best_len {
                best_len = len;
                best_start = s;
            }
        } else {
            cur += 1;
        }
    }

    let gutter_px = (best_len as f32 / bins as f32) * span as f32;
    if best_len < 3 || gutter_px < (span as f32 * 0.04).max(28.0) {
        return vec![valid];
    }

    let split_x = min_x + (((best_start as f32 + best_len as f32 * 0.5) / bins as f32) * span as f32) as i32;
    let mut left_col = Vec::new();
    let mut right_col = Vec::new();
    let mut spanning = Vec::new();
    for b in &valid {
        if b.x + b.width <= split_x {
            left_col.push(b.clone());
        } else if b.x >= split_x {
            right_col.push(b.clone());
        } else {
            spanning.push(b.clone());
        }
    }
    if left_col.len() < 3 || right_col.len() < 3 {
        return vec![valid];
    }

    // Distinguish two-column prose/code from a compact two-column table:
    // prose/code columns have substantial block widths and multi-character lines.
    let avg_w = |col: &[OcrBox]| -> f32 {
        col.iter().map(|b| b.width as f32).sum::<f32>() / col.len().max(1) as f32
    };
    let avg_chars = |col: &[OcrBox]| -> f32 {
        col.iter().map(|b| b.text.trim().chars().count() as f32).sum::<f32>() / col.len().max(1) as f32
    };
    if avg_w(&left_col) < 130.0 || avg_w(&right_col) < 130.0 || (avg_chars(&left_col) < 8.0 && avg_chars(&right_col) < 8.0) {
        return vec![valid];
    }

    let col_min_y = left_col.iter().chain(right_col.iter()).map(|b| b.y).min().unwrap_or(0);
    let col_max_y = left_col.iter().chain(right_col.iter()).map(|b| b.y + b.height).max().unwrap_or(0);
    let mut headers = Vec::new();
    let mut footers = Vec::new();
    for b in spanning {
        if b.y + b.height <= col_min_y + 12 {
            headers.push(b);
        } else if b.y >= col_max_y - 12 {
            footers.push(b);
        } else {
            // Mid-page spanning element invalidates a clean two-column split.
            return vec![valid];
        }
    }

    let mut sections = Vec::new();
    if !headers.is_empty() {
        sections.push(headers);
    }
    sections.push(left_col);
    sections.push(right_col);
    if !footers.is_empty() {
        sections.push(footers);
    }
    sections
}

/// Reorders OCR boxes into natural reading order (handling two-column layouts).
pub fn reorder_blocks_reading_order(blocks: Vec<OcrBox>) -> Vec<OcrBox> {
    let sections = split_column_sections(&blocks);
    if sections.len() <= 1 {
        return blocks;
    }
    let mut ordered = Vec::with_capacity(blocks.len());
    for section in sections {
        for line in group_lines(section) {
            ordered.extend(line.blocks);
        }
    }
    ordered
}

/// Converts OCR blocks (top-down image coordinates) into a Markdown document.
pub fn markdown_from_blocks(blocks: &[OcrBox]) -> String {
    let sections = split_column_sections(blocks);
    if sections.is_empty() {
        return String::new();
    }
    if sections.len() > 1 {
        let parts: Vec<String> = sections
            .iter()
            .map(|sec| markdown_from_single_column(sec).trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect();
        return if parts.is_empty() { String::new() } else { format!("{}\n", parts.join("\n\n")) };
    }
    markdown_from_single_column(&sections[0])
}

fn markdown_from_single_column(blocks: &[OcrBox]) -> String {
    let lines = group_lines(blocks.to_vec());
    if lines.is_empty() {
        return String::new();
    }
    let median_h = median_height(&lines);
    let mut out = String::new();
    let mut i = 0usize;
    let mut prev_was_list = false;
    while i < lines.len() {
        // GFM table: at least two consecutive aligned multi-column rows.
        if let Some((table, next)) = emit_table(&lines, i, median_h) {
            ensure_block_break(&mut out);
            out.push_str(&table);
            out.push('\n');
            prev_was_list = false;
            i = next;
            continue;
        }

        let line = &lines[i];
        let text = line.text();
        let next_gap_ratio = if let Some(next) = lines.get(i + 1) {
            vertical_gap(line, next) / median_h.max(1.0)
        } else {
            1.5
        };

        if let Some(prefix) = heading_prefix(line, median_h, next_gap_ratio) {
            ensure_block_break(&mut out);
            out.push_str(prefix);
            out.push_str(&text);
            out.push_str("\n\n");
            prev_was_list = false;
            i += 1;
            continue;
        }

        // Code fence for consecutive code-looking lines, preserving relative
        // indentation from OCR x-coordinates and tagging a heuristic language.
        if looks_like_code(&text) {
            let mut j = i;
            let mut code_lines: Vec<&Line> = Vec::new();
            while j < lines.len() && looks_like_code(&lines[j].text()) {
                code_lines.push(&lines[j]);
                j += 1;
            }
            if code_lines.len() >= 2 {
                let min_x = code_lines.iter().map(|l| l.x_min()).min().unwrap_or(0);
                let char_w = estimate_char_width(&code_lines);
                let lang = code_language(&code_lines[0].text());
                ensure_block_break(&mut out);
                out.push_str("```");
                out.push_str(lang);
                out.push('\n');
                for code_line in &code_lines {
                    let indent = ((code_line.x_min() - min_x) as f32 / char_w)
                        .round()
                        .max(0.0) as usize;
                    out.push_str(&" ".repeat(indent.min(24)));
                    out.push_str(code_line.text().trim_end());
                    out.push('\n');
                }
                out.push_str("```\n\n");
                prev_was_list = false;
                i = j;
                continue;
            }
        }

        if let Some(item) = list_prefix(&text) {
            if !prev_was_list {
                ensure_block_break(&mut out);
            }
            out.push_str(&item);
            out.push('\n');
            prev_was_list = true;
            i += 1;
            continue;
        }

        if let Some(math) = latexify_math_text(&text) {
            ensure_block_break(&mut out);
            out.push_str(&math);
            out.push_str("\n\n");
            prev_was_list = false;
            i += 1;
            continue;
        }

        // Merge continuation lines of the same paragraph when vertical spacing
        // is tight and the line is not a list/table/heading/code start.
        let mut para = text;
        let mut j = i + 1;
        while j < lines.len() {
            let prev = &lines[j - 1];
            let cur = &lines[j];
            let gap = vertical_gap(prev, cur);
            let tight = gap / median_h.max(1.0) < 0.55;
            let cur_text = cur.text();
            if !tight
                || heading_prefix(cur, median_h, 1.0).is_some()
                || list_prefix(&cur_text).is_some()
                || split_table_cells(cur).len() >= 2
                || looks_like_code(&cur_text)
                || latexify_math_text(&cur_text).is_some()
            {
                break;
            }
            let last_cjk = para.chars().last().map(is_cjk).unwrap_or(false);
            let first_cjk = cur_text.chars().next().map(is_cjk).unwrap_or(false);
            if last_cjk && first_cjk {
                para.push_str(&cur_text);
            } else {
                para.push(' ');
                para.push_str(&cur_text);
            }
            j += 1;
        }
        ensure_block_break(&mut out);
        out.push_str(para.trim());
        out.push_str("\n\n");
        prev_was_list = false;
        i = j;
    }
    let trimmed = out.trim_end().to_owned();
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}\n")
    }
}

fn lines_bbox(lines: &[Line]) -> (i32, i32, i32, i32) {
    let min_x = lines.iter().map(|l| l.x_min()).min().unwrap_or(0);
    let max_x = lines.iter().map(|l| l.x_max()).max().unwrap_or(0);
    let min_y = lines
        .iter()
        .flat_map(|l| l.blocks.iter().map(|b| b.y))
        .min()
        .unwrap_or(0);
    let max_y = lines
        .iter()
        .flat_map(|l| l.blocks.iter().map(|b| b.y + b.height))
        .max()
        .unwrap_or(0);
    (min_x, min_y, (max_x - min_x).max(0), (max_y - min_y).max(0))
}

/// Produces Stage B document layout blocks (heading/paragraph/list/table/code/
/// formula) from OCR boxes without changing the Markdown output path.
pub fn layout_blocks_from_boxes(blocks: &[OcrBox]) -> Vec<LayoutBlock> {
    let sections = split_column_sections(blocks);
    if sections.is_empty() {
        return Vec::new();
    }
    if sections.len() > 1 {
        let mut all = Vec::new();
        for sec in &sections {
            all.extend(layout_blocks_from_single_column(sec));
        }
        return all;
    }
    layout_blocks_from_single_column(&sections[0])
}

fn layout_blocks_from_single_column(blocks: &[OcrBox]) -> Vec<LayoutBlock> {
    let lines = group_lines(blocks.to_vec());
    if lines.is_empty() {
        return Vec::new();
    }
    let median_h = median_height(&lines);
    let mut out: Vec<LayoutBlock> = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        if let Some((_, next)) = emit_table(&lines, i, median_h) {
            let slice = &lines[i..next];
            let (x, y, w, h) = lines_bbox(slice);
            let text = slice
                .iter()
                .map(|l| split_table_cells(l).join(" | "))
                .collect::<Vec<_>>()
                .join("\n");
            out.push(LayoutBlock {
                kind: "table".to_owned(),
                text,
                x,
                y,
                width: w,
                height: h,
            });
            i = next;
            continue;
        }
        let line = &lines[i];
        let text = line.text();
        let next_gap_ratio = lines
            .get(i + 1)
            .map(|next| vertical_gap(line, next) / median_h.max(1.0))
            .unwrap_or(1.5);
        let kind = if heading_prefix(line, median_h, next_gap_ratio).is_some() {
            "heading"
        } else if looks_like_code(&text) {
            "code"
        } else if list_prefix(&text).is_some() {
            "list"
        } else if latexify_math_text(&text).is_some() {
            "formula"
        } else {
            "paragraph"
        };
        let (x, y, w, h) = lines_bbox(std::slice::from_ref(line));
        out.push(LayoutBlock {
            kind: kind.to_owned(),
            text,
            x,
            y,
            width: w,
            height: h,
        });
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(x: i32, y: i32, w: i32, h: i32, text: &str) -> OcrBox {
        OcrBox {
            x,
            y,
            width: w,
            height: h,
            text: text.to_owned(),
            score: 0.99,
        }
    }

    #[test]
    fn headings_paragraphs_and_lists() {
        let blocks = vec![
            b(20, 10, 240, 42, "项目报告"),
            b(20, 80, 300, 20, "正文第一行"),
            b(20, 104, 260, 20, "正文第二行"),
            b(20, 150, 200, 20, "• 第一项"),
            b(20, 180, 200, 20, "1. 有序项"),
        ];
        let md = markdown_from_blocks(&blocks);
        assert!(md.starts_with("# 项目报告\n\n"), "md={md}");
        assert!(md.contains("正文第一行正文第二行"), "md={md}");
        assert!(md.contains("- 第一项"), "md={md}");
        assert!(md.contains("1. 有序项"), "md={md}");
    }

    #[test]
    fn gfm_table_from_aligned_cells() {
        let blocks = vec![
            b(20, 10, 60, 20, "名称"),
            b(220, 10, 60, 20, "数值"),
            b(20, 40, 60, 20, "Alpha"),
            b(220, 40, 60, 20, "42"),
            b(20, 70, 60, 20, "Beta"),
            b(220, 70, 60, 20, "7"),
        ];
        let md = markdown_from_blocks(&blocks);
        assert!(md.contains("| 名称 | 数值 |"), "md={md}");
        assert!(md.contains("| --- | --- |"), "md={md}");
        assert!(md.contains("| Alpha | 42 |"), "md={md}");
        assert!(md.contains("| Beta | 7 |"), "md={md}");
    }

    #[test]
    fn code_fence_and_latex_math() {
        let blocks = vec![
            b(20, 10, 200, 20, "fn main() {"),
            b(20, 36, 160, 20, "return 0;"),
            b(20, 62, 60, 20, "}"),
            b(20, 110, 260, 20, "x ≤ ∫ f dx + ∑ α"),
        ];
        let md = markdown_from_blocks(&blocks);
        assert!(md.contains("```rust\nfn main() {\nreturn 0;\n}\n```"), "md={md}");
        assert!(md.contains("$$"), "md={md}");
        assert!(md.contains("\\le"), "md={md}");
        assert!(md.contains("\\int"), "md={md}");
    }

    #[test]
    fn ordinary_prose_is_not_turned_into_math() {
        let blocks = vec![b(10, 10, 300, 20, "hello world")];
        let md = markdown_from_blocks(&blocks);
        assert_eq!(md, "hello world\n");
    }

    #[test]
    fn cjk_join_inline_math_and_list_blank_line() {
        // Two CJK boxes on the same visual heading line join without a space.
        let heading_blocks = vec![
            b(20, 10, 80, 42, "项目"),
            b(100, 10, 80, 42, "报告"),
        ];
        let md = markdown_from_blocks(&heading_blocks);
        assert_eq!(md, "项目报告\n");

        // Mixed CJK+formula keeps original wording, converts inline math only.
        let mixed = vec![b(20, 10, 420, 20, "面积为 S ≤ α 平方米")];
        let md_mixed = markdown_from_blocks(&mixed);
        assert!(
            md_mixed.contains("面积为 $S \\le \\alpha$ 平方米"),
            "md={md_mixed}"
        );
        assert!(!md_mixed.contains("数学表达式"), "md={md_mixed}");

        // List followed by a paragraph keeps a blank line between blocks.
        let blocks = vec![
            b(20, 10, 160, 20, "• 第一项"),
            b(20, 70, 200, 20, "后续段落"),
        ];
        let md_list = markdown_from_blocks(&blocks);
        assert!(md_list.contains("- 第一项\n\n后续段落"), "md={md_list}");
    }

    #[test]
    fn wider_table_rows_and_continuation_prose() {
        let blocks = vec![
            b(20, 10, 60, 20, "名称"),
            b(220, 10, 60, 20, "数值"),
            b(20, 40, 60, 20, "Alpha"),
            b(220, 40, 60, 20, "42"),
            b(400, 40, 60, 20, "备注一"),
            b(20, 70, 60, 20, "Beta"),
            b(220, 70, 60, 20, "7"),
            // Prose/list row must not be swallowed as a table continuation.
            b(20, 100, 100, 20, "• 表格后的列表项"),
            b(300, 100, 120, 20, "不应进入表格"),
        ];
        let md = markdown_from_blocks(&blocks);
        assert_eq!(
            md.lines().find(|l| l.contains("名称")).unwrap(),
            "| 名称 | 数值 |  |"
        );
        assert_eq!(
            md.lines().find(|l| l.contains("Alpha")).unwrap(),
            "| Alpha | 42 | 备注一 |"
        );
        assert!(md.contains("- 表格后的列表项"), "md={md}");
    }

    #[test]
    fn code_indentation_and_layout_blocks() {
        let blocks = vec![
            b(60, 10, 240, 42, "章节标题"),
            b(20, 80, 220, 20, "fn main() {"),
            b(56, 106, 180, 20, "return 0;"),
            b(20, 132, 60, 20, "}"),
            b(20, 180, 160, 20, "• 列表项"),
            b(20, 210, 260, 20, "x ≤ α"),
        ];
        let md = markdown_from_blocks(&blocks);
        assert!(md.contains("```rust\nfn main() {\n  return 0;\n}\n```"), "md={md}");
        let layout = layout_blocks_from_boxes(&blocks);
        let kinds: Vec<&str> = layout.iter().map(|b| b.kind.as_str()).collect();
        assert!(kinds.contains(&"heading"), "kinds={kinds:?}");
        assert!(kinds.contains(&"code"), "kinds={kinds:?}");
        assert!(kinds.contains(&"list"), "kinds={kinds:?}");
        assert!(kinds.contains(&"formula"), "kinds={kinds:?}");
        assert!(layout.iter().any(|b| b.kind == "heading" && b.text == "章节标题"));
    }

    #[test]
    fn test_two_column_reading_order_and_table_preservation() {
        let two_col = vec![
            b(120, 20, 620, 32, "Two Column Research Paper Title"),
            b(40, 90, 320, 18, "Left column first sentence here."),
            b(40, 114, 320, 18, "Left column second sentence here."),
            b(40, 138, 320, 18, "Left column third sentence here."),
            b(480, 90, 320, 18, "Right column first sentence here."),
            b(480, 114, 320, 18, "Right column second sentence here."),
            b(480, 138, 320, 18, "Right column third sentence here."),
        ];
        let md = markdown_from_blocks(&two_col);
        let left_pos = md.find("Left column third").expect("left column present");
        let right_pos = md.find("Right column first").expect("right column present");
        assert!(left_pos < right_pos, "left column must finish before right column: {md}");

        // Compact two-column table must remain a GFM table, not split as prose columns.
        let table = vec![
            b(40, 40, 90, 18, "Name"),
            b(300, 40, 80, 18, "Value"),
            b(40, 70, 90, 18, "Alpha"),
            b(300, 70, 80, 18, "100"),
            b(40, 100, 90, 18, "Beta"),
            b(300, 100, 80, 18, "200"),
        ];
        let table_md = markdown_from_blocks(&table);
        assert!(table_md.contains("| Name | Value |"), "table should stay GFM table: {table_md}");
    }
}
