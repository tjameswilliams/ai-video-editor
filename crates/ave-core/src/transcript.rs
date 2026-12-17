//! What is said in media files, and where that is on the timeline.
//!
//! A transcript belongs to a file and counts its seconds, so it stays right
//! however the clips that play the file are cut, moved or sped up.

use std::collections::HashMap;
use std::ops::Range;

use serde::{Deserialize, Serialize};

use crate::model::{Clip, Track};

/// Silence on the timeline after which something said counts as new.
const PAUSE: f64 = 0.6;
/// The shortest time a word is shown.
const SHORTEST: f64 = 0.02;
/// How far apart words of a service's text and its list of words can be.
const LOOK_AHEAD: usize = 4;

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Transcript {
    /// As the service calls it, if it tells.
    pub language: Option<String>,
    pub segments: Vec<Segment>,
}

/// A sentence or a part of one, in seconds of the file.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Segment {
    pub text: String,
    pub start: f64,
    pub end: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    /// Empty if the service does not tell when each word is said.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub words: Vec<Word>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Word {
    pub text: String,
    pub start: f64,
    pub end: f64,
}

/// Transcripts by the files they are of.
pub type Transcripts = HashMap<String, Transcript>;

/// Something said without a pause, where it is on the timeline.
#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    pub file: String,
    /// Which segment of the file's transcript it is from.
    pub segment: usize,
    /// Which words of that segment are in it.
    pub parts: Vec<usize>,
    pub start: f64,
    pub end: f64,
    pub text: String,
    pub speaker: Option<String>,
    /// In seconds on the timeline.
    pub words: Vec<Word>,
    /// Whether the times of the words were heard, rather than guessed.
    pub is_timed: bool,
}

/// Words that are shown together.
#[derive(Debug, Clone, PartialEq)]
pub struct Phrase {
    pub text: String,
    pub start: f64,
    pub end: f64,
    pub speaker: Option<String>,
    pub words: Vec<Word>,
}

impl Transcript {
    /// Adds the transcript of a later part of the file, which starts at `at`.
    pub fn extend(&mut self, part: Transcript, at: f64) {
        self.language = self.language.take().or(part.language);
        self.segments.extend(part.segments.into_iter().map(|mut s| {
            s.start += at;
            s.end += at;
            for word in &mut s.words {
                word.start += at;
                word.end += at;
            }
            s
        }));
    }

    pub fn is_timed(&self) -> bool {
        self.segments.iter().all(|s| !s.words.is_empty())
    }

    /// Everyone who speaks, the first one first.
    pub fn speakers(&self) -> Vec<&str> {
        let mut all = vec![];
        for speaker in self.segments.iter().filter_map(|s| s.speaker.as_deref()) {
            if !all.contains(&speaker) {
                all.push(speaker);
            }
        }
        all
    }

    /// Gives a speaker another name. Returns in how many segments that was.
    pub fn rename_speaker(&mut self, from: &str, to: &str) -> usize {
        let to = Some(to.trim()).filter(|t| !t.is_empty());
        let mut count = 0;
        for segment in &mut self.segments {
            if segment.speaker.as_deref() == Some(from) {
                segment.speaker = to.map(String::from);
                count += 1;
            }
        }
        count
    }

    /// Replaces words of a segment, named as in [`Line::parts`].
    pub fn correct(&mut self, segment: usize, parts: &[usize], text: &str) {
        let Some(segment) = self.segments.get_mut(segment) else {
            return;
        };
        let spoken = segment.spoken();
        let (old, rest): (Vec<_>, Vec<_>) = spoken
            .into_iter()
            .enumerate()
            .partition(|(i, _)| parts.contains(i));
        let old: Vec<Word> = old.into_iter().map(|(_, word)| word).collect();
        let mut words = retimed(&old, text);
        words.extend(rest.into_iter().map(|(_, word)| word));
        words.sort_by(|a, b| a.start.total_cmp(&b.start));
        segment.text = join(&words, segment.gap());
        // Guessed times must not pass for real ones.
        if !segment.words.is_empty() {
            segment.words = words;
        }
    }

    /// Replaces words wherever they are said, however they are written. Returns
    /// how often that was.
    pub fn replace(&mut self, search: &str, with: &str) -> usize {
        let search = plain_words(search);
        let mut count = 0;
        for number in 0..self.segments.len() {
            let mut from = 0;
            while let Some(segment) = self.segments.get(number) {
                let spoken = segment.spoken();
                let Some(at) = find_words(&spoken, &search, from) else {
                    break;
                };
                let parts: Vec<usize> = (at..at + search.len()).collect();
                // The sentence goes on, or ends, as it did.
                let last = &spoken[at + search.len() - 1].text;
                let end = last.trim_end_matches(|c: char| !c.is_alphanumeric()).len();
                let ends = with.ends_with(|c: char| !c.is_alphanumeric());
                let mark = if ends || with.is_empty() {
                    ""
                } else {
                    &last[end..]
                };
                self.correct(number, &parts, &format!("{with}{mark}"));
                from = at + with.split_whitespace().count();
                count += 1;
            }
        }
        count
    }

    /// Takes out what is no longer anything.
    pub fn tidy(&mut self) {
        for segment in &mut self.segments {
            segment.text = segment.text.trim().into();
            segment.words.retain_mut(|word| {
                word.text = word.text.trim().into();
                word.end = word.end.max(word.start);
                !word.text.is_empty()
            });
            segment.punctuate();
        }
        self.segments.retain(|s| !s.text.is_empty());
        self.segments.sort_by(|a, b| a.start.total_cmp(&b.start));
    }
}

impl Segment {
    /// The words with their times. If the service did not tell those, they share
    /// the time of the segment by their length.
    pub fn spoken(&self) -> Vec<Word> {
        if !self.words.is_empty() {
            return self.words.clone();
        }
        spread(&self.text, self.start..self.end)
    }

    /// What is between two words. Not every language uses spaces.
    fn gap(&self) -> &'static str {
        match self.words.len() > 1 && !self.text.contains(char::is_whitespace) {
            true => "",
            false => " ",
        }
    }

    /// Services often list words without the punctuation in the text.
    fn punctuate(&mut self) {
        let written: Vec<&str> = self.text.split_whitespace().collect();
        let mut next = 0;
        for word in &mut self.words {
            let ahead = written.iter().enumerate().skip(next).take(LOOK_AHEAD);
            let plain = plain(&word.text);
            let mut same = ahead.filter(|(_, w)| !plain.is_empty() && self::plain(w) == plain);
            if let Some((i, written)) = same.next() {
                word.text = (*written).into();
                next = i + 1;
            }
        }
    }
}

/// A word without punctuation and capitals, to compare it.
fn plain(word: &str) -> String {
    let letters = word.chars().filter(|c| c.is_alphanumeric());
    letters.flat_map(char::to_lowercase).collect()
}

/// The words of a text as [`find_words`] wants them.
pub fn plain_words(text: &str) -> Vec<String> {
    let words = text.split_whitespace().map(plain);
    words.filter(|w| !w.is_empty()).collect()
}

/// Where words are said after one another, from a place on.
pub fn find_words(spoken: &[Word], search: &[String], from: usize) -> Option<usize> {
    let rest = spoken.get(from..)?;
    let same = |words: &[Word]| words.iter().zip(search).all(|(w, s)| plain(&w.text) == *s);
    match search.is_empty() {
        true => None,
        false => Some(from + rest.windows(search.len()).position(same)?),
    }
}

fn join(words: &[Word], gap: &str) -> String {
    let words: Vec<&str> = words.iter().map(|w| w.text.as_str()).collect();
    words.join(gap)
}

/// Gives each word of a text a time, longer words more.
fn spread(text: &str, time: Range<f64>) -> Vec<Word> {
    let words: Vec<&str> = text.split_whitespace().collect();
    // One more for the space between words.
    let weight = |word: &str| (word.chars().count() + 1) as f64;
    let total: f64 = words.iter().map(|w| weight(w)).sum();
    let each = (time.end - time.start).max(0.0) / total.max(1.0);
    let mut at = time.start;
    let timed = words.iter().map(|word| {
        let start = at;
        at += weight(word) * each;
        Word {
            text: (*word).into(),
            start,
            end: at,
        }
    });
    timed.collect()
}

/// Gives a changed text the times of the words it had before. Words that did
/// not change keep theirs, and the ones between them share what is left.
pub fn retimed(old: &[Word], text: &str) -> Vec<Word> {
    let (Some(first), Some(last)) = (old.first(), old.last()) else {
        return vec![];
    };
    let new: Vec<&str> = text.split_whitespace().collect();
    let same = |(a, b): &(&Word, &&str)| a.text == **b;
    let before = old.iter().zip(&new).take_while(same).count();
    let most = old.len().min(new.len()) - before;
    let after = old.iter().rev().zip(new.iter().rev());
    let after = after.take(most).take_while(same).count();

    let (start, end) = (&old[..before], &old[old.len() - after..]);
    let changed = &new[before..new.len() - after];
    let replaced = &old[before..old.len() - after];
    let from = replaced.first().map(|w| w.start);
    let from = from.or(start.last().map(|w| w.end)).unwrap_or(first.start);
    let to = replaced.last().map(|w| w.end);
    let to = to.or(end.first().map(|w| w.start)).unwrap_or(last.end);
    let middle = match changed.len() == replaced.len() {
        // Most corrections are of single words.
        true => {
            let pairs = replaced.iter().zip(changed);
            let pairs = pairs.map(|(old, text)| Word {
                text: (*text).into(),
                ..old.clone()
            });
            pairs.collect()
        }
        false => spread(&changed.join(" "), from..to.max(from)),
    };
    [start, &middle, end].concat()
}

impl Clip {
    /// Whether the sound of its file is in it.
    fn speaks(&self) -> bool {
        !self.audio_muted && self.freeze_at.is_none()
    }

    /// When the sound at a time of the file is heard. Sound plays forwards even
    /// if the picture is reversed.
    fn heard_at(&self, source: f64) -> f64 {
        let played = source - self.trim_start;
        self.start + self.speed_profile().to_output(played)
    }
}

impl Track {
    /// The files whose sound can be heard on this track, in order.
    pub fn spoken_files(&self) -> Vec<&str> {
        let mut clips: Vec<&Clip> = self.clips.iter().filter(|c| c.speaks()).collect();
        clips.sort_by(|a, b| a.start.total_cmp(&b.start));
        let mut files: Vec<&str> = vec![];
        for clip in clips {
            if !files.contains(&clip.file.as_str()) {
                files.push(&clip.file);
            }
        }
        files
    }

    /// Everything that is said on the track, as it is cut now.
    pub fn lines(&self, transcripts: &Transcripts) -> Vec<Line> {
        let mut clips: Vec<&Clip> = self.clips.iter().filter(|c| c.speaks()).collect();
        clips.sort_by(|a, b| a.start.total_cmp(&b.start));
        let mut lines: Vec<Line> = vec![];
        for clip in clips {
            let Some(transcript) = transcripts.get(&clip.file) else {
                continue;
            };
            for (number, segment) in transcript.segments.iter().enumerate() {
                // Words can stick out of their segment a little.
                if segment.end < clip.trim_start - 1.0 || segment.start > clip.trim_end + 1.0 {
                    continue;
                }
                for (part, word) in segment.spoken().into_iter().enumerate() {
                    let middle = f64::midpoint(word.start, word.end);
                    if middle < clip.trim_start || middle >= clip.trim_end {
                        continue;
                    }
                    let start = clip.heard_at(word.start);
                    let word = Word {
                        text: word.text,
                        start,
                        end: clip.heard_at(word.end).max(start + SHORTEST),
                    };
                    let goes_on = |line: &&mut Line| {
                        line.file == clip.file
                            && line.segment == number
                            && line.parts.last().is_some_and(|last| *last < part)
                            && (word.start - line.end).abs() <= PAUSE
                    };
                    if let Some(line) = lines.last_mut().filter(goes_on) {
                        line.text += segment.gap();
                        line.text += &word.text;
                        line.end = word.end;
                        line.parts.push(part);
                        line.words.push(word);
                        continue;
                    }
                    lines.push(Line {
                        file: clip.file.clone(),
                        segment: number,
                        parts: vec![part],
                        start: word.start,
                        end: word.end,
                        text: word.text.clone(),
                        speaker: segment.speaker.clone(),
                        words: vec![word],
                        is_timed: !segment.words.is_empty(),
                    });
                }
            }
        }
        lines.sort_by(|a, b| a.start.total_cmp(&b.start));
        lines
    }
}

/// What is said on a track as one transcript, for a file made from the track.
pub fn as_transcript(track: &Track, transcripts: &Transcripts) -> Transcript {
    let language = track
        .spoken_files()
        .iter()
        .find_map(|f| transcripts.get(*f)?.language.clone());
    let segments = track.lines(transcripts).into_iter().map(|line| Segment {
        text: line.text,
        start: line.start,
        end: line.end,
        speaker: line.speaker,
        words: if line.is_timed { line.words } else { vec![] },
    });
    Transcript {
        language,
        segments: segments.collect(),
    }
}

/// Where something is said.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Found {
    /// The line that it starts in.
    pub line: usize,
    pub start: f64,
    pub end: f64,
}

/// Finds words that are said after one another, also from one line into the
/// next. The last one can be the start of a longer word.
pub fn search(lines: &[Line], text: &str) -> Vec<Found> {
    let wanted = plain_words(text);
    let Some((last, first)) = wanted.split_last() else {
        return vec![];
    };
    let words = lines.iter().enumerate();
    let words = words.flat_map(|(i, line)| line.words.iter().map(move |w| (i, w)));
    let words: Vec<(usize, &Word, String)> = words
        .map(|(i, w)| (i, w, plain(&w.text)))
        .filter(|(_, _, plain)| !plain.is_empty())
        .collect();
    let fits = |said: &&[(usize, &Word, String)]| {
        let mut pairs = said.iter().zip(first);
        pairs.all(|((_, _, a), b)| a == b) && said[first.len()].2.starts_with(last)
    };
    let found = words.windows(wanted.len()).filter(fits).map(|said| Found {
        line: said[0].0,
        start: said[0].1.start,
        end: said[first.len()].1.end,
    });
    let found: Vec<Found> = found.collect();
    if !found.is_empty() {
        return found;
    }
    // In languages without spaces, words are not where services split them.
    let text = text.trim().to_lowercase();
    let lines = lines.iter().enumerate();
    let lines = lines.filter(|(_, line)| line.text.to_lowercase().contains(&text));
    let found = lines.map(|(i, line)| Found {
        line: i,
        start: line.start,
        end: line.end,
    });
    found.collect()
}

impl Transcript {
    /// Its segments in groups that are long enough to tell what they are about.
    /// How clips are cut does not matter to this, and a correction changes
    /// little, so most groups stay the same.
    fn passages(&self) -> Vec<Range<usize>> {
        const SEGMENTS: usize = 4;
        const LETTERS: usize = 600;
        let mut passages: Vec<Range<usize>> = vec![];
        let mut letters = 0;
        for (i, segment) in self.segments.iter().enumerate() {
            letters += segment.text.len();
            match passages.last_mut() {
                Some(last) if last.len() < SEGMENTS && letters < LETTERS => last.end = i + 1,
                _ => {
                    letters = segment.text.len();
                    passages.push(i..i + 1);
                }
            }
        }
        passages
    }
}

/// Puts lines together that follow one another and are about one thing. They
/// only have what is still there after clips were cut.
pub fn passages(lines: &[Line], transcripts: &Transcripts) -> Vec<Range<usize>> {
    let groups: HashMap<&str, Vec<Range<usize>>> = transcripts
        .iter()
        .map(|(file, transcript)| (file.as_str(), transcript.passages()))
        .collect();
    let mut passages: Vec<Range<usize>> = vec![];
    let mut last = None;
    for (i, line) in lines.iter().enumerate() {
        let of_file = groups.get(line.file.as_str());
        let mut of_file = of_file.into_iter().flatten();
        let group = of_file.position(|g| g.contains(&line.segment));
        let (place, at) = (
            (&line.file, group),
            (line.segment, line.parts.first().copied()),
        );
        match (passages.last_mut(), last) {
            // Going back means that it is said again.
            (Some(passage), Some((same, before))) if same == place && before < at => {
                passage.end = i + 1;
            }
            _ => passages.push(i..i + 1),
        }
        last = Some((place, at));
    }
    passages
}

/// What some lines say together.
pub fn text_of(lines: &[Line]) -> String {
    let text: Vec<&str> = lines.iter().map(|l| l.text.trim()).collect();
    text.join(" ")
}

/// Splits lines into pieces of at most `most` words, where a sentence ends and
/// otherwise evenly, so that no word is left alone.
pub fn phrases(lines: &[Line], most: usize) -> Vec<Phrase> {
    const ENDS: [char; 7] = ['.', '?', '!', '…', '。', '？', '！'];
    let most = most.max(1);
    let mut phrases: Vec<Phrase> = vec![];
    for line in lines {
        let has_spaces = line.words.len() < 2 || line.text.contains(char::is_whitespace);
        let gap = if has_spaces { " " } else { "" };
        for sentence in line.words.split_inclusive(|w| w.text.ends_with(ENDS)) {
            let pieces = sentence.len().div_ceil(most);
            for piece in sentence.chunks(sentence.len().div_ceil(pieces)) {
                let (first, last) = (&piece[0], &piece[piece.len() - 1]);
                phrases.push(Phrase {
                    text: join(piece, gap),
                    start: first.start,
                    end: last.end,
                    speaker: line.speaker.clone(),
                    words: piece.to_vec(),
                });
            }
        }
    }
    phrases.sort_by(|a, b| a.start.total_cmp(&b.start));
    phrases
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(text: &str, start: f64, each: f64) -> Vec<Word> {
        let words = text.split_whitespace().enumerate();
        let words = words.map(|(i, word)| Word {
            text: word.into(),
            start: start + i as f64 * each,
            end: start + (i + 1) as f64 * each,
        });
        words.collect()
    }

    fn segment(text: &str, start: f64, each: f64) -> Segment {
        let words = words(text, start, each);
        Segment {
            text: text.into(),
            start,
            end: words.last().unwrap().end,
            speaker: None,
            words,
        }
    }

    fn transcripts(segments: Vec<Segment>) -> Transcripts {
        let transcript = Transcript {
            language: None,
            segments,
        };
        [("a.mp4".to_string(), transcript)].into_iter().collect()
    }

    fn clip(start: f64, from: f64, to: f64) -> Clip {
        Clip {
            file: "a.mp4".into(),
            start,
            trim_start: from,
            trim_end: to,
            ..Clip::default()
        }
    }

    fn track(clips: Vec<Clip>) -> Track {
        Track {
            clips,
            ..Track::default()
        }
    }

    fn texts(lines: &[Line]) -> Vec<(&str, f64)> {
        let round = |t: f64| (t * 1000.0).round() / 1000.0;
        let lines = lines.iter().map(|l| (l.text.as_str(), round(l.start)));
        lines.collect()
    }

    #[test]
    fn words_follow_the_cuts() {
        let said = transcripts(vec![segment("one two three four five six", 10.0, 0.5)]);
        // "three" was cut out, and "six" is after the end.
        let cut = track(vec![clip(3.0, 10.0, 11.0), clip(4.0, 11.5, 12.5)]);
        let lines = cut.lines(&said);
        assert_eq!(texts(&lines), [("one two four five", 3.0)]);
        assert_eq!(lines[0].parts, [0, 1, 3, 4]);
        assert_eq!(lines[0].words[2].start, 4.0);

        // With a pause between the clips these are two lines, in their order on
        // the timeline.
        let moved = track(vec![clip(8.0, 10.0, 11.0), clip(4.0, 11.5, 12.5)]);
        let lines = moved.lines(&said);
        assert_eq!(texts(&lines), [("four five", 4.0), ("one two", 8.0)]);
    }

    #[test]
    fn words_follow_the_speed_and_only_count_when_heard() {
        let said = transcripts(vec![segment("one two", 10.0, 1.0)]);
        let fast = Clip {
            speed: 2.0,
            reverse: true,
            ..clip(1.0, 8.0, 12.0)
        };
        let lines = track(vec![fast.clone()]).lines(&said);
        assert_eq!(texts(&lines), [("one two", 2.0)]);
        assert_eq!(lines[0].end, 3.0);
        for silent in [
            Clip {
                audio_muted: true,
                ..fast.clone()
            },
            Clip {
                freeze_at: Some(10.0),
                ..fast
            },
        ] {
            let silent = track(vec![silent]);
            assert!(silent.lines(&said).is_empty() && silent.spoken_files().is_empty());
        }
    }

    #[test]
    fn words_without_times_share_the_time() {
        let mut spoken = segment("a bbb", 0.0, 1.0);
        spoken.words.clear();
        spoken.end = 6.0;
        let lines = track(vec![clip(0.0, 0.0, 6.0)]).lines(&transcripts(vec![spoken]));
        assert!(!lines[0].is_timed);
        assert_eq!(lines[0].words[0].end, 2.0);
        assert_eq!(lines[0].words[1].end, 6.0);
    }

    #[test]
    fn words_get_the_punctuation_of_the_text() {
        let mut transcript = Transcript {
            language: None,
            segments: vec![
                Segment {
                    text: " Well, I'm - in L.A. now!".into(),
                    words: words("well I'm in LA today", 0.0, 1.0),
                    ..Segment::default()
                },
                Segment::default(),
            ],
        };
        transcript.tidy();
        assert_eq!(transcript.segments.len(), 1);
        let text = join(&transcript.segments[0].words, " ");
        assert_eq!(text, "Well, I'm in L.A. today");
    }

    #[test]
    fn corrections_keep_the_times() {
        let old = words("I like Klaude a lot", 0.0, 1.0);
        let new = retimed(&old, "I like Claude a lot");
        assert_eq!((new[2].text.as_str(), new[2].start), ("Claude", 2.0));
        let new = retimed(&old, "I really do like Klaude a lot");
        assert_eq!(new.len(), 7);
        assert_eq!((new[6].start, new[6].end), (4.0, 5.0));
        let new = retimed(&old, "I like a lot");
        assert_eq!(new[2].start, 3.0);
        assert!(retimed(&old, " ").is_empty());

        let mut transcript = Transcript {
            language: None,
            segments: vec![segment("one two three four", 0.0, 1.0)],
        };
        transcript.correct(0, &[0, 2], "eins drei");
        let fixed = &transcript.segments[0];
        assert_eq!(fixed.text, "eins two drei four");
        assert_eq!(fixed.words[2].start, 2.0);
        transcript.correct(0, &[0, 1, 2, 3], "");
        assert_eq!(transcript.segments[0].text, "");
    }

    #[test]
    fn words_are_replaced_everywhere() {
        let text = "Ask Klaude. klaude's fine, Klaude, yes";
        let mut transcript = Transcript {
            language: None,
            segments: vec![segment(text, 0.0, 1.0)],
        };
        assert_eq!(transcript.replace("klaude", "Claude Opus"), 2);
        let fixed = &transcript.segments[0];
        assert_eq!(
            fixed.text,
            "Ask Claude Opus. klaude's fine, Claude Opus, yes"
        );
        assert_eq!(fixed.words.last().unwrap().start, 5.0);
        assert_eq!(transcript.replace("nothing", "x"), 0);
        assert_eq!(transcript.replace("", "x"), 0);
        // What is put there can contain what was looked for.
        assert_eq!(transcript.replace("yes", "yes yes"), 1);
    }

    #[test]
    fn phrases_are_short_and_even() {
        let said = transcripts(vec![segment("Yes. a b c d e f g", 0.0, 0.5)]);
        let lines = track(vec![clip(0.0, 0.0, 10.0)]).lines(&said);
        let phrases: Vec<_> = phrases(&lines, 6).into_iter().map(|p| p.text).collect();
        assert_eq!(phrases, ["Yes.", "a b c d", "e f g"]);
    }

    #[test]
    fn languages_without_spaces_get_none() {
        let mut spoken = segment("今日 は 晴れ", 0.0, 1.0);
        spoken.text = "今日は晴れ".into();
        let said = transcripts(vec![spoken]);
        let lines = track(vec![clip(0.0, 0.0, 2.0)]).lines(&said);
        assert_eq!(lines[0].text, "今日は");
        assert_eq!(phrases(&lines, 6)[0].text, "今日は");
    }

    #[test]
    fn words_are_found_across_lines() {
        let said = transcripts(vec![
            segment("Well, what does", 0.0, 1.0),
            segment("it cost? Pricing is next.", 3.0, 1.0),
        ]);
        let lines = track(vec![clip(0.0, 0.0, 10.0)]).lines(&said);
        let at = |text: &str| -> Vec<(usize, f64, f64)> {
            let found = search(&lines, text);
            found.iter().map(|f| (f.line, f.start, f.end)).collect()
        };
        assert_eq!(at("DOES it, cost"), [(0, 2.0, 5.0)]);
        assert_eq!(at("pric"), [(1, 5.0, 6.0)]);
        assert_eq!(at("pric is"), []);
        assert_eq!(at("ell"), [(0, 0.0, 3.0)]);
        assert_eq!(at("?"), []);
    }

    #[test]
    fn speakers_can_be_renamed() {
        let mut transcript = Transcript {
            language: None,
            segments: vec![segment("a", 0.0, 1.0), segment("b", 1.0, 1.0)],
        };
        transcript.segments[1].speaker = Some("A".into());
        assert_eq!(transcript.rename_speaker("A", " Mia "), 1);
        assert_eq!(transcript.speakers(), ["Mia"]);
        assert_eq!(transcript.rename_speaker("A", "Tom"), 0);
    }

    #[test]
    fn passages_only_have_what_is_still_there() {
        let sentences = ["One.", "Two.", "Three.", "Four.", "Five.", "Six."];
        let segments = sentences.iter().enumerate();
        let segments = segments.map(|(i, text)| segment(text, i as f64 * 2.0, 1.0));
        let said = transcripts(segments.collect());
        let texts = |clips: Vec<Clip>| -> Vec<String> {
            let lines = track(clips).lines(&said);
            let passages = passages(&lines, &said).into_iter();
            passages.map(|p| text_of(&lines[p])).collect()
        };
        let whole = texts(vec![clip(0.0, 0.0, 12.0)]);
        assert_eq!(whole, ["One. Two. Three. Four.", "Five. Six."]);
        // The second sentence is cut out, and the fifth is said again.
        let cut = texts(vec![
            clip(0.0, 0.0, 2.0),
            clip(2.0, 4.0, 12.0),
            clip(10.0, 8.0, 10.0),
        ]);
        assert_eq!(cut, ["One. Three. Four.", "Five. Six.", "Five."]);
        let long = transcripts(vec![
            segment(&"word ".repeat(200), 0.0, 0.1),
            segment("Short.", 30.0, 1.0),
        ]);
        let lines = track(vec![clip(0.0, 0.0, 40.0)]).lines(&long);
        let found = passages(&lines, &long);
        assert_eq!(found.len(), 2);
    }
}
