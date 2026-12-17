//! Searches the web, reads its pages and downloads files from it.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use ave_ai::Cancel;
use dom_smoothie::Readability;
use dom_smoothie::dom_query::{Document, Selection};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, CONTENT_TYPE};
use reqwest::redirect::Policy;
use reqwest::{Client, Response, StatusCode, Url};
use serde_json::Value;
use tokio::io::AsyncWriteExt;

use crate::comfy::block_on;

/// What sites see. It does not pretend to be a browser.
const NAME: &str = "Mozilla/5.0 (compatible; video editor)";
const BRAVE: &str = "https://api.search.brave.com";
const DUCK: &str = "https://html.duckduckgo.com";
const CONNECTING: Duration = Duration::from_secs(15);
/// Without anything new for this long, a site is given up.
const SILENCE: Duration = Duration::from_secs(30);
const MOST_REDIRECTS: usize = 10;
pub(crate) const LARGEST_PAGE: u64 = 10 << 20;
/// Less than this is no article, but a menu or a notice.
const SHORTEST_ARTICLE: usize = 100;
const MOST_PICTURES: usize = 12;

/// Which service searches.
#[derive(Debug, Clone, Default)]
pub struct Searcher {
    /// The key of Brave. Without one, DuckDuckGo is asked.
    pub key: Option<String>,
    /// Another address for both, for tests.
    pub address: Option<String>,
}

/// Something that was found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    pub title: String,
    pub address: String,
    pub about: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Page {
    /// Where it was in the end.
    pub address: String,
    pub title: String,
    pub author: Option<String>,
    pub published: Option<String>,
    /// What is in it, as Markdown.
    pub text: String,
    pub pictures: Vec<Picture>,
    /// The words of links, and where they lead.
    pub links: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Picture {
    /// What it shows, if the page tells that.
    pub about: String,
    pub address: String,
    /// Often a larger one, or a page about it.
    pub leads_to: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetched {
    /// The kind that the site tells, such as `image/png`.
    pub kind: String,
    /// The last part of the address, without its extension.
    pub name: String,
}

impl Searcher {
    pub fn search(&self, words: &str, most: usize, cancel: &Cancel) -> Result<Vec<Place>, String> {
        until(cancel, async {
            match &self.key {
                Some(key) => self.brave(words, most, key).await,
                None => self.duck(words, most).await,
            }
        })
    }

    async fn brave(&self, words: &str, most: usize, key: &str) -> Result<Vec<Place>, String> {
        let base = self.address.as_deref().unwrap_or(BRAVE);
        let count = most.to_string();
        let query = [("q", words), ("count", &count)];
        let url = Url::parse_with_params(&format!("{base}/res/v1/web/search"), query);
        let url = url.map_err(|e| e.to_string())?;
        let request = client()?.get(url).header(ACCEPT, "application/json");
        let answer = request.header("X-Subscription-Token", key).send().await;
        let answer = answer.map_err(|e| failed(&e))?;
        match answer.status() {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::UNPROCESSABLE_ENTITY => {
                return Err("Brave did not accept the API key for searching".into());
            }
            StatusCode::PAYMENT_REQUIRED | StatusCode::TOO_MANY_REQUESTS => {
                return Err(
                    "Brave allows no more searches now. The limit can be changed in the account there"
                        .into(),
                );
            }
            status if !status.is_success() => return Err(format!("Brave answered with {status}")),
            _ => {}
        }
        let found: Value = answer.json().await.map_err(|e| failed(&e))?;
        let found = found["web"]["results"].as_array().into_iter().flatten();
        let places = found.map(|place| {
            let part = |name: &str| plain(place[name].as_str().unwrap_or_default());
            Place {
                title: part("title"),
                address: place["url"].as_str().unwrap_or_default().into(),
                about: part("description"),
            }
        });
        Ok(places.take(most).collect())
    }

    async fn duck(&self, words: &str, most: usize) -> Result<Vec<Place>, String> {
        let base = self.address.as_deref().unwrap_or(DUCK);
        let url = Url::parse_with_params(&format!("{base}/html/"), [("q", words)]);
        let url = url.map_err(|e| e.to_string())?;
        let request = client()?.get(url).header(ACCEPT, "text/html");
        let answer = request.header(ACCEPT_LANGUAGE, "en-US,en;q=0.9").send();
        let answer = answer.await.map_err(|e| failed(&e))?;
        let status = answer.status();
        let html = answer.text().await.map_err(|e| failed(&e))?;
        // It wants to see a person solve a puzzle.
        if status == StatusCode::ACCEPTED || html.contains("anomaly-modal") {
            return Err("DuckDuckGo often refuses programs after a few searches, and does so now. Do not search again soon. Searching works well with a key of Brave: people can enter one under \"Web...\" in the app menu".into());
        }
        if !status.is_success() {
            return Err(format!("DuckDuckGo answered with {status}"));
        }
        Ok(ducks(&html, most))
    }
}

/// The results on a page of DuckDuckGo.
fn ducks(html: &str, most: usize) -> Vec<Place> {
    let page = Document::from(html);
    let mut places = vec![];
    for result in page.select(".result").iter() {
        let link = result.select(".result__a").first();
        let address = link.attr("href").unwrap_or_default().to_string();
        let address = real_address(&address);
        // The others are advertisements, which lead through its own pages.
        let is_place = address.starts_with("http") && !address.contains("duckduckgo.com/y.js");
        let title = tidy(&link.text());
        if is_place && !title.is_empty() {
            let about = tidy(&result.select(".result__snippet").first().text());
            places.push(Place {
                title,
                address,
                about,
            });
        }
        if places.len() == most {
            break;
        }
    }
    places
}

/// Links lead over its own site, with the real address behind `uddg`.
fn real_address(link: &str) -> String {
    let base = Url::parse(DUCK).expect("it is an address");
    let Ok(url) = base.join(link) else {
        return String::new();
    };
    let real = url.query_pairs().find(|(name, _)| name == "uddg");
    real.map_or(url.to_string(), |(_, real)| real.into_owned())
}

/// Reads what a page is about, without its menus and advertisements.
pub fn read_page(address: &str, cancel: &Cancel) -> Result<Page, String> {
    until(cancel, async {
        let answer = ask(address, "text/html,application/xhtml+xml,text/plain;q=0.9").await?;
        let kind = kind_of(&answer);
        let is_text = kind.is_empty() || kind.starts_with("text/") || kind.contains("html");
        if !is_text && !kind.contains("json") && !kind.contains("xml") {
            return Err(format!("This is a file of the kind {kind}, not a page"));
        }
        if answer.content_length().is_some_and(|l| l > LARGEST_PAGE) {
            return Err("This page is too large".into());
        }
        let address = answer.url().to_string();
        let text = answer.text().await.map_err(|e| failed(&e))?;
        Ok(match kind.contains("html") || kind.is_empty() {
            true => page(address, &text),
            false => Page {
                title: address.clone(),
                address,
                text,
                ..Page::default()
            },
        })
    })
}

fn page(address: String, html: &str) -> Page {
    let article = Readability::new(html, Some(&address), None);
    let article = article.and_then(|mut reader| reader.parse()).ok();
    let article = article.filter(|a| a.text_content.trim().chars().count() >= SHORTEST_ARTICLE);
    let Some(article) = article else {
        let whole = Document::from(html);
        for part in ["script", "style", "noscript", "iframe", "svg", "template"] {
            whole.select(part).remove();
        }
        let title = tidy(&whole.select("title").first().text());
        let mut page = contents(&whole, None, address);
        if !title.is_empty() {
            page.title = title;
        }
        return page;
    };
    let part = Document::from(&*article.content);
    Page {
        title: article.title,
        author: article.byline.filter(|by| !by.trim().is_empty()),
        published: article.published_time,
        ..contents(&part, article.image.as_deref(), address)
    }
}

/// The text, links and pictures in a part of a page. `main` is the picture that
/// the page is shared with.
pub(crate) fn contents(part: &Document, main: Option<&str>, address: String) -> Page {
    let base = Url::parse(&address).ok();
    let full = |link: &str| {
        let full = base.as_ref()?.join(link).ok()?;
        full.scheme().starts_with("http").then(|| full.to_string())
    };
    let mut pictures: Vec<Picture> = vec![];
    let mut add = |picture: Picture| {
        let is_new = pictures
            .iter()
            .all(|known| known.address != picture.address);
        if pictures.len() < MOST_PICTURES && is_new {
            pictures.push(picture);
        }
    };
    if let Some(main) = main.and_then(full) {
        add(Picture {
            about: "The main picture".into(),
            address: main,
            leads_to: None,
        });
    }
    let mut around: HashMap<String, String> = HashMap::new();
    for link in part.select("a[href]").iter() {
        for picture in link.select("img[src]").iter() {
            let read = |from: &Selection, name| from.attr(name).unwrap_or_default().to_string();
            around.insert(read(&picture, "src"), read(&link, "href"));
        }
    }
    for picture in part.select("img[src]").iter() {
        let source = picture.attr("src").unwrap_or_default();
        if let Some(address) = full(&source) {
            let link = around.get(&*source);
            add(Picture {
                about: tidy(&picture.attr("alt").unwrap_or_default()),
                address,
                leads_to: link.and_then(|link| full(link)),
            });
        }
    }
    let mut links: Vec<(String, String)> = vec![];
    for link in part.select("a[href]").iter() {
        let href = link.attr("href").unwrap_or_default();
        let words = tidy(&link.text());
        // Those to a place on the same page, such as a note, lead nowhere new.
        if let Some(to) = full(&href).filter(|_| !href.starts_with('#') && !words.is_empty())
            && links.iter().all(|(_, known)| *known != to)
        {
            links.push((words, to));
        }
    }
    // In the text itself, addresses would take more room than the words.
    part.select("img, sup a[href^='#']").remove();
    part.select("body").strip_elements(&["a"]);
    Page {
        title: address.clone(),
        text: lines(&part.md(None)),
        pictures,
        links,
        address,
        ..Page::default()
    }
}

/// Downloads a file that is not larger than `most` bytes.
pub fn download(address: &str, to: &Path, most: u64, cancel: &Cancel) -> Result<Fetched, String> {
    until(cancel, async {
        let answer = ask(address, "*/*").await?;
        let kind = kind_of(&answer);
        let name = name_of(answer.url());
        save(answer, to, most).await?;
        Ok(Fetched { kind, name })
    })
}

/// Writes an answer to a file.
pub(crate) async fn save(mut answer: Response, to: &Path, most: u64) -> Result<(), String> {
    let large = || format!("This is larger than {} MB", most >> 20);
    if answer.content_length().is_some_and(|l| l > most) {
        return Err(large());
    }
    let wrong = |e: std::io::Error| e.to_string();
    let mut file = tokio::fs::File::create(to).await.map_err(wrong)?;
    let mut size = 0;
    while let Some(part) = answer.chunk().await.map_err(|e| failed(&e))? {
        size += part.len() as u64;
        if size > most {
            return Err(large());
        }
        file.write_all(&part).await.map_err(wrong)?;
    }
    file.flush().await.map_err(wrong)
}

fn name_of(url: &Url) -> String {
    let last = url.path_segments().and_then(|mut parts| parts.next_back());
    let last = last.unwrap_or_default();
    // Written with %20 and the like.
    let last = Url::parse(&format!("x:/?{}", last.replace('+', "%2B")));
    let last = last.map(|u| u.query_pairs().next().map(|(name, _)| name.into_owned()));
    let last = last.ok().flatten().unwrap_or_default();
    let stem = Path::new(&last).file_stem().unwrap_or_default();
    stem.to_string_lossy().into_owned()
}

/// Gets something from an address that may come from a model or a page.
pub(crate) async fn ask(address: &str, accepts: &str) -> Result<Response, String> {
    let url = web_address(address)?;
    let request = client()?.get(url).header(ACCEPT, accepts);
    let answer = request.header(ACCEPT_LANGUAGE, "en-US,en;q=0.9").send();
    let answer = answer.await.map_err(|e| failed(&e))?;
    match answer.status() {
        status if status.is_success() => Ok(answer),
        StatusCode::NOT_FOUND | StatusCode::GONE => Err("There is nothing at this address".into()),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
            Err("The site does not let programs read this. Try another source".into())
        }
        status => Err(format!("The site answered with {status}")),
    }
}

pub(crate) fn kind_of(answer: &Response) -> String {
    let kind = answer.headers().get(CONTENT_TYPE);
    let kind = kind.and_then(|kind| kind.to_str().ok()).unwrap_or_default();
    let kind = kind.split(';').next().unwrap_or_default();
    kind.trim().to_ascii_lowercase()
}

/// Runs something until it is done or stopped.
pub(crate) fn until<T>(
    cancel: &Cancel,
    work: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    block_on(async {
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err("Stopped".into()),
            done = work => done,
        }
    })
    .map_err(|e| e.to_string())?
}

pub(crate) fn failed(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "The site does not answer".into();
    }
    // The reason is at the bottom, below several that say nothing.
    let mut reason: &dyn std::error::Error = error;
    while let Some(below) = reason.source() {
        reason = below;
    }
    if reason.to_string().contains("lookup address") {
        return "There is no site at this address, or this computer is offline".into();
    }
    format!("The site cannot be reached: {reason}")
}

/// A client that only goes to the web. Addresses come from models, which read
/// them on pages, so they must not lead to this computer or its network.
pub(crate) fn client() -> Result<Client, String> {
    let follow = Policy::custom(|attempt| {
        if attempt.previous().len() > MOST_REDIRECTS {
            return attempt.error("it leads from one address to the next without an end");
        }
        match allowed(attempt.url()) {
            Ok(()) => attempt.follow(),
            Err(why) => attempt.error(why),
        }
    });
    Client::builder()
        .user_agent(NAME)
        .connect_timeout(CONNECTING)
        .read_timeout(SILENCE)
        .redirect(follow)
        .dns_resolver(Arc::new(OnlyWeb))
        .build()
        .map_err(|e| e.to_string())
}

const INSIDE: &str = "it is on this computer or in its own network, which is not the web";

pub(crate) fn web_address(address: &str) -> Result<Url, String> {
    let url = Url::parse(address.trim());
    let url = url.map_err(|_| "This is not a full address, such as https://example.com/page")?;
    allowed(&url).map_err(|why| format!("This address cannot be used: {why}"))?;
    Ok(url)
}

fn allowed(url: &Url) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("it has to start with https:// or http://".into());
    }
    let host = url.host_str().unwrap_or_default();
    let number = host.trim_matches(['[', ']']).parse::<IpAddr>();
    match number {
        Ok(ip) if !is_web(ip) => Err(INSIDE.into()),
        _ => Ok(()),
    }
}

/// Finds only addresses that are on the web.
struct OnlyWeb;

impl Resolve for OnlyWeb {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move { Ok(Box::new(find(name.as_str()).await?.into_iter()) as Addrs) })
    }
}

async fn find(host: &str) -> Result<Vec<SocketAddr>, Box<dyn std::error::Error + Send + Sync>> {
    let found = tokio::net::lookup_host((host, 0)).await?;
    let found: Vec<_> = found.filter(|address| is_web(address.ip())).collect();
    match found.is_empty() {
        true => Err(INSIDE.into()),
        false => Ok(found),
    }
}

/// Makes sure that another program can be sent to an address.
pub(crate) async fn check(address: &str) -> Result<Url, String> {
    let url = web_address(address)?;
    let host = url.host_str().unwrap_or_default();
    if host.trim_matches(['[', ']']).parse::<IpAddr>().is_err() {
        let found = find(host).await;
        found.map_err(|e| format!("{host} cannot be reached: {e}"))?;
    }
    Ok(url)
}

fn is_web(ip: IpAddr) -> bool {
    // Tests have their sites on this computer.
    cfg!(feature = "pretend") || is_outside(ip)
}

fn is_outside(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            let is_shared = a == 100 && (64..128).contains(&b);
            !(a == 0
                || is_shared
                || ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_multicast()
                || ip.is_broadcast())
        }
        IpAddr::V6(ip) => {
            !(ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_multicast()
                || ip.is_unique_local()
                || ip.is_unicast_link_local())
        }
    }
}

/// Text that came with marks of HTML in it.
fn plain(html: &str) -> String {
    tidy(&Document::fragment(html).text())
}

pub(crate) fn tidy(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Text with at most one empty line in a row.
fn lines(text: &str) -> String {
    let mut all: Vec<&str> = vec![];
    for line in text.lines().map(str::trim_end) {
        if !line.trim().is_empty() || all.last().is_some_and(|last| !last.is_empty()) {
            all.push(if line.trim().is_empty() { "" } else { line });
        }
    }
    all.join("\n").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn results_lead_to_the_real_pages() {
        let html = r#"<html><body>
          <div class="result results_links result--ad"><a class="result__a"
            href="https://duckduckgo.com/y.js?ad=1">Buy a lighthouse</a></div>
          <div class="result results_links"><h2><a class="result__a"
            href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3Dc&amp;rut=1">Light
            <b>houses</b></a></h2>
            <a class="result__snippet" href="x">Tall &amp; <b>bright</b></a></div>
          <div class="result"><a class="result__a" href="https://example.org/">Second</a></div>
          <div class="result">No link</div></body></html>"#;
        let places = ducks(html, 8);
        assert_eq!(places.len(), 2);
        assert_eq!(
            places[0],
            Place {
                title: "Light houses".into(),
                address: "https://example.com/a?b=c".into(),
                about: "Tall & bright".into(),
            }
        );
        assert_eq!(places[1].address, "https://example.org/");
        assert_eq!(ducks(html, 1).len(), 1);
    }

    #[test]
    fn pages_lose_what_is_around_the_text() {
        let words = "The lamp could be seen from thirty miles away on a clear night. ".repeat(8);
        let html = format!(
            r##"<html><head><title>The lamp</title>
            <meta property="og:image" content="/main.jpg"></head><body>
            <nav><a href="/">Home</a> <a href="/shop">Shop</a></nav>
            <article><h1>The lamp</h1><p>{words}</p><h2>How it was lit</h2>
            <a href="/oil"><img src="pictures/oil.png" alt="An oil lamp"></a>
            <p>{words} <a href="/wick">The wick</a><sup><a href="#n1">[1]</a></sup></p></article>
            <footer>Cookies</footer><script>track()</script></body></html>"##
        );
        let page = page("https://example.com/history/lamp".into(), &html);
        assert_eq!(page.title, "The lamp");
        assert!(page.text.contains("thirty miles"), "{}", page.text);
        assert!(page.text.contains("# How it was lit"), "{}", page.text);
        for around in ["Shop", "Cookies", "track"] {
            assert!(!page.text.contains(around), "{}", page.text);
        }
        let pictures: Vec<_> = page.pictures.iter().map(|p| p.address.as_str()).collect();
        assert_eq!(
            pictures,
            [
                "https://example.com/main.jpg",
                "https://example.com/history/pictures/oil.png"
            ]
        );
        let oil = &page.pictures[1];
        assert_eq!(oil.about, "An oil lamp");
        assert_eq!(oil.leads_to.as_deref(), Some("https://example.com/oil"));
        assert!(page.text.contains("The wick") && !page.text.contains("/wick"));
        assert!(!page.text.contains("[1"), "{}", page.text);
        let wick = ("The wick".into(), "https://example.com/wick".into());
        assert!(page.links.contains(&wick), "{:?}", page.links);
    }

    #[test]
    fn small_pages_are_read_as_a_whole() {
        let html = "<title>Hi</title><body><script>x()</script><p>Open at <b>9</b></p></body>";
        let page = page("https://example.com/".into(), html);
        assert_eq!(
            (page.title.as_str(), page.text.as_str()),
            ("Hi", "Open at **9**")
        );
    }

    #[test]
    fn only_the_web_is_outside() {
        for inside in [
            "127.0.0.1",
            "10.1.2.3",
            "192.168.0.4",
            "172.16.0.1",
            "169.254.169.254",
            "100.100.1.1",
            "0.0.0.0",
            "::1",
            "fe80::1",
            "fd00::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!is_outside(inside.parse().unwrap()), "{inside}");
        }
        for outside in ["93.184.216.34", "2606:2800:220:1::1", "100.20.1.1"] {
            assert!(is_outside(outside.parse().unwrap()), "{outside}");
        }
        for wrong in [
            "file:///etc/hosts",
            "example.com",
            "",
            "ftp://example.com/a",
        ] {
            assert!(web_address(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn files_are_called_like_at_the_site() {
        let name = |url: &str| name_of(&Url::parse(url).unwrap());
        assert_eq!(name("https://a.com/b/Old%20lamp+1.jpg?w=3"), "Old lamp+1");
        assert_eq!(name("https://a.com/"), "");
    }
}
