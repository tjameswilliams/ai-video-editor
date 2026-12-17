//! Subtitles that come with videos.

use dom_smoothie::dom_query::Document;

/// Something that is shown for a while.
#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

/// Reads subtitles in WebVTT or SRT.
pub(crate) fn lines(file: &str) -> Vec<Line> {
    /// Cues that follow each other closer than this belong together.
    const CLOSE: f64 = 0.1;
    let mut lines: Vec<Line> = vec![];
    // What the cue before showed, and until when.
    let mut before: (Vec<String>, f64) = (vec![], f64::MIN);
    let mut rows = file.lines();
    while let Some(row) = rows.next() {
        let Some((start, end)) = times(row) else {
            continue;
        };
        // A row with only a space is a part of the cue.
        let text = rows.by_ref().take_while(|row| !row.is_empty());
        let shown: Vec<String> = text.map(plain).filter(|row| !row.is_empty()).collect();
        // Subtitles made by a machine roll: every cue shows the line before
        // it again, above the new one.
        let rolls = start <= before.1 + CLOSE;
        let is_old = |row: &String| rolls && before.0.contains(row);
        let new: Vec<&str> = shown
            .iter()
            .filter(|row| !is_old(row))
            .map(String::as_str)
            .collect();
        if !new.is_empty() {
            lines.push(Line {
                start,
                end,
                text: new.join(" "),
            });
        } else if !shown.is_empty()
            && let Some(last) = lines.last_mut()
        {
            last.end = last.end.max(end);
        }
        if !shown.is_empty() {
            before = (shown, end);
        }
    }
    lines
}

/// "00:01:02.500 --> 00:01:04.000 align:start"
fn times(row: &str) -> Option<(f64, f64)> {
    let (start, rest) = row.split_once("-->")?;
    Some((time(start)?, time(rest.split_whitespace().next()?)?))
}

fn time(text: &str) -> Option<f64> {
    let text = text.trim().replace(',', ".");
    let mut seconds = 0.0;
    for part in text.split(':') {
        seconds = seconds * 60.0 + part.parse::<f64>().ok()?;
    }
    Some(seconds)
}

/// A row without its marks.
fn plain(row: &str) -> String {
    let mut rest = row;
    let mut text = String::new();
    // Not all of them are HTML: there are times, such as <00:01.500>.
    while let Some((before, after)) = rest.split_once('<') {
        let Some((_, after)) = after.split_once('>') else {
            break;
        };
        text += before;
        rest = after;
    }
    text += &rest.replace('<', "&lt;");
    // What is left has letters that are written in the way of HTML.
    let text = Document::fragment(text).text();
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(file: &str) -> Vec<(f64, f64, String)> {
        let all = lines(file).into_iter();
        all.map(|l| (l.start, l.end, l.text)).collect()
    }

    #[test]
    fn cues_are_read_without_marks() {
        let vtt = "WEBVTT\nKind: captions\n\nNOTE by hand\n\n1\n00:01.000 --> 00:02.500 align:start\n<v Ann>Salt &amp; <i>wind</i>\nand waves\n\n01:00:03.000 --> 01:00:04.000\nEnd\n";
        assert_eq!(
            texts(vtt),
            [
                (1.0, 2.5, "Salt & wind and waves".into()),
                (3603.0, 3604.0, "End".into())
            ]
        );
        let srt = "1\r\n00:00:01,200 --> 00:00:02,000\r\nNo.\r\n\r\n2\r\n00:00:05,000 --> 00:00:06,000\r\nNo.\r\n";
        assert_eq!(
            texts(srt),
            [(1.2, 2.0, "No.".into()), (5.0, 6.0, "No.".into())]
        );
        assert!(lines("{\"events\": []}").is_empty());
    }

    #[test]
    fn rolling_lines_are_told_once() {
        let vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n \nso<00:00:00.500><c> today</c>\n\n00:00:02.000 --> 00:00:02.010\nso today\n \n\n00:00:02.010 --> 00:00:04.000\nso today\nwe<c> climb</c>\n\n00:00:04.000 --> 00:00:04.010\nwe climb\n \n";
        assert_eq!(
            texts(vtt),
            [
                (0.0, 2.01, "so today".into()),
                (2.01, 4.01, "we climb".into())
            ]
        );
    }
}
