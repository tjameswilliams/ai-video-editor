//! Newer versions of the app, as its website announces them.

use std::time::Duration;

use ave_ai::Cancel;
use serde::Deserialize;

use crate::comfy::block_on;

/// Where the website tells its newest version.
pub const FEED: &str = "https://getaivideoeditor.com/latest.json";
const PAGE: &str = "https://getaivideoeditor.com/download";
const PATIENCE: Duration = Duration::from_secs(10);

/// A version that is newer than this one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Update {
    pub version: String,
    /// The page to get it from.
    pub page: String,
}

#[derive(Deserialize)]
struct Announced {
    version: String,
    url: Option<String>,
}

/// Asks the website for a version newer than `current`. Nothing is told to it.
pub fn newer(feed: &str, current: &str, cancel: &Cancel) -> Result<Option<Update>, String> {
    let ask = async {
        let client = reqwest::Client::builder().timeout(PATIENCE).build()?;
        let answer = client.get(feed).send().await?.error_for_status()?;
        answer.json::<Announced>().await
    };
    let announced = block_on(async {
        tokio::select! {
            () = cancel.cancelled() => Err("cancelled".into()),
            announced = ask => announced.map_err(|e| e.to_string()),
        }
    })
    .map_err(|e| e.to_string())??;
    Ok(compare(announced, current))
}

fn compare(announced: Announced, current: &str) -> Option<Update> {
    let newest = numbers(&announced.version)?;
    (newest > numbers(current)?).then(|| Update {
        version: newest.map(|n| n.to_string()).join("."),
        page: announced
            .url
            .filter(|url| url.starts_with("https://"))
            .unwrap_or(PAGE.into()),
    })
}

/// "1.2.3", with or without a "v". Nothing for anything else.
fn numbers(version: &str) -> Option<[u32; 3]> {
    let version = version.trim();
    let parts = version.strip_prefix('v').unwrap_or(version).split('.');
    let numbers: Result<Vec<u32>, _> = parts.map(str::parse).collect();
    numbers.ok()?.try_into().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offered(version: &str, url: Option<&str>) -> Option<Update> {
        let announced = Announced {
            version: version.into(),
            url: url.map(Into::into),
        };
        compare(announced, "0.9.2")
    }

    #[test]
    fn only_newer_versions_are_offered() {
        for same_or_older in [
            "0.9.2", "0.9.1", "0.8.10", "v0.9.2", "", "soon", "1", "1.x.0",
        ] {
            assert_eq!(offered(same_or_older, None), None, "{same_or_older}");
        }
        for newer in ["0.9.10", "0.10.0", "1.0.0"] {
            assert_eq!(offered(newer, None).unwrap().version, newer);
        }
    }

    #[test]
    fn only_secure_pages_are_opened() {
        let page = |url| offered("1.0.0", url).unwrap().page;
        assert_eq!(
            page(Some("https://example.com/get")),
            "https://example.com/get"
        );
        assert_eq!(page(Some("file:///Applications")), PAGE);
        assert_eq!(page(None), PAGE);
    }
}
