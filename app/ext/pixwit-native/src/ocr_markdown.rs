//! Pure heuristics that turn PaddleOCR line boxes into a structured Markdown
//! document: headings, paragraphs, lists, GFM tables, code fences and basic
//! Unicode-math to LaTeX conversion. No network or extra model is required.

use super::ocr::OcrBox;

#[derive(Clone, Debug)]
struct Line {
    blocks: Vec<OcrBox>,
    y: i32,
    height: i32,
}

impl Line {
    fn text(&self) -> String {
        self.blocks
            .iter()
            .map(|b| b.text.trim())
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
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

fn split_table_cells(line: &Line) -> Vec<String> {
    if line.blocks.len() < 2 {
        return Vec::new();
    }
    let gap_threshold = ((line.height as f32) * 1.6).max(32.0);
    let mut cells: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut prev_end: Option<i32> = None;
    for b in &line.blocks {
        let text = b.text.trim().to_owned();
        if let Some(end) = prev_end
            && (b.x - end) as f32 > gap_threshold
        {
            if !current.trim().is_empty() {
                cells.push(current.trim().to_owned());
            }
            current.clear();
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
        cells.push(current.trim().to_owned());
    }
    cells
}

fn escape_table_cell(cell: &str) -> String {
    cell.replace('|', "\\|").replace('\n', " ")
}

fn heading_prefix(line: &Line, median_h: f32, next_gap_ratio: f32) -> Option<&'static str> {
    let text = line.text();
    let chars = text.chars().count();
    if line.blocks.len() != 1 || chars == 0 || chars > 64 {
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
                return Some(format!("{}. {body}", digits));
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

pub fn latexify_math_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut has_math = false;
    let mut out = String::with_capacity(trimmed.len() + 16);
    for c in trimmed.chars() {
        if let Some(replacement) = math_symbol_to_latex(c) {
            has_math = true;
            out.push_str(replacement);
        } else {
            out.push(c);
        }
    }
    // Require at least one math glyph so ordinary prose is never wrapped.
    if !has_math {
        return None;
    }
    let safe = out.replace('$', "\\$");
    let has_cjk = trimmed.chars().any(is_cjk);
    if has_cjk {
        // Mixed prose lines keep inline math; wrap the converted run inline.
        Some(format!("{}（数学表达式：${}$）", trimmed, safe.trim()))
    } else {
        Some(format!("$$\n{}\n$$", safe.trim()))
    }
}

fn emit_table(lines: &[Line], start: usize) -> Option<(String, usize)> {
    let first = split_table_cells(&lines[start]);
    if first.len() < 2 {
        return None;
    }
    let mut rows: Vec<Vec<String>> = vec![first.clone()];
    let mut idx = start + 1;
    while idx < lines.len() {
        let cells = split_table_cells(&lines[idx]);
        if cells.len() >= 2 && (cells.len() as i32 - first.len() as i32).abs() <= 1 {
            rows.push(cells);
            idx += 1;
        } else {
            break;
        }
    }
    if rows.len() < 2 {
        return None;
    }
    let cols = rows[0].len();
    let mut out = String::new();
    out.push_str("| ");
    out.push_str(
        &rows[0]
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

/// Converts OCR blocks (top-down image coordinates) into a Markdown document.
pub fn markdown_from_blocks(blocks: &[OcrBox]) -> String {
    let lines = group_lines(blocks.to_vec());
    if lines.is_empty() {
        return String::new();
    }
    let median_h = median_height(&lines);
    let mut out = String::new();
    let mut i = 0usize;
    while i < lines.len() {
        // GFM table: at least two consecutive multi-column rows.
        if let Some((table, next)) = emit_table(&lines, i) {
            if !out.ends_with("\n\n") && !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&table);
            out.push('\n');
            i = next;
            continue;
        }

        let line = &lines[i];
        let text = line.text();
        let next_gap_ratio = if let Some(next) = lines.get(i + 1) {
            let gap = (next.y - line.y - (line.height + next.height) / 2) as f32;
            gap / median_h.max(1.0)
        } else {
            1.5
        };

        if let Some(prefix) = heading_prefix(line, median_h, next_gap_ratio) {
            out.push_str(prefix);
            out.push_str(&text);
            out.push_str("\n\n");
            i += 1;
            continue;
        }

        // Code fence for consecutive code-looking lines.
        if looks_like_code(&text) {
            let mut j = i;
            let mut code_lines: Vec<String> = Vec::new();
            while j < lines.len() && looks_like_code(&lines[j].text()) {
                code_lines.push(lines[j].text());
                j += 1;
            }
            if code_lines.len() >= 2 {
                out.push_str("```\n");
                out.push_str(&code_lines.join("\n"));
                out.push_str("\n```\n\n");
                i = j;
                continue;
            }
        }

        if let Some(item) = list_prefix(&text) {
            out.push_str(&item);
            out.push('\n');
            i += 1;
            continue;
        }

        if let Some(math) = latexify_math_text(&text) {
            out.push_str(&math);
            out.push_str("\n\n");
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
            let gap = (cur.y - prev.y - (prev.height + cur.height) / 2) as f32;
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
        out.push_str(para.trim());
        out.push_str("\n\n");
        i = j;
    }
    let trimmed = out.trim_end().to_owned();
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}\n")
    }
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
        assert!(md.contains("```\nfn main() {\nreturn 0;\n}\n```"), "md={md}");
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
}
