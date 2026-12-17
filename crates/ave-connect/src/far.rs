//! Reads any part of a file that is on the web, without downloading the rest.

use std::io::{Error, ErrorKind, Read, Result, Seek, SeekFrom};
use std::time::Duration;

use ave_ai::Cancel;
use reqwest::header::{CONTENT_RANGE, HeaderMap, RANGE};
use reqwest::{Client, StatusCode};
use tokio::runtime::Runtime;

use crate::web::{client, failed, web_address};

/// Small at first, as only a few parts of the index may be needed.
const FIRST_PIECE: u64 = 1 << 18;
const LARGEST_PIECE: u64 = 1 << 23;
const TRIES: u32 = 3;

pub struct Far {
    runtime: Runtime,
    client: Client,
    address: reqwest::Url,
    headers: HeaderMap,
    cancel: Cancel,
    size: u64,
    at: u64,
    piece: Vec<u8>,
    piece_at: u64,
    next_piece: u64,
}

impl Far {
    /// Fails if the site only gives the file as a whole.
    pub(crate) fn open(
        address: &str,
        headers: HeaderMap,
        cancel: &Cancel,
    ) -> std::result::Result<Self, String> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build();
        let mut far = Self {
            runtime: runtime.map_err(|e| e.to_string())?,
            client: client()?,
            address: web_address(address)?,
            headers,
            cancel: cancel.clone(),
            size: u64::MAX,
            at: 0,
            piece: vec![],
            piece_at: 0,
            next_piece: FIRST_PIECE,
        };
        far.load().map_err(|e| e.to_string())?;
        Ok(far)
    }

    /// Gets the piece that starts where it is.
    fn load(&mut self) -> Result<()> {
        let last = (self.at + self.next_piece).min(self.size) - 1;
        let range = format!("bytes={}-{last}", self.at);
        let ask = async || {
            let request = self.client.get(self.address.clone());
            let request = request.headers(self.headers.clone()).header(RANGE, &range);
            let answer = request.send().await.map_err(|e| failed(&e))?;
            if answer.status() != StatusCode::PARTIAL_CONTENT {
                return Err(format!("The site answered with {}", answer.status()));
            }
            let total = answer.headers().get(CONTENT_RANGE);
            let total =
                total.and_then(|total| total.to_str().ok()?.rsplit('/').next()?.parse().ok());
            let total: u64 = total.ok_or("The site does not tell how large the file is")?;
            let piece = answer.bytes().await.map_err(|e| failed(&e))?;
            Ok((piece.to_vec(), total))
        };
        let work = async {
            let mut tried = 1;
            loop {
                match ask().await {
                    Err(_) if tried < TRIES => {
                        tokio::time::sleep(Duration::from_secs(u64::from(tried))).await;
                        tried += 1;
                    }
                    done => break done,
                }
            }
        };
        let cancel = &self.cancel;
        let done = self.runtime.block_on(async {
            tokio::select! {
                biased;
                () = cancel.cancelled() => Err("Stopped".into()),
                done = work => done,
            }
        });
        let (piece, size) = done.map_err(Error::other)?;
        self.size = size;
        self.piece = piece;
        self.piece_at = self.at;
        Ok(())
    }
}

impl Read for Far {
    fn read(&mut self, into: &mut [u8]) -> Result<usize> {
        if self.at >= self.size || into.is_empty() {
            return Ok(0);
        }
        let end = self.piece_at + self.piece.len() as u64;
        if !(self.piece_at..end).contains(&self.at) {
            // Whoever reads on wants more of it.
            self.next_piece = match self.at == end {
                true => (self.next_piece * 2).min(LARGEST_PIECE),
                false => FIRST_PIECE,
            };
            self.load()?;
        }
        let rest = &self.piece[(self.at - self.piece_at) as usize..];
        let count = rest.len().min(into.len());
        into[..count].copy_from_slice(&rest[..count]);
        self.at += count as u64;
        Ok(count)
    }
}

impl Seek for Far {
    fn seek(&mut self, to: SeekFrom) -> Result<u64> {
        let to = match to {
            SeekFrom::Start(at) => Some(at),
            SeekFrom::End(by) => self.size.checked_add_signed(by),
            SeekFrom::Current(by) => self.at.checked_add_signed(by),
        };
        self.at = to.ok_or(ErrorKind::InvalidInput)?;
        Ok(self.at)
    }
}
