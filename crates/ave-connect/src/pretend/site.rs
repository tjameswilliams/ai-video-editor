//! A site on the web with a few pages and files.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Result, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;

pub struct Site {
    pub address: String,
    state: Arc<Mutex<Pages>>,
}

#[derive(Default)]
pub struct Pages {
    /// What is at each path.
    all: HashMap<String, Page>,
    /// Paths with their queries, and the headers in small letters.
    pub asked: Vec<(String, String)>,
    /// What was sent along, if anything was.
    pub posted: Vec<Vec<u8>>,
    /// Whether files are only given as a whole.
    pub no_ranges: bool,
}

#[derive(Clone)]
struct Page {
    status: u16,
    kind: String,
    body: Arc<Vec<u8>>,
}

impl Default for Site {
    fn default() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::<Mutex<Pages>>::default();
        let shared = state.clone();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let state = shared.clone();
                thread::spawn(move || _ = serve(stream, &state));
            }
        });
        Self { address, state }
    }
}

impl Site {
    /// Puts something at a path. For a redirect, `kind` is where it leads.
    pub fn put(&self, path: &str, status: u16, kind: &str, body: impl Into<Vec<u8>>) {
        let page = Page {
            status,
            kind: kind.into(),
            body: Arc::new(body.into()),
        };
        self.state().all.insert(path.into(), page);
    }

    pub fn state(&self) -> MutexGuard<'_, Pages> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn serve(mut stream: TcpStream, state: &Mutex<Pages>) -> Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let path = line.split(' ').nth(1).unwrap_or_default().to_string();
    let mut headers = String::new();
    while reader.read_line(&mut headers)? > 2 {}
    let headers = headers.to_lowercase();
    let length = headers.split("content-length: ").nth(1);
    let length = length.and_then(|l| l.lines().next()?.trim().parse().ok());
    let mut body = vec![0; length.unwrap_or(0)];
    reader.read_exact(&mut body)?;

    let mut state = state.lock().unwrap_or_else(PoisonError::into_inner);
    state.asked.push((path.clone(), headers.clone()));
    if !body.is_empty() {
        state.posted.push(body);
    }
    let plain = path.split('?').next().unwrap_or_default();
    let page = state.all.get(plain).cloned();
    let gives_ranges = !state.no_ranges;
    drop(state);

    let Some(page) = page else {
        return stream
            .write_all(b"HTTP/1.1 404 X\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
    };
    let size = page.body.len();
    let range = headers.split("range: bytes=").nth(1);
    let range = range.and_then(|r| r.lines().next()?.trim().split_once('-'));
    let range = range.filter(|_| gives_ranges && page.status == 200);
    let (status, span) = match range {
        Some((from, to)) => {
            let from = from.parse().unwrap_or(0).min(size);
            let to = to.parse().map_or(size, |to: usize| (to + 1).min(size));
            (206, from..to.max(from))
        }
        None => (page.status, 0..size),
    };
    let mut head = format!(
        "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n",
        span.len()
    );
    head += &match page.status {
        300..400 => format!("location: {}\r\n", page.kind),
        _ => format!("content-type: {}\r\n", page.kind),
    };
    if status == 206 {
        let last = span.end.saturating_sub(1);
        head += &format!("content-range: bytes {}-{last}/{size}\r\n", span.start);
    }
    stream.write_all(format!("{head}\r\n").as_bytes())?;
    stream.write_all(&page.body[span])
}
