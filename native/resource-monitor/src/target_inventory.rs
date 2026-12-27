use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ffi::{CStr, OsStr};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MAX_OBJECTS: usize = 1_000_000;
const MAX_IDENTITIES: usize = 100_000;
const MAX_REQUEST_BYTES: usize = 8 * 1024 * 1024;
const DIRECTORY_FLAGS: i32 =
    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
const ATTRIBUTES: u32 = libc::ATTR_CMN_NAME
    | libc::ATTR_CMN_DEVID
    | libc::ATTR_CMN_OBJTYPE
    | libc::ATTR_CMN_FLAGS
    | libc::ATTR_CMN_FILEID;
const ATTR_CMN_ERROR: u32 = 0x20000000; // sys/attr.h
const SF_FIRMLINK: u32 = 0x00800000; // sys/stat.h
const DIRECTORY: u32 = 2; // VDIR in sys/vnode.h
const SOCKET: u32 = 6; // VSOCK in sys/vnode.h

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    root: PathBuf,
    identities: Vec<(Option<String>, String)>,
    vanished_socket: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Result {
    used: bool,
    objects: usize,
}

fn unavailable() -> io::Error {
    io::Error::other("Incomplete consumer target inventory")
}

fn limit() -> io::Error {
    io::Error::other("Consumer target inventory limit exceeded")
}

fn number(value: &str) -> io::Result<u64> {
    value.parse().map_err(|_| unavailable())
}

#[derive(PartialEq, Eq)]
struct DirectoryToken {
    device: u64,
    inode: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl DirectoryToken {
    fn read(metadata: Metadata) -> io::Result<Self> {
        if !metadata.is_dir() || metadata.ino() == 0 {
            return Err(unavailable());
        }
        Ok(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }
}

#[repr(align(8))]
struct AttributeBuffer([u8; 32 * 1024]);

fn bytes<const N: usize>(record: &[u8], offset: usize) -> io::Result<[u8; N]> {
    record
        .get(offset..offset + N)
        .and_then(|value| value.try_into().ok())
        .ok_or_else(unavailable)
}

fn word(record: &[u8], offset: usize) -> io::Result<u32> {
    Ok(u32::from_ne_bytes(bytes(record, offset)?))
}

struct Entry<'a> {
    name: &'a CStr,
    device: u64,
    inode: u64,
    kind: u32,
}

fn entry(record: &[u8]) -> io::Result<Entry<'_>> {
    // See getattrlistbulk(2). The length and attribute_set_t come first, then
    // the error slot. FSOPT_PACK_INVAL_ATTRS keeps the other offsets fixed.
    let returned = word(record, 4)?;
    let kind = word(record, 40)?;
    let flags = word(record, 44)?;
    let inode = u64::from_ne_bytes(bytes(record, 48)?);
    if returned & ATTRIBUTES != ATTRIBUTES
        || (returned & ATTR_CMN_ERROR != 0 && word(record, 24)? != 0)
        || !(1..=7).contains(&kind)
        || flags & SF_FIRMLINK != 0
        || inode == 0
    {
        return Err(unavailable());
    }
    let offset = 28usize
        .checked_add_signed(i32::from_ne_bytes(bytes(record, 28)?) as isize)
        .ok_or_else(unavailable)?;
    let end = offset
        .checked_add(word(record, 32)? as usize)
        .ok_or_else(unavailable)?;
    let name = record
        .get(offset..end)
        .and_then(|name| CStr::from_bytes_with_nul(name).ok())
        .ok_or_else(unavailable)?;
    let name_bytes = name.to_bytes();
    if offset < 56
        || name_bytes.is_empty()
        || name_bytes == b"."
        || name_bytes == b".."
        || name_bytes.contains(&b'/')
    {
        return Err(unavailable());
    }
    Ok(Entry {
        name,
        device: i32::from_ne_bytes(bytes(record, 36)?) as u64,
        inode,
        kind,
    })
}

fn open_child(parent: &File, name: &CStr) -> io::Result<File> {
    // SAFETY: parent and name remain live for openat. A successful fd is owned by File.
    let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), DIRECTORY_FLAGS) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn is_apfs(directory: &File) -> io::Result<bool> {
    // SAFETY: fstatfs receives an initialized buffer of the SDK struct's size.
    let mut stat: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatfs(directory.as_raw_fd(), &mut stat) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(stat
        .f_fstypename
        .starts_with(&[b'a' as _, b'p' as _, b'f' as _, b's' as _, 0]))
}

struct Inventory {
    device: u64,
    identities: HashSet<u64>,
    vanished_socket: bool,
    deadline: Instant,
    directories: Vec<(PathBuf, DirectoryToken)>,
    result: Result,
}

impl Inventory {
    fn count(&mut self, count: usize) -> io::Result<()> {
        self.result.objects += count;
        if self.result.objects > MAX_OBJECTS || Instant::now() >= self.deadline {
            return Err(limit());
        }
        Ok(())
    }

    fn visit(
        &mut self,
        directory: &File,
        path: &Path,
        token: DirectoryToken,
        depth: usize,
        buffer: &mut AttributeBuffer,
    ) -> io::Result<()> {
        if depth > 128 {
            return Err(limit());
        }
        self.result.used |= self.identities.contains(&token.inode);
        let mut attributes = libc::attrlist {
            bitmapcount: libc::ATTR_BIT_MAP_COUNT as u16,
            reserved: 0,
            commonattr: ATTRIBUTES | libc::ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_ERROR,
            volattr: 0,
            dirattr: 0,
            fileattr: 0,
            forkattr: 0,
        };
        let mut children = Vec::new();
        loop {
            self.count(0)?;
            // SAFETY: both structures are live, sized and aligned for the syscall.
            let count = unsafe {
                libc::getattrlistbulk(
                    directory.as_raw_fd(),
                    (&mut attributes as *mut libc::attrlist).cast(),
                    buffer.0.as_mut_ptr().cast(),
                    buffer.0.len(),
                    u64::from(libc::FSOPT_PACK_INVAL_ATTRS),
                )
            };
            if count < 0 {
                return Err(io::Error::last_os_error());
            }
            if count == 0 {
                break;
            }
            self.count(count as usize)?;
            let mut records = buffer.0.as_slice();
            for _ in 0..count {
                let length = word(records, 0)? as usize;
                if length < 56 || !length.is_multiple_of(8) || length > records.len() {
                    return Err(unavailable());
                }
                let object = entry(&records[..length])?;
                records = &records[length..];
                if object.device != self.device {
                    return Err(unavailable());
                }
                self.result.used |= self.identities.contains(&object.inode)
                    || (object.kind == SOCKET && self.vanished_socket);
                if object.kind == DIRECTORY {
                    children.push((object.name.to_owned(), object.inode));
                }
            }
        }
        for (name, inode) in children {
            self.count(0)?;
            let child = open_child(directory, &name)?;
            let child_token = DirectoryToken::read(child.metadata()?)?;
            // Bulk attributes describe the underlying entry at a mount point.
            // Check the actual opened directory too, before enumerating it.
            if child_token.device != self.device || child_token.inode != inode {
                return Err(unavailable());
            }
            self.visit(
                &child,
                &path.join(OsStr::from_bytes(name.to_bytes())),
                child_token,
                depth + 1,
                buffer,
            )?;
        }
        if DirectoryToken::read(directory.metadata()?)? != token {
            return Err(unavailable());
        }
        self.directories.push((path.to_owned(), token));
        Ok(())
    }
}

fn inventory(request: Request) -> io::Result<Option<Result>> {
    if request.identities.len() > MAX_IDENTITIES
        || !request.root.is_absolute()
        || fs::canonicalize(&request.root)?.as_os_str() != request.root.as_os_str()
    {
        return Err(unavailable());
    }
    let root = OpenOptions::new()
        .read(true)
        .custom_flags(DIRECTORY_FLAGS)
        .open(&request.root)?;
    if !is_apfs(&root)? {
        return Ok(None); // Use the portable lstat walk on other filesystems.
    }
    let token = DirectoryToken::read(root.metadata()?)?;
    let mut inventory = Inventory {
        device: token.device,
        identities: HashSet::new(),
        vanished_socket: request.vanished_socket,
        deadline: Instant::now() + Duration::from_secs(30),
        directories: Vec::new(),
        result: Result {
            used: false,
            objects: 1,
        },
    };
    for (device, inode) in request.identities {
        let inode = number(&inode)?;
        if inode == 0 {
            return Err(unavailable());
        }
        if device
            .as_deref()
            .map(number)
            .transpose()?
            .is_none_or(|dev| dev == token.device)
        {
            inventory.identities.insert(inode);
        }
    }
    inventory.visit(
        &root,
        &request.root,
        token,
        0,
        &mut AttributeBuffer([0; 32 * 1024]),
    )?;
    for (path, token) in inventory.directories {
        if Instant::now() >= inventory.deadline {
            return Err(limit());
        }
        if DirectoryToken::read(fs::symlink_metadata(path)?)? != token {
            return Err(unavailable());
        }
    }
    if fs::canonicalize(&request.root)?.as_os_str() != request.root.as_os_str() {
        return Err(unavailable());
    }
    Ok(Some(inventory.result))
}

pub(super) fn run() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut input)?;
    if input.len() > MAX_REQUEST_BYTES {
        return Err(limit());
    }
    let request = serde_json::from_slice(&input)?;
    let result = inventory(request)?;
    serde_json::to_writer(io::stdout().lock(), &result)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::os::unix::net::UnixListener;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn matches_hardlinked_vnodes_and_sockets_without_following_symlinks() {
        let id = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = fs::canonicalize(std::env::temp_dir()).unwrap();
        let fixture = Fixture(base.join(format!("inv-{}-{id:x}", std::process::id())));
        let root = fixture.0.join("w");
        let external = fixture.0.join("external");
        fs::create_dir_all(root.join("nested")).unwrap();
        fs::create_dir(&external).unwrap();
        let original = external.join("original");
        fs::write(&original, b"data").unwrap();
        symlink(&external, root.join("symlink")).unwrap();
        let original_stat = fs::metadata(&original).unwrap();
        let request = |vanished_socket| Request {
            root: root.clone(),
            identities: vec![(
                Some(original_stat.dev().to_string()),
                original_stat.ino().to_string(),
            )],
            vanished_socket,
        };
        // The native path deliberately declines non-APFS filesystems.
        let Some(proof) = inventory(request(true)).unwrap() else {
            return;
        };
        assert_eq!(proof.objects, 3);
        assert!(!proof.used);

        let alias = root.join("nested").join("alias");
        fs::hard_link(&original, &alias).unwrap();
        assert!(inventory(request(false)).unwrap().unwrap().used);
        fs::remove_file(alias).unwrap();

        // Keep paths below Darwin's sockaddr_un length limit even when temp_dir is long.
        let socket = root.join("s");
        let _listener = UnixListener::bind(socket).unwrap();
        assert!(!inventory(request(false)).unwrap().unwrap().used);
        assert!(inventory(request(true)).unwrap().unwrap().used);
    }
}
