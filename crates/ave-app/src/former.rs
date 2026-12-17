//! What programs ask for that were written for the app before this one, such as
//! Asset Studio. Its tools had other names, and answered in JSON.

use std::fs;
use std::path::{Path, PathBuf};

use ave_ai::Output;
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use serde_json::{Value, json};

/// The setting with the files of finished exports, the newest first.
pub const EXPORTS: &str = "exports";
/// So many are remembered.
const MOST_EXPORTS: usize = 100;

/// A tool of today with what it takes, for one of before.
pub fn translate(tool: &str, input: &Value) -> Option<(&'static str, Value)> {
    let today = match tool {
        "set_active_project" => "use_project",
        "clone_project" => "copy_project",
        "send_message" => "ask_agent",
        _ => return None,
    };
    let mut input = input.clone();
    if let Some(fields) = input.as_object_mut() {
        for (before, now) in [("project_id", "project"), ("image_paths", "files")] {
            if let Some(value) = fields.remove(before) {
                fields.insert(now.into(), value);
            }
        }
    }
    Some((today, input))
}

/// Pictures that came in a message itself become files, like those with a path.
pub fn unpack(
    input: &mut Value,
    keep: impl Fn(&str, &[u8]) -> Result<PathBuf, String>,
) -> Result<(), String> {
    let Some(fields) = input.as_object_mut() else {
        return Ok(());
    };
    let Some(Value::Array(pictures)) = fields.remove("images_base64") else {
        return Ok(());
    };
    let mut files = match fields.remove("image_paths") {
        Some(Value::Array(files)) => files,
        _ => vec![],
    };
    for (at, picture) in pictures.iter().enumerate() {
        let data = picture["data"].as_str().unwrap_or_default();
        let data = BASE64_STANDARD.decode(data);
        let data = data.ok().filter(|data| !data.is_empty());
        let data = data.ok_or_else(|| format!("Picture {} is not valid base64", at + 1))?;
        let kind = picture["media_type"].as_str().unwrap_or("image/png");
        let ending = kind.rsplit('/').next().unwrap_or("png");
        let usual = format!("picture-{}.{ending}", at + 1);
        let name = picture["name"].as_str().unwrap_or(&usual);
        files.push(json!(keep(name, &data)?));
    }
    fields.insert("image_paths".into(), files.into());
    Ok(())
}

/// Puts an answer in the words that such a program expects.
pub fn answer(tool: &str, project: &str, output: Output) -> Output {
    match tool {
        // There is one run for each project, so it goes by the same id.
        "send_message" => {
            let run = (!project.is_empty()).then_some(project);
            in_json(&json!({"run_id": run, "note": output.text}))
        }
        _ => output,
    }
}

/// Tells about finished exports. Nothing if it is another tool.
pub fn exports(
    tool: &str,
    input: &Value,
    read: impl FnOnce() -> Result<Vec<PathBuf>, String>,
    link: impl Fn(&Path) -> String,
) -> Option<Result<Output, String>> {
    let told = match tool {
        "list_outputs" => read().and_then(|files| list(input, &files, link)),
        "get_output" => read().and_then(|files| find(input, &files, link)),
        _ => return None,
    };
    Some(told.map(|told| in_json(&told)))
}

fn list(input: &Value, files: &[PathBuf], link: impl Fn(&Path) -> String) -> Result<Value, String> {
    if input["type"].as_str().is_some_and(|kind| kind != "export") {
        return Err("Only exports are listed here. Use list_media for other files".into());
    }
    let most = input["limit"].as_u64().unwrap_or(20).max(1) as usize;
    let files = files.iter().filter(|file| file.is_file());
    let files: Vec<Value> = files.take(most).map(|file| entry(file, &link)).collect();
    Ok(json!({"outputs": files}))
}

fn find(input: &Value, files: &[PathBuf], link: impl Fn(&Path) -> String) -> Result<Value, String> {
    let name = input["file_name"].as_str().unwrap_or_default();
    let is_it = |file: &&PathBuf| file.file_name().is_some_and(|n| n == name) && file.is_file();
    let file = files.iter().find(is_it);
    file.map(|file| entry(file, &link)).ok_or_else(|| {
        format!("There is no export {name:?}. Use list_outputs to see what there is")
    })
}

fn entry(file: &Path, link: impl Fn(&Path) -> String) -> Value {
    json!({
        "type": "export",
        "file_name": file.file_name().unwrap_or_default().to_string_lossy(),
        "file_path": file.to_string_lossy(),
        "http_url": link(file),
        "size": fs::metadata(file).map(|m| m.len()).unwrap_or_default(),
    })
}

/// Remembers a finished export. False if it was the last one already.
pub fn remember(files: &mut Vec<PathBuf>, file: &Path) -> bool {
    if files.first().is_some_and(|last| last == file) {
        return false;
    }
    files.retain(|known| known != file);
    files.insert(0, file.into());
    files.truncate(MOST_EXPORTS);
    true
}

fn in_json(value: &Value) -> Output {
    value.to_string().into()
}
