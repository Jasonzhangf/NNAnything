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
        self.parse_value_at(0)
    }

    fn parse_value_at(&mut self, depth: usize) -> Result<JsonVal, ()> {
        self.skip_ws();
        if self.i >= self.b.len() || depth > 256 {
            return Err(());
        }
        match self.b[self.i] {
            b'{' => self.parse_obj(depth),
            b'[' => self.parse_arr(depth),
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
        if self.b.get(self.i) != Some(&b'"') {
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
                        let digits = &self.b[self.i..self.i + 4];
                        if !digits.iter().all(u8::is_ascii_hexdigit) {
                            return Err(());
                        }
                        let hex = std::str::from_utf8(digits).map_err(|_| ())?;
                        let code = u32::from_str_radix(hex, 16).map_err(|_| ())?;
                        self.i += 4;
                        if let Some(ch) = char::from_u32(code) {
                            s.push(ch);
                        } else {
                            s.push('\u{fffd}');
                        }
                    }
                    _ => return Err(()),
                }
            } else if c < 0x20 {
                return Err(());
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
        if self.b.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        if self.b.get(self.i) == Some(&b'0') {
            self.i += 1;
        } else {
            self.digits()?;
        }
        if self.b.get(self.i) == Some(&b'.') {
            self.i += 1;
            self.digits()?;
        }
        if matches!(self.b.get(self.i), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.b.get(self.i), Some(b'+' | b'-')) {
                self.i += 1;
            }
            self.digits()?;
        }
        let s = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| ())?;
        s.parse::<f64>().map(JsonVal::Num).map_err(|_| ())
    }

    fn digits(&mut self) -> Result<(), ()> {
        let start = self.i;
        while self.b.get(self.i).is_some_and(u8::is_ascii_digit) {
            self.i += 1;
        }
        if self.i == start {
            Err(())
        } else {
            Ok(())
        }
    }

    fn parse_arr(&mut self, depth: usize) -> Result<JsonVal, ()> {
        self.i += 1;
        let mut arr = Vec::new();
        self.skip_ws();
        if self.b.get(self.i) == Some(&b']') {
            self.i += 1;
            return Ok(JsonVal::Arr(arr));
        }
        loop {
            arr.push(self.parse_value_at(depth + 1)?);
            self.skip_ws();
            match self.b.get(self.i) {
                Some(b',') => self.i += 1,
                Some(b']') => {
                    self.i += 1;
                    return Ok(JsonVal::Arr(arr));
                }
                _ => return Err(()),
            }
        }
    }

    fn parse_obj(&mut self, depth: usize) -> Result<JsonVal, ()> {
        self.i += 1;
        let mut map = HashMap::new();
        self.skip_ws();
        if self.b.get(self.i) == Some(&b'}') {
            self.i += 1;
            return Ok(JsonVal::Obj(map));
        }
        loop {
            self.skip_ws();
            let key = self.parse_str()?;
            self.skip_ws();
            if self.i >= self.b.len() || self.b[self.i] != b':' {
                return Err(());
            }
            self.i += 1;
            let val = self.parse_value_at(depth + 1)?;
            map.insert(key, val);
            self.skip_ws();
            match self.b.get(self.i) {
                Some(b',') => self.i += 1,
                Some(b'}') => {
                    self.i += 1;
                    return Ok(JsonVal::Obj(map));
                }
                _ => return Err(()),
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

pub fn parse_json_record(input: &str) -> Result<JsonVal, ()> {
    let mut parser = Parser {
        b: input.as_bytes(),
        i: 0,
    };
    let value = parser.parse_val()?;
    parser.skip_ws();
    if parser.i == parser.b.len() {
        Ok(value)
    } else {
        Err(())
    }
}

pub fn parse_object_fields(input: &str) -> Result<HashMap<String, (&str, JsonVal)>, ()> {
    let mut parser = Parser { b: input.as_bytes(), i: 0 };
    parser.skip_ws();
    if parser.b.get(parser.i) != Some(&b'{') {
        return Err(());
    }
    parser.i += 1;
    let mut fields = HashMap::new();
    parser.skip_ws();
    if parser.b.get(parser.i) != Some(&b'}') {
        loop {
            parser.skip_ws();
            let key = parser.parse_str()?;
            parser.skip_ws();
            if parser.b.get(parser.i) != Some(&b':') {
                return Err(());
            }
            parser.i += 1;
            parser.skip_ws();
            let start = parser.i;
            let value = parser.parse_val()?;
            if fields.insert(key, (&input[start..parser.i], value)).is_some() {
                return Err(());
            }
            parser.skip_ws();
            match parser.b.get(parser.i) {
                Some(b',') => parser.i += 1,
                Some(b'}') => break,
                _ => return Err(()),
            }
        }
    }
    parser.i += 1;
    parser.skip_ws();
    if parser.i == parser.b.len() {
        Ok(fields)
    } else {
        Err(())
    }
}

pub fn object_prefix_string(input: &[u8], wanted: &str) -> Option<String> {
    let mut parser = Parser { b: input, i: 0 };
    parser.skip_ws();
    if parser.b.get(parser.i) != Some(&b'{') {
        return None;
    }
    parser.i += 1;
    loop {
        parser.skip_ws();
        let key = parser.parse_str().ok()?;
        parser.skip_ws();
        if parser.b.get(parser.i) != Some(&b':') {
            return None;
        }
        parser.i += 1;
        let value = parser.parse_val().ok()?;
        parser.skip_ws();
        let separator = *parser.b.get(parser.i)?;
        if !matches!(separator, b',' | b'}') {
            return None;
        }
        if key == wanted {
            return value.as_str().map(str::to_owned);
        }
        if separator == b'}' {
            return None;
        }
        parser.i += 1;
    }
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
