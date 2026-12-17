//! Exports a project from the command line.

use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;

use ave_core::model::Timeline;
use ave_export::{ExportOptions, export};
use ave_media::Quality;
use ave_store::Library;

const USAGE: &str = "\
Usage:
  ave-export --library <folder> --project <id> [options] <output>
  ave-export --timeline <file.json> --media <folder> [options] <output>

The output name decides the format: .mp4, .mov, .mkv or .webm.

Options:
  --size <width>x<height>      Default: the project's size
  --quality high|medium|low    Default: medium
  --allow-missing              Leave out graphics that this version does not
                               know, instead of stopping";

struct Request {
    timeline: Timeline,
    /// Finds media files by name.
    locate: Box<dyn Fn(&str) -> PathBuf + Send + Sync>,
    output: PathBuf,
    options: ExportOptions,
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let request = read_arguments(std::env::args().skip(1))?;
    let started = Instant::now();
    let live = std::io::stderr().is_terminal();
    let (mut frames, mut shown) = (0, 0);
    let progress = |done: u64, total: u64| {
        frames = total;
        let percent = done * 100 / total;
        if live && percent != shown {
            shown = percent;
            eprint!("\rExporting: {percent}%");
            let _ = std::io::stderr().flush();
        }
        true
    };
    let result = export(
        &request.timeline,
        request.locate,
        &request.output,
        &request.options,
        progress,
    );
    if live {
        eprintln!();
    }
    result.map_err(|e| e.to_string())?;
    let seconds = started.elapsed().as_secs_f64();
    println!(
        "Wrote {} in {seconds:.1} s ({frames} frames, {:.0} per second)",
        request.output.display(),
        frames as f64 / seconds
    );
    Ok(())
}

fn read_arguments(mut arguments: impl Iterator<Item = String>) -> Result<Request, String> {
    let (mut library, mut project, mut timeline, mut media, mut output) =
        (None, None, None, None, None);
    let mut options = ExportOptions::default();
    while let Some(argument) = arguments.next() {
        let mut value = || {
            arguments
                .next()
                .ok_or(format!("{argument} needs a value\n\n{USAGE}"))
        };
        match argument.as_str() {
            "--library" => library = Some(PathBuf::from(value()?)),
            "--project" => project = Some(value()?),
            "--timeline" => timeline = Some(PathBuf::from(value()?)),
            "--media" => media = Some(PathBuf::from(value()?)),
            "--size" => options.size = Some(parse_size(&value()?)?),
            "--quality" => {
                options.quality = match value()?.as_str() {
                    "high" => Quality::High,
                    "medium" => Quality::Medium,
                    "low" => Quality::Low,
                    other => return Err(format!("Unknown quality: {other}")),
                }
            }
            "--allow-missing" => options.allow_missing = true,
            name if name.starts_with("--") => {
                return Err(format!("Unknown option: {name}\n\n{USAGE}"));
            }
            name if output.is_none() => output = Some(PathBuf::from(name)),
            name => return Err(format!("Unexpected: {name}\n\n{USAGE}")),
        }
    }
    let output = output.ok_or(USAGE)?;
    let (timeline, locate) = match (library, project, timeline, media) {
        (Some(folder), Some(project), None, None) => from_library(&folder, &project)?,
        (None, None, Some(file), Some(media)) => from_file(&file, media)?,
        _ => return Err(USAGE.into()),
    };
    Ok(Request {
        timeline,
        locate,
        output,
        options,
    })
}

type Source = (Timeline, Box<dyn Fn(&str) -> PathBuf + Send + Sync>);

fn from_file(file: &Path, media: PathBuf) -> Result<Source, String> {
    let describe = |e: &dyn std::fmt::Display| format!("Could not read {}: {e}", file.display());
    let text = std::fs::read(file).map_err(|e| describe(&e))?;
    let timeline = serde_json::from_slice(&text).map_err(|e| describe(&e))?;
    Ok((timeline, Box::new(move |name| media.join(name))))
}

fn parse_size(text: &str) -> Result<(u32, u32), String> {
    text.split_once('x')
        .and_then(|(w, h)| Some((w.parse().ok()?, h.parse().ok()?)))
        .ok_or(format!("Not a size like 1920x1080: {text}"))
}

fn from_library(folder: &Path, project: &str) -> Result<Source, String> {
    let library = Library::open(folder).map_err(|e| e.to_string())?;
    let timeline = library
        .open_project(project)
        .map_err(|e| e.to_string())?
        .timeline;
    let media = library.file_path("");
    Ok((timeline, Box::new(move |name| media.join(name))))
}
