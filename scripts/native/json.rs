use std::collections::HashMap;

#[derive(Debug, Clone)]
pub enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(HashMap<String, JsonVal>),
}

impl JsonVal {
    pub fn as_obj(&self) -> Option<&HashMap<String, JsonVal>> {
        match self {
            JsonVal::Obj(m) => Some(m),
            _ => None,
        }
    }
    pub fn as_arr(&self) -> Option<&[JsonVal]> {
        match self {
            JsonVal::Arr(a) => Some(a),
            _ => None,
        }
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            JsonVal::Bool(b) => Some(*b),
            _ => None,
        }
    }
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            JsonVal::Num(n) => Some(*n),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }
    pub fn field(&self, k: &str) -> Option<&JsonVal> {
        self.as_obj()?.get(k)
    }
    pub fn field_bool(&self, k: &str) -> Option<bool> {
        self.field(k)?.as_bool()
    }
    pub fn field_f64(&self, k: &str) -> Option<f64> {
        self.field(k)?.as_f64()
    }
    pub fn field_i64(&self, k: &str) -> Option<i64> {
        self.field(k)?.as_f64().map(|v| v as i64)
    }
    pub fn field_str(&self, k: &str) -> Option<&str> {
        self.field(k)?.as_str()
    }
}

struct Parser<'a> {
    b: &'a [u8],
    i: usize,
}

impl<'a> Parser<'a> {
    fn skip_ws(&mut self) {
        while self.i < self.b.len() && matches!(self.b[self.i], b' ' | b'\t' | b'\r' | b'\n') {
            self.i += 1;
        }
    }

    fn parse_val(&mut self) -> Result<JsonVal, ()> {
        self.skip_ws();
        if self.i >= self.b.len() {
            return Err(());
        }
        match self.b[self.i] {
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b'"' => self.parse_str().map(JsonVal::Str),
            b't' => {
                if self.b[self.i..].starts_with(b"true") {
                    self.i += 4;
                    Ok(JsonVal::Bool(true))
                } else {
                    Err(())
                }
            }
            b'f' => {
                if self.b[self.i..].starts_with(b"false") {
                    self.i += 5;
                    Ok(JsonVal::Bool(false))
                } else {
                    Err(())
                }
            }
            b'n' => {
                if self.b[self.i..].starts_with(b"null") {
                    self.i += 4;
                    Ok(JsonVal::Null)
                } else {
                    Err(())
                }
            }
            b'-' | b'0'..=b'9' => self.parse_num(),
            _ => Err(()),
        }
    }

    fn parse_str(&mut self) -> Result<String, ()> {
        if self.b[self.i] != b'"' {
            return Err(());
        }
        self.i += 1;
        let mut s = String::new();
        while self.i < self.b.len() {
            let c = self.b[self.i];
            self.i += 1;
            if c == b'"' {
                return Ok(s);
            }
            if c == b'\\' {
                if self.i >= self.b.len() {
                    return Err(());
                }
                let esc = self.b[self.i];
                self.i += 1;
                match esc {
                    b'"' => s.push('"'),
                    b'\\' => s.push('\\'),
                    b'/' => s.push('/'),
                    b'b' => s.push('\x08'),
                    b'f' => s.push('\x0c'),
                    b'n' => s.push('\n'),
                    b'r' => s.push('\r'),
                    b't' => s.push('\t'),
                    b'u' => {
                        if self.i + 4 > self.b.len() {
                            return Err(());
                        }
                        let hex = std::str::from_utf8(&self.b[self.i..self.i + 4]).map_err(|_| ())?;
                        let code = u32::from_str_radix(hex, 16).map_err(|_| ())?;
                        self.i += 4;
                        if let Some(ch) = char::from_u32(code) {
                            s.push(ch);
                        }
                    }
                    _ => return Err(()),
                }
            } else {
                let start = self.i - 1;
                while self.i < self.b.len() && self.b[self.i] >= 0x80 {
                    self.i += 1;
                }
                let chunk = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| ())?;
                s.push_str(chunk);
            }
        }
        Err(())
    }

    fn parse_num(&mut self) -> Result<JsonVal, ()> {
        let start = self.i;
        while self.i < self.b.len()
            && matches!(self.b[self.i], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
        {
            self.i += 1;
        }
        let s = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| ())?;
        s.parse::<f64>().map(JsonVal::Num).map_err(|_| ())
    }

    fn parse_arr(&mut self) -> Result<JsonVal, ()> {
        self.i += 1;
        let mut arr = Vec::new();
        loop {
            self.skip_ws();
            if self.i >= self.b.len() {
                return Err(());
            }
            if self.b[self.i] == b']' {
                self.i += 1;
                return Ok(JsonVal::Arr(arr));
            }
            arr.push(self.parse_val()?);
            self.skip_ws();
            if self.i < self.b.len() && self.b[self.i] == b',' {
                self.i += 1;
            } else if self.i < self.b.len() && self.b[self.i] == b']' {
                continue;
            } else {
                return Err(());
            }
        }
    }

    fn parse_obj(&mut self) -> Result<JsonVal, ()> {
        self.i += 1;
        let mut map = HashMap::new();
        loop {
            self.skip_ws();
            if self.i >= self.b.len() {
                return Err(());
            }
            if self.b[self.i] == b'}' {
                self.i += 1;
                return Ok(JsonVal::Obj(map));
            }
            let key = self.parse_str()?;
            self.skip_ws();
            if self.i >= self.b.len() || self.b[self.i] != b':' {
                return Err(());
            }
            self.i += 1;
            let val = self.parse_val()?;
            map.insert(key, val);
            self.skip_ws();
            if self.i < self.b.len() && self.b[self.i] == b',' {
                self.i += 1;
            } else if self.i < self.b.len() && self.b[self.i] == b'}' {
                continue;
            } else {
                return Err(());
            }
        }
    }
}

pub fn parse_json(input: &str) -> Result<JsonVal, ()> {
    let mut p = Parser {
        b: input.as_bytes(),
        i: 0,
    };
    p.parse_val()
}

pub fn escape_json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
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
