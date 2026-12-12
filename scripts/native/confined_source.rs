use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;

const MAX_BYTES: usize = 8 * 1024 * 1024;

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn read_confined(root: &Path, file: &Path) -> io::Result<Vec<u8>> {
    use std::ffi::CString;
    use std::fs::File;
    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::Component;

    #[cfg(target_os = "macos")]
    const DIRECTORY: i32 = 0x00100000;
    #[cfg(target_os = "macos")]
    const NOFOLLOW: i32 = 0x00000100;
    #[cfg(target_os = "macos")]
    const NONBLOCK: i32 = 0x00000004;
    #[cfg(target_os = "macos")]
    const CLOEXEC: i32 = 0x01000000;
    #[cfg(target_os = "linux")]
    const DIRECTORY: i32 = 0o200000;
    #[cfg(target_os = "linux")]
    const NOFOLLOW: i32 = 0o400000;
    #[cfg(target_os = "linux")]
    const NONBLOCK: i32 = 0o4000;
    #[cfg(target_os = "linux")]
    const CLOEXEC: i32 = 0o2000000;

    extern "C" {
        fn openat(dirfd: i32, name: *const std::ffi::c_char, flags: i32, ...) -> i32;
    }

    fn open_beneath(dir: &File, component: Component<'_>, flags: i32) -> io::Result<File> {
        let Component::Normal(name) = component else {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "non-physical path component"));
        };
        let name = CString::new(name.as_bytes())?;
        // openat borrows the live directory descriptor and does not follow this component.
        let fd = unsafe { openat(dir.as_raw_fd(), name.as_ptr(), flags | NOFOLLOW | CLOEXEC) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // A successful openat returned a new descriptor owned by the caller.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    let mut root_components = root.components();
    if root_components.next() != Some(Component::RootDir) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "physical root must be absolute"));
    }
    let mut directory = File::open("/")?;
    for part in root_components {
        directory = open_beneath(&directory, part, DIRECTORY)?;
    }
    let mut components = file.components().peekable();
    while let Some(component) = components.next() {
        if components.peek().is_some() {
            directory = open_beneath(&directory, component, DIRECTORY)?;
            continue;
        }
        let mut opened = open_beneath(&directory, component, NONBLOCK)?;
        let before = opened.metadata()?;
        if !before.is_file() || before.len() > MAX_BYTES as u64 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "unsupported source size or kind"));
        }
        let mut bytes = Vec::new();
        (&mut opened).take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes)?;
        let after = opened.metadata()?;
        if bytes.len() > MAX_BYTES || before.len() != bytes.len() as u64
            || before.mtime() != after.mtime() || before.mtime_nsec() != after.mtime_nsec()
            || before.ctime() != after.ctime() || before.ctime_nsec() != after.ctime_nsec()
        {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "source changed during read"));
        }
        return Ok(bytes);
    }
    Err(io::Error::new(io::ErrorKind::InvalidInput, "an admitted source file is required"))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn read_confined(_root: &Path, _file: &Path) -> io::Result<Vec<u8>> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "confined source read is unavailable on this host"))
}

pub fn run(args: &[String]) -> ExitCode {
    let [root, relative] = args else {
        return ExitCode::from(2);
    };
    match read_confined(Path::new(root), Path::new(relative)).and_then(|bytes| io::stdout().lock().write_all(&bytes)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("confined source read failed: {error}");
            ExitCode::from(2)
        }
    }
}
