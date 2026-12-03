//! sealbook-hook: forwards one agent hook event to the running SealBook recorder (`sealbook daemon`)
//! over a local socket (unix socket, or a named pipe on Windows) and exits.
//! If the recorder is not reachable, it runs the fallback command given after `--` (the Node.js hook)
//! with the same stdin, so nothing is lost; that path is just slower.
//!
//! Usage:
//!   sealbook-hook --socket <path> [--agent <name>] [--event <name>] [--guard] -- <fallback command...>
//!
//! Exit codes follow the agents' hook conventions: 0 = continue, 2 = block (guard only).
//! Standard library only: no dependencies.

use std::env;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::{exit, Command, Stdio};

struct Opts {
    socket: Option<String>,
    agent: Option<String>,
    event: Option<String>,
    guard: bool,
    fallback: Vec<String>,
}

fn parse_args() -> Opts {
    let mut o = Opts { socket: None, agent: None, event: None, guard: false, fallback: Vec::new() };
    let args: Vec<String> = env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" => { i += 1; o.socket = args.get(i).cloned(); }
            "--agent" => { i += 1; o.agent = args.get(i).cloned(); }
            "--event" => { i += 1; o.event = args.get(i).cloned(); }
            "--guard" => { o.guard = true; }
            "--" => { o.fallback = args[i + 1..].to_vec(); break; }
            _ => {}
        }
        i += 1;
    }
    o
}

/// JSON string literal for a plain argument value.
fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// In valid JSON, raw CR/LF can only be whitespace (inside strings they must be escaped),
/// so turning them into spaces keeps the document valid and makes it one line.
fn one_line(raw: &str) -> String {
    raw.trim().chars().map(|c| if c == '\n' || c == '\r' { ' ' } else { c }).collect()
}

#[cfg(unix)]
fn exchange(socket: &str, msg: &str) -> Option<String> {
    use std::os::unix::net::UnixStream;
    use std::time::Duration;
    let mut s = UnixStream::connect(socket).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(10))).ok()?;
    s.set_write_timeout(Some(Duration::from_secs(5))).ok()?;
    s.write_all(msg.as_bytes()).ok()?;
    let mut line = String::new();
    BufReader::new(s).read_line(&mut line).ok()?;
    if line.is_empty() { None } else { Some(line) }
}

#[cfg(windows)]
fn exchange(socket: &str, msg: &str) -> Option<String> {
    let mut f = std::fs::OpenOptions::new().read(true).write(true).open(socket).ok()?;
    f.write_all(msg.as_bytes()).ok()?;
    f.flush().ok()?;
    let mut line = String::new();
    BufReader::new(f).read_line(&mut line).ok()?;
    if line.is_empty() { None } else { Some(line) }
}

/// Find a top-level `"key":` in a flat JSON reply and return the raw value token.
fn raw_field<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let pat = format!("\"{}\":", key);
    let start = json.find(&pat)? + pat.len();
    let rest = json[start..].trim_start();
    if rest.starts_with('"') {
        let bytes = rest.as_bytes();
        let mut i = 1;
        while i < bytes.len() {
            match bytes[i] {
                b'\\' => i += 2,
                b'"' => return Some(&rest[..=i]),
                _ => i += 1,
            }
        }
        None
    } else {
        let end = rest.find(|c| c == ',' || c == '}').unwrap_or(rest.len());
        Some(rest[..end].trim())
    }
}

fn run_fallback(o: &Opts, input: &[u8]) -> i32 {
    if o.fallback.is_empty() {
        return 0;
    }
    let mut cmd = Command::new(&o.fallback[0]);
    cmd.args(&o.fallback[1..]).stdin(Stdio::piped()).stdout(Stdio::inherit()).stderr(Stdio::inherit());
    match cmd.spawn() {
        Ok(mut child) => {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(input);
            }
            child.wait().ok().and_then(|s| s.code()).unwrap_or(0)
        }
        Err(_) => 0,
    }
}

fn main() {
    let o = parse_args();
    let mut input = Vec::new();
    let _ = io::stdin().read_to_end(&mut input);
    let text = String::from_utf8_lossy(&input).to_string();
    if text.trim().is_empty() {
        exit(0);
    }
    let gemini = o.agent.as_deref() == Some("gemini");
    let mut msg = String::from("{\"op\":");
    msg.push_str(if o.guard { "\"guard\"" } else { "\"hook\"" });
    if let Some(a) = &o.agent { msg.push_str(",\"agent\":"); msg.push_str(&json_str(a)); }
    if let Some(e) = &o.event { msg.push_str(",\"event\":"); msg.push_str(&json_str(e)); }
    msg.push_str(",\"input\":");
    msg.push_str(&one_line(&text));
    msg.push_str("}\n");

    let reply = o.socket.as_deref().and_then(|s| exchange(s, &msg));
    let reply = match reply {
        Some(r) if raw_field(&r, "ok") == Some("true") => r,
        _ => exit(run_fallback(&o, &input)),
    };
    if o.guard && raw_field(&reply, "block") == Some("true") {
        let reason = raw_field(&reply, "reason").unwrap_or("\"blocked by sealbook\"");
        // exit 2 + stderr blocks in Claude Code, Codex and Gemini CLI; the JSON form is what Cursor reads
        println!("{{\"permission\":\"deny\",\"decision\":\"deny\",\"reason\":{0},\"user_message\":{0},\"agent_message\":{0}}}", reason);
        eprintln!("{}", reason.trim_matches('"'));
        exit(2);
    }
    if gemini {
        print!("{{}}");
    }
    exit(0);
}
