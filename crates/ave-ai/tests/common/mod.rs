//! An AI service that gives prepared answers and remembers what it was asked.
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;

use ave_ai::{Model, Protocol};
use serde_json::{Value, json};

#[derive(Clone)]
pub struct Reply {
    pub status: u16,
    pub headers: &'static str,
    pub body: String,
    /// Keep the connection open without saying more.
    pub hangs: bool,
}

impl Reply {
    pub fn error(status: u16, message: &str) -> Self {
        let body = json!({"error": {"message": message}}).to_string();
        Self {
            status,
            headers: "",
            body,
            hangs: false,
        }
    }

    pub fn events(events: &[Value]) -> Self {
        let body = events.iter().map(|e| format!("data: {e}\n\n")).collect();
        Self {
            status: 200,
            headers: "",
            body,
            hangs: false,
        }
    }

    pub fn json(body: &Value) -> Self {
        Self {
            status: 200,
            headers: "",
            body: body.to_string(),
            hangs: false,
        }
    }

    /// An answer of a `chat/completions` server.
    pub fn chat(text: &str, calls: &[(&str, Value)]) -> Self {
        let calls: Vec<Value> = calls
            .iter()
            .enumerate()
            .map(|(i, (name, input))| {
                let function = json!({"name": name, "arguments": input.to_string()});
                json!({"index": i, "id": format!("call{i}"), "function": function})
            })
            .collect();
        Self::events(&[
            json!({"choices": [{"delta": {"content": text, "tool_calls": calls}}]}),
            json!({"choices": [{"delta": {}, "finish_reason": "stop"}]}),
        ])
    }
}

pub struct Asked {
    pub path: String,
    /// In lower case.
    pub headers: String,
    pub body: Value,
}

pub struct Server {
    address: String,
    pub asked: Arc<Mutex<Vec<Asked>>>,
    /// Connections that were closed while the server was still answering.
    pub hung_up: Arc<Mutex<u32>>,
}

impl Server {
    /// Answers each question with the next reply. The last one is repeated.
    pub fn new(replies: Vec<Reply>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let asked = Arc::new(Mutex::new(Vec::new()));
        let hung_up = Arc::new(Mutex::new(0));
        let server = Self {
            address,
            asked: asked.clone(),
            hung_up: hung_up.clone(),
        };
        thread::spawn(move || {
            for stream in listener.incoming() {
                let question = read(stream.as_ref().unwrap());
                let mut asked = asked.lock().unwrap();
                let reply = replies[asked.len().min(replies.len() - 1)].clone();
                asked.push(question);
                drop(asked);
                let hung_up = hung_up.clone();
                thread::spawn(move || answer(stream.unwrap(), &reply, &hung_up));
            }
        });
        server
    }

    pub fn model(&self, protocol: Protocol) -> Model {
        Model {
            address: self.address.clone(),
            protocol,
            model: "test-model".into(),
            ..Model::default()
        }
    }

    pub fn count(&self) -> usize {
        self.asked.lock().unwrap().len()
    }

    pub fn body(&self, index: usize) -> Value {
        self.asked.lock().unwrap()[index].body.clone()
    }
}

fn read(stream: &TcpStream) -> Asked {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let path = line.split(' ').nth(1).unwrap().to_string();
    let mut headers = String::new();
    while reader.read_line(&mut headers).unwrap() > 2 {}
    let headers = headers.to_lowercase();
    let length = headers.split("content-length: ").nth(1);
    let length = length.map_or(0, |l| l.lines().next().unwrap().parse().unwrap());
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    let body = match headers.contains("multipart/form-data") {
        true => form(&String::from_utf8_lossy(&body)),
        // Nothing is asked when something is only read.
        false if body.is_empty() => Value::Null,
        false => serde_json::from_slice(&body).unwrap(),
    };
    Asked {
        path,
        headers,
        body,
    }
}

/// The fields of a form, each as a list of what it was given. Files are only
/// their names.
fn form(body: &str) -> Value {
    let mut fields = json!({});
    let boundary = body.lines().next().unwrap();
    for part in body.split(boundary) {
        let after = |what: &str| Some(part.split_once(what)?.1.split_once('"')?.0);
        let (Some(name), Some((_, text))) = (after(" name=\""), part.split_once("\r\n\r\n")) else {
            continue;
        };
        let value = after("filename=\"").unwrap_or(text.trim_end());
        match fields[name].as_array_mut() {
            Some(values) => values.push(value.into()),
            None => fields[name] = json!([value]),
        }
    }
    fields
}

fn answer(mut stream: TcpStream, reply: &Reply, hung_up: &Mutex<u32>) {
    let Reply {
        status,
        headers,
        body,
        ..
    } = reply;
    let whole = format!("HTTP/1.1 {status} X\r\n{headers}connection: close\r\n\r\n{body}");
    _ = stream.write_all(whole.as_bytes());
    if reply.hangs && matches!(stream.read(&mut [0]), Ok(0) | Err(_)) {
        *hung_up.lock().unwrap() += 1;
    }
}
