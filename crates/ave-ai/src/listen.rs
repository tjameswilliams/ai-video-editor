//! Having a service write down what is said in a sound file.

use std::path::Path;
use std::time::Duration;

use ave_core::transcript::{Segment, Transcript, Word};
use reqwest::StatusCode;
use reqwest::multipart::{Form, Part};
use serde_json::Value;
use tokio::time::sleep;

use crate::ask::{
    Cancel, Error, RETRIES, client, is_busy, message_in, run, unreachable, wait_before_retry,
    with_bearer,
};
use crate::settings::Model;

/// Nothing is heard from a service until all is done. Local ones on slow
/// computers take as long as the sound.
const SILENCE: Duration = Duration::from_secs(1200);
/// When words come without sentences, a pause this long starts another one.
const PAUSE: f64 = 0.8;
/// The most words in such a sentence.
const MOST_WORDS: usize = 24;

/// Sends a sound file of at most 25 MB to a service that works like
/// `audio/transcriptions` of OpenAI. Call it from a thread that may be busy for
/// minutes. `language` is a code such as `en`, or nothing to have it guessed.
pub fn listen(
    model: &Model,
    key: &str,
    sound: &Path,
    language: Option<&str>,
    cancel: &Cancel,
) -> Result<Transcript, Error> {
    let name = sound.file_name().unwrap_or_default().to_string_lossy();
    let sound = std::fs::read(sound).map_err(|e| Error::Broken(e.to_string()))?;
    run(cancel, async {
        let client = client(SILENCE).map_err(|e| unreachable(model, e))?;
        let address = model.address_of("audio/transcriptions");
        let mut wish = Wish::for_model(&model.model);
        let mut retries = 0;
        loop {
            let file = Part::bytes(sound.clone()).file_name(name.to_string());
            let mut form = wish.form().text("model", model.model.clone());
            if let Some(language) = language {
                form = form.text("language", language.to_string());
            }
            let post = client.post(&address).multipart(form.part("file", file));
            let response = with_bearer(post, key).send().await;
            let response = response.map_err(|e| unreachable(model, e))?;
            let status = response.status();
            let wait = wait_before_retry(&response, retries);
            let text = response.text().await.map_err(|e| unreachable(model, e))?;
            if status.is_success() {
                let answer = serde_json::from_str(&text).ok();
                let heard = answer.as_ref().and_then(read);
                return heard.ok_or_else(|| {
                    let what = "it has no times of what was said";
                    Error::Broken(what.into())
                });
            }
            let message = message_in(&text);
            if status == StatusCode::BAD_REQUEST && wish.give_in(&message) {
                continue;
            }
            match wait.filter(|_| is_busy(status) && retries < RETRIES) {
                Some(wait) => sleep(wait).await,
                None => {
                    return Err(Error::Failed {
                        status: status.as_u16(),
                        message,
                    });
                }
            }
            retries += 1;
        }
    })
}

/// How detailed the answer should be.
#[derive(Clone, Copy, PartialEq)]
enum Wish {
    /// With the time of every word.
    Words,
    Sentences,
    /// With who says what.
    Speakers,
}

impl Wish {
    fn for_model(model: &str) -> Self {
        // These refuse to tell the times of words.
        match model.to_lowercase().contains("diarize") {
            true => Self::Speakers,
            false => Self::Words,
        }
    }

    fn form(self) -> Form {
        let form = Form::new();
        match self {
            Self::Speakers => form
                .text("response_format", "diarized_json")
                .text("chunking_strategy", "auto"),
            Self::Sentences => form.text("response_format", "verbose_json"),
            Self::Words => form
                .text("response_format", "verbose_json")
                .text("timestamp_granularities[]", "word")
                .text("timestamp_granularities[]", "segment"),
        }
    }

    /// Asks for less if that is what an error is about.
    fn give_in(&mut self, message: &str) -> bool {
        let gives_in = *self == Self::Words && message.contains("timestamp_granularities");
        if gives_in {
            *self = Self::Sentences;
        }
        gives_in
    }
}

fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite())
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(String::from)
}

/// Services number speakers or call them by letters.
fn speaker(value: &Value) -> Option<String> {
    let name = text(value).or_else(|| Some(value.as_u64()?.to_string()))?;
    match name.trim() {
        "" => None,
        name if name.chars().count() < 3 => Some(format!("Speaker {name}")),
        name => Some(name.into()),
    }
}

/// Reads an answer, also in the forms of Deepgram and AssemblyAI, which some
/// pass on. Nothing if there are no times in it.
fn read(answer: &Value) -> Option<Transcript> {
    let deepgram = &answer["results"]["channels"][0]["alternatives"][0]["words"];
    let mut transcript = Transcript {
        language: text(&answer["language"]),
        segments: if let Some(segments) = answer["segments"].as_array() {
            let words = words(&answer["words"], 1.0);
            let words = words.into_iter().map(|(word, _)| word).collect();
            with_words(segments.iter().filter_map(|s| segment(s, 1.0)), words)
        } else if let Some(utterances) = answer["utterances"].as_array() {
            // AssemblyAI counts milliseconds.
            let all = utterances.iter().filter_map(|s| segment(s, 0.001));
            all.collect()
        } else if deepgram.is_array() {
            sentences(words(deepgram, 1.0))
        } else if answer["words"].is_array() {
            sentences(words(&answer["words"], 1.0))
        } else if text(&answer["text"])?.trim().is_empty() {
            vec![]
        } else {
            return None;
        },
    };
    transcript.tidy();
    Some(transcript)
}

fn segment(value: &Value, unit: f64) -> Option<Segment> {
    let words = words(&value["words"], unit).into_iter();
    Some(Segment {
        text: text(&value["text"])?,
        start: number(&value["start"])? * unit,
        end: number(&value["end"])? * unit,
        speaker: speaker(&value["speaker"]),
        words: words.map(|(word, _)| word).collect(),
    })
}

/// Words with who says them.
fn words(value: &Value, unit: f64) -> Vec<(Word, Option<String>)> {
    let words = value.as_array().into_iter().flatten();
    let words = words.filter_map(|word| {
        let spoken = ["punctuated_word", "word", "text"];
        let word = (
            Word {
                text: spoken.iter().find_map(|key| text(&word[key]))?,
                start: number(&word["start"])? * unit,
                end: number(&word["end"])? * unit,
            },
            speaker(&word["speaker"]),
        );
        Some(word)
    });
    words.collect()
}

/// Puts words that are listed apart into the segments they belong to.
fn with_words(segments: impl Iterator<Item = Segment>, words: Vec<Word>) -> Vec<Segment> {
    let mut segments: Vec<Segment> = segments.collect();
    for word in words {
        let middle = f64::midpoint(word.start, word.end);
        let away = |s: &Segment| (s.start - middle).max(middle - s.end).max(0.0);
        let nearest = segments
            .iter_mut()
            .min_by(|a, b| away(a).total_cmp(&away(b)));
        if let Some(segment) = nearest {
            segment.words.push(word);
        }
    }
    segments
}

/// Makes sentences of words.
fn sentences(words: Vec<(Word, Option<String>)>) -> Vec<Segment> {
    let mut segments: Vec<Segment> = vec![];
    for (word, speaker) in words {
        let goes_on = segments.last_mut().filter(|s| {
            !s.text.ends_with(['.', '?', '!'])
                && s.speaker == speaker
                && word.start - s.end < PAUSE
                && s.words.len() < MOST_WORDS
        });
        if let Some(segment) = goes_on {
            segment.text += " ";
            segment.text += word.text.trim();
            segment.end = word.end;
            segment.words.push(word);
            continue;
        }
        segments.push(Segment {
            text: word.text.trim().into(),
            start: word.start,
            end: word.end,
            speaker,
            words: vec![word],
        });
    }
    segments
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn listed_words_go_to_their_segments() {
        let transcript = read(&json!({
            "language": "english",
            "text": "Hello there. How are you?",
            "segments": [
                {"start": 0.0, "end": 1.0, "text": " Hello there."},
                {"start": 1.0, "end": 2.5, "text": " How are you?"},
                {"start": 3.0, "end": 4.0, "text": " "},
            ],
            "words": [
                {"word": "Hello", "start": 0.0, "end": 0.4},
                {"word": "there", "start": 0.4, "end": 1.1},
                {"word": "How", "start": 1.1, "end": 1.4},
                {"word": "are", "start": 1.4, "end": 1.6},
                {"word": "you", "start": 2.4, "end": 2.8},
            ],
        }))
        .unwrap();
        assert_eq!(transcript.language.as_deref(), Some("english"));
        let [first, second] = &transcript.segments[..] else {
            panic!("{transcript:?}");
        };
        let texts =
            |s: &Segment| -> Vec<String> { s.words.iter().map(|w| w.text.clone()).collect() };
        assert_eq!(texts(first), ["Hello", "there."]);
        assert_eq!(texts(second), ["How", "are", "you?"]);
    }

    #[test]
    fn other_forms_are_read_too() {
        let word = |word: &str, start: f64, speaker: u64| json!({"word": word, "punctuated_word": word, "start": start, "end": start + 0.2, "speaker": speaker});
        let words = [
            word("Yes.", 0.0, 0),
            word("Right", 0.3, 0),
            word("so", 0.6, 1),
        ];
        let transcript = read(&json!({
            "results": {"channels": [{"alternatives": [{"words": words}]}]},
        }));
        let segments = transcript.unwrap().segments;
        let texts: Vec<_> = segments.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(texts, ["Yes.", "Right", "so"]);
        assert_eq!(segments[2].speaker.as_deref(), Some("Speaker 1"));

        let transcript = read(&json!({"utterances": [
            {"speaker": "A", "text": "Hi", "start": 1500, "end": 2000},
        ]}));
        let segment = &transcript.unwrap().segments[0];
        assert_eq!((segment.start, segment.end), (1.5, 2.0));

        assert_eq!(read(&json!({"text": "No times"})), None);
        assert_eq!(read(&json!({"text": ""})), Some(Transcript::default()));
    }
}
