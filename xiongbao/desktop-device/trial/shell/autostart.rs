//! The trial never starts at login, so there is nothing here to turn on. It takes the place of the
//! device app's `autostart.rs`, whose entry has one fixed name for the whole account: the trial turning
//! its own on (which pairing does) would have replaced the installed app's.

use std::io;

pub const AUTOSTART_ARG: &str = "--autostart";

pub fn set(_enabled: bool, _identifier: &str) -> io::Result<()> {
    Err(io::Error::other("试用版不会开机自动启动"))
}

pub fn is_enabled(_identifier: &str) -> bool {
    false
}
