//! scrcpy (v5.x) control-message serialization.
//! Mirrors `ControlMessageReader.java` of the bundled server.

pub const TYPE_INJECT_KEYCODE: u8 = 0;
pub const TYPE_INJECT_TEXT: u8 = 1;
pub const TYPE_INJECT_TOUCH_EVENT: u8 = 2;
pub const TYPE_INJECT_SCROLL_EVENT: u8 = 3;
pub const TYPE_BACK_OR_SCREEN_ON: u8 = 4;
pub const TYPE_EXPAND_NOTIFICATION_PANEL: u8 = 5;
pub const TYPE_EXPAND_SETTINGS_PANEL: u8 = 6;
pub const TYPE_COLLAPSE_PANELS: u8 = 7;
pub const TYPE_SET_CLIPBOARD: u8 = 9;
pub const TYPE_SET_DISPLAY_POWER: u8 = 10;
pub const TYPE_ROTATE_DEVICE: u8 = 11;
pub const TYPE_START_APP: u8 = 16;
pub const TYPE_RESET_VIDEO: u8 = 17;

pub const ACTION_DOWN: u8 = 0;
pub const ACTION_UP: u8 = 1;
pub const ACTION_MOVE: u8 = 2;

/// POINTER_ID_GENERIC_FINGER (-2): injected as a touchscreen event.
pub const POINTER_ID_FINGER: u64 = u64::MAX - 1;

pub const INJECT_TEXT_MAX_LENGTH: usize = 300;

pub fn keycode(action: u8, keycode: i32, repeat: i32, meta_state: i32) -> Vec<u8> {
    let mut b = Vec::with_capacity(14);
    b.push(TYPE_INJECT_KEYCODE);
    b.push(action);
    b.extend_from_slice(&keycode.to_be_bytes());
    b.extend_from_slice(&repeat.to_be_bytes());
    b.extend_from_slice(&meta_state.to_be_bytes());
    b
}

pub fn text(text: &str) -> Vec<u8> {
    let raw = truncate_utf8(text, INJECT_TEXT_MAX_LENGTH);
    let mut b = Vec::with_capacity(5 + raw.len());
    b.push(TYPE_INJECT_TEXT);
    b.extend_from_slice(&(raw.len() as u32).to_be_bytes());
    b.extend_from_slice(raw);
    b
}

fn push_position(b: &mut Vec<u8>, x: i32, y: i32, w: u16, h: u16) {
    b.extend_from_slice(&x.to_be_bytes());
    b.extend_from_slice(&y.to_be_bytes());
    b.extend_from_slice(&w.to_be_bytes());
    b.extend_from_slice(&h.to_be_bytes());
}

#[allow(clippy::too_many_arguments)]
pub fn touch(action: u8, pointer_id: u64, x: i32, y: i32, w: u16, h: u16, pressure: f32) -> Vec<u8> {
    let mut b = Vec::with_capacity(32);
    b.push(TYPE_INJECT_TOUCH_EVENT);
    b.push(action);
    b.extend_from_slice(&pointer_id.to_be_bytes());
    push_position(&mut b, x, y, w, h);
    let p: u16 = if pressure >= 1.0 {
        0xffff
    } else if pressure <= 0.0 {
        0
    } else {
        (pressure * 65536.0) as u16
    };
    b.extend_from_slice(&p.to_be_bytes());
    b.extend_from_slice(&0u32.to_be_bytes()); // action button
    b.extend_from_slice(&0u32.to_be_bytes()); // buttons
    b
}

fn float_to_i16fp(f: f32) -> i16 {
    let f = f.clamp(-1.0, 1.0);
    let i = (f * 32768.0) as i32;
    i.clamp(-0x8000, 0x7fff) as i16
}

/// hscroll/vscroll in [-16, 16]
pub fn scroll(x: i32, y: i32, w: u16, h: u16, hscroll: f32, vscroll: f32) -> Vec<u8> {
    let mut b = Vec::with_capacity(21);
    b.push(TYPE_INJECT_SCROLL_EVENT);
    push_position(&mut b, x, y, w, h);
    b.extend_from_slice(&float_to_i16fp(hscroll / 16.0).to_be_bytes());
    b.extend_from_slice(&float_to_i16fp(vscroll / 16.0).to_be_bytes());
    b.extend_from_slice(&0i32.to_be_bytes());
    b
}

pub fn back_or_screen_on(action: u8) -> Vec<u8> {
    vec![TYPE_BACK_OR_SCREEN_ON, action]
}

pub fn simple(t: u8) -> Vec<u8> {
    vec![t]
}

pub fn set_clipboard(sequence: u64, text: &str, paste: bool) -> Vec<u8> {
    let raw = text.as_bytes();
    let mut b = Vec::with_capacity(14 + raw.len());
    b.push(TYPE_SET_CLIPBOARD);
    b.extend_from_slice(&sequence.to_be_bytes());
    b.push(paste as u8);
    b.extend_from_slice(&(raw.len() as u32).to_be_bytes());
    b.extend_from_slice(raw);
    b
}

pub fn set_display_power(on: bool) -> Vec<u8> {
    vec![TYPE_SET_DISPLAY_POWER, on as u8]
}

pub fn start_app(name: &str) -> Vec<u8> {
    let raw = truncate_utf8(name, 255);
    let mut b = Vec::with_capacity(2 + raw.len());
    b.push(TYPE_START_APP);
    b.push(raw.len() as u8);
    b.extend_from_slice(raw);
    b
}

fn truncate_utf8(s: &str, max: usize) -> &[u8] {
    if s.len() <= max {
        return s.as_bytes();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s.as_bytes()[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes() {
        assert_eq!(touch(ACTION_DOWN, POINTER_ID_FINGER, 1, 2, 3, 4, 1.0).len(), 32);
        assert_eq!(keycode(0, 3, 0, 0).len(), 14);
        assert_eq!(scroll(1, 2, 3, 4, 1.0, -1.0).len(), 21);
        assert_eq!(set_clipboard(0, "ab", true).len(), 16);
    }
}
