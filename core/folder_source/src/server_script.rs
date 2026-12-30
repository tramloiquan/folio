//! server_script.rs — the fixed shell scripts that run on the server, and their answers
//! - A script is fixed when Folio is built, and finds each name in a quoted value
//! - It says what it found with its exit code, and prints values that end with a zero byte
//! - Words of the server never leave this file, since it could repeat a password in them

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fmt::Display,
    io::{self, ErrorKind},
};

use ssh_connection::{ServerCommand, SshConnection};

use crate::{Error, Stamp};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// - Puts the shared first lines before a script
/// - `stamp PATH [-L]` sets `s` to the stamp, and `real PATH` sets `r` to the path without links
/// - The `/` after a path keeps line breaks at the end of its name, which `$(…)` would drop
macro_rules! script {
    ($body:literal) => {
        concat!(
            r#"export LC_ALL=C
stamp() {
  v=$(stat $2 -c '%s %Y %i %y' -- "$1") || exit 1
  set -- $v
  n=${5#*.}
  [ "$n" != "$5" ] || n=000000000
  s="$1 $2 $3 $n"
}
real() {
  r=$(readlink -f -- "$1" && echo /) || exit 1
  r=${r%??}
}
"#,
            $body
        )
    };
}

/// Resolves the folder `$1` and checks that it can be listed; prints its real path
pub(crate) const OPEN_SCRIPT: &str = script!(
    r#"stat -L -- "$1" >/dev/null || exit 1
[ -d "$1" ] || exit 14
cd "$1" 2>/dev/null && [ -r . ] || exit 11
r=$(pwd -P && echo /) || exit 1
printf '%s\0' "${r%??}"
"#
);

/// Prints the stamp and the real path of the ordinary file `$1`
pub(crate) const LOOK_SCRIPT: &str = script!(
    r#"stamp "$1" -L
[ -f "$1" ] || exit 12
real "$1"
printf '%s\0' "$s" "$r"
"#
);

/// - Finds the file that a save of `$1` reaches, and refuses one that may not be written
/// - Prints the write method, the group, the mode, and the real path
/// - A missing file has no group and no mode, and its folder must be there
pub(crate) const TARGET_SCRIPT: &str = script!(
    r#"if [ -e "$1" ]; then
  [ -f "$1" ] || exit 12
  [ -w "$1" ] || exit 11
  real "$1"
  v=$(stat -c '%a %u %g %h' -- "$r") || exit 1
  set -- $v
  d=${r%/*}/
  w=replace
  [ "$2" = "$(id -u)" ] && [ "$4" = 1 ] && [ -w "$d" ] && [ -x "$d" ] || w=in_place
  case " $(id -G) " in *" $3 "*) ;; *) w=in_place ;; esac
  l=$(ls -ld -- "$r")
  case ${l%% *} in *+) w=in_place ;; esac
  m=$(printf '%s\n' "$r" | sed 's/\\/\\134/g; s/ /\\040/g')
  if grep -qF -- " $m " /proc/self/mountinfo 2>/dev/null; then w=in_place; fi
  printf '%s\0' "$w" "$3" "$1" "$r"
elif [ -L "$1" ]; then
  exit 10
else
  e=$(stat -- "$1" 2>&1 >/dev/null)
  case $e in
    *': No such file or directory') ;;
    *) printf '%s\n' "$e" >&2; exit 1 ;;
  esac
  d=${1%/*}/
  stat -L -- "$d" >/dev/null || exit 1
  real "$d"
  printf '%s\0' replace '' '' "${r%/}/${1##*/}"
fi
"#
);

/// - Puts the waiting file `$1` in the place of `$2`, when that still has the stamp `$3`
/// - `$4` and `$5` are the group and the mode of the old file, or empty for a new one
/// - Prints the new stamp, and whether the file attributes were kept
/// - The waiting file is deleted on every way out, and the swap itself is one rename
pub(crate) const SWAP_SCRIPT: &str = script!(
    r#"t=$1
trap 'rm -f -- "$t"' EXIT
k=kept
if [ -n "$5" ]; then
  [ "$(stat -c %g -- "$t")" = "$4" ] || chgrp -- "$4" "$t" || exit 1
  cp --attributes-only --preserve=xattr -- "$2" "$t" 2>/dev/null || k=lost
  chmod -- "$5" "$t" || exit 1
fi
stamp "$t"
o=$s
s=
if [ -e "$2" ] || [ -L "$2" ]; then stamp "$2"; fi
[ "$s" = "$3" ] || exit 13
if [ -n "$3" ]; then
  mv -f -- "$t" "$2" || exit 1
else
  mv -n -- "$t" "$2"
  if [ -e "$t" ]; then
    if [ -e "$2" ] || [ -L "$2" ]; then exit 13; fi
    exit 1
  fi
fi
printf '%s\0' "$o" "$k"
"#
);

/// - Makes the new file or folder `$2`; `$1` is `file` or `folder`
/// - Refuses a name that is taken, a link included, and a folder above that is missing or may not be written
pub(crate) const CREATE_SCRIPT: &str = script!(
    r#"if [ -e "$2" ] || [ -L "$2" ]; then exit 15; fi
d=${2%/*}
[ -n "$d" ] || d=/
if [ ! -d "$d" ]; then
  if [ -e "$d" ]; then exit 14; fi
  exit 10
fi
[ -w "$d" ] && [ -x "$d" ] || exit 11
taken() { if [ -e "$2" ] || [ -L "$2" ]; then exit 15; fi; exit 1; }
case $1 in
  folder) mkdir -- "$2" || taken "$1" "$2" ;;
  *) (set -C; : >"$2") || taken "$1" "$2" ;;
esac
"#
);

/// - Renames or moves the entry `$1` to the path `$2`, where nothing may be
/// - Refuses a new path that is taken, and `mv -n` keeps a file that appears after that check
/// - Ends with `15` when the old path is still there and the new one is taken
pub(crate) const RENAME_SCRIPT: &str = script!(
    r#"if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 10; fi
if [ -e "$2" ] || [ -L "$2" ]; then exit 15; fi
d=${2%/*}
[ -n "$d" ] || d=/
if [ ! -d "$d" ]; then
  if [ -e "$d" ]; then exit 14; fi
  exit 10
fi
mv -n -- "$1" "$2"
if [ -e "$1" ] || [ -L "$1" ]; then
  if [ -e "$2" ] || [ -L "$2" ]; then exit 15; fi
  exit 1
fi
"#
);

/// - Deletes the entry `$1` for good; a link goes as the link, and what it leads to stays
pub(crate) const DELETE_SCRIPT: &str = script!(
    r#"if [ -L "$1" ]; then
  rm -f -- "$1" || exit 1
  exit 0
fi
[ -e "$1" ] || exit 10
d=${1%/*}
[ -n "$d" ] || d=/
[ -w "$d" ] && [ -x "$d" ] || exit 11
rm -rf -- "$1" || exit 1
"#
);

/// - Tells what the entry `$1` is, and counts the items below it up to the limit `$2`
/// - Prints `1` for a link and `0` otherwise, then `dir`, `file`, or `other`, the count, and `1` when cut
/// - Counts the zero bytes of `find -print0`, so a name with a line break counts once
pub(crate) const MEASURE_SCRIPT: &str = script!(
    r#"l=0
if [ -L "$1" ]; then l=1; elif [ ! -e "$1" ]; then exit 10; fi
k=other
if [ -d "$1" ]; then k=dir; elif [ -f "$1" ]; then k=file; fi
n=0
c=0
if [ "$l" = 0 ] && [ "$k" = dir ]; then
  [ -r "$1" ] && [ -x "$1" ] || exit 11
  n=$(find "$1" -print0 2>/dev/null | tr -cd '\000' | head -c "$(( $2 + 2 ))" | wc -c)
  n=$(( n - 1 ))
  [ "$n" -ge 0 ] || n=0
  if [ "$n" -gt "$2" ]; then n=$2; c=1; fi
fi
printf '%s\0' "$l" "$k" "$n" "$c"
"#
);

/// - Puts before a script what picks the files of the folder: no link, no waiting file of Folio, and
///   nothing below the folders that are left out, which `text_search.rs` names too
/// - `find . -type d \( … \) -prune -o -type f` starts every command that uses `files`
macro_rules! search_script {
    ($body:literal) => {
        concat!(
            r#"cd "$1" 2>/dev/null || { [ -d "$1" ] && exit 11; exit 10; }
[ -r . ] || exit 11
command -v find >/dev/null && command -v grep >/dev/null || exit 127
files() {
  find . -type d \( -name .git -o -name .svn -o -name .hg -o -name node_modules \) -prune \
    -o -type f ! -name '.folio-*.tmp' "$@"
}
until_input_closes() {
  trap 'exit 0' TERM
  read -r x
  kill -TERM -$$ 2>/dev/null
  exit 0
}
"#,
            $body
        )
    };
}

/// - Searches the folder `$1` for the pattern `$4`; `$2` is `regex` or `fixed`, and `$3` is `match`
///   when the case counts
/// - Prints `perl`, `extended`, or `fixed`, or `bad` for a pattern that `grep` refuses
/// - Then prints a path, a zero byte, and `number:line` for each match, and an empty path at the end
/// - A `grep` that cannot put a zero byte after a name, as in BusyBox, searches one file at a time,
///   and passes over a file that holds a zero byte
pub(crate) const SEARCH_SCRIPT: &str = search_script!(
    r#"case $4 in *[!\ -~]*) export LC_ALL=C.UTF-8 ;; *) export LC_ALL=C ;; esac
k=fixed m=-F
if [ "$2" = regex ]; then
  if printf 'x\n' | grep -qP -e x 2>/dev/null; then k=perl m=-P; else k=extended m=-E; fi
fi
i=
[ "$3" = match ] || i=-i
printf 'x\n' | grep -q $m $i -e "$4" >/dev/null 2>&1
[ $? -le 1 ] || { printf 'bad\0'; exit 0; }
printf '%s\0' "$k"
z=$(printf 'x\n' | grep -H --null -e x 2>/dev/null | tr '\0' @)
{
  if [ "$z" = '(standard input)@x' ]; then
    files -exec grep -HnIs --null $m $i -e "$4" /dev/null {} +
  else
    files -exec grep -qs $m $i -e "$4" {} \; -exec sh -c '
      m=$1 i=$2 p=$3
      shift 3
      for f; do
        [ "$(tr -d "\000" <"$f" | cksum)" = "$(cksum <"$f")" ] || continue
        grep -n $m $i -e "$p" "$f" | while IFS= read -r l; do printf "%s\0%s\n" "$f" "$l"; done
      done' folio "$m" "$i" "$4" {} +
  fi
  printf '\0'
} 2>/dev/null &
until_input_closes
"#
);

/// - Prints every file of the folder `$1`, each followed by a zero byte, and an empty path at the end
pub(crate) const LIST_SCRIPT: &str = search_script!(
    r#"{
  files -print0
  printf '\0'
} 2>/dev/null &
until_input_closes
"#
);

/// An answer is a few numbers and one path, which Linux keeps under 4,096 bytes
const MAX_ANSWER_BYTE_COUNT: usize = 64 * 1024;

/// Completes the message of `Error::ServerRefused`
pub(crate) const COMMAND_REFUSED: &str = "run a command that Folio needs";

/// The exit code of a shell that does not find a tool
const NO_TOOL_CODE: i32 = 127;

/// How a tool ends its message for each cause, since the scripts switch translation off
const CAUSE_LIST: [(&str, ErrorKind); 9] = [
    ("No such file or directory", ErrorKind::NotFound),
    ("Not a directory", ErrorKind::NotADirectory),
    ("Is a directory", ErrorKind::IsADirectory),
    ("Permission denied", ErrorKind::PermissionDenied),
    ("Operation not permitted", ErrorKind::PermissionDenied),
    ("Read-only file system", ErrorKind::ReadOnlyFilesystem),
    ("No space left on device", ErrorKind::StorageFull),
    ("Disk quota exceeded", ErrorKind::QuotaExceeded),
    ("File name too long", ErrorKind::InvalidFilename),
];

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes a stamp the way the scripts do, so that a script can compare the two texts
///
/// # Arguments
/// - `stamp`: the stamp, or `None` when no file may be there
///
/// # Returns
/// - size, seconds, file number, and nanoseconds, or an empty text
///
/// # Example
/// - Input: a stamp of a file with 2 bytes
/// - Output: `2 1798002789 17693275 034552981`
pub(crate) fn write_stamp(stamp: Option<Stamp>) -> String {
    stamp.map_or_else(String::new, |stamp| {
        format!(
            "{} {} {} {:09}",
            stamp.byte_count, stamp.modified_sec, stamp.file_number, stamp.modified_nanosec
        )
    })
}

/// - Reads a stamp that a script printed
///
/// # Arguments
/// - `text`: the text of the server
///
/// # Returns
/// - the stamp
///
/// # Errors
/// - an error of the kind `InvalidData` when the text is no stamp
///
/// # Example
/// - Input: `2 1798002789 17693275 034552981`
/// - Output: a stamp with `byte_count: 2` and `modified_nanosec: 34552981`
pub(crate) fn read_stamp(text: &[u8]) -> Result<Stamp, io::Error> {
    let text = std::str::from_utf8(text).unwrap_or_default();
    let part_list: Vec<&str> = text.split(' ').collect();
    let stamp = match part_list[..] {
        [byte_count, second, file_number, nanosecond] => (|| {
            Some(Stamp {
                byte_count: byte_count.parse().ok()?,
                modified_sec: second.parse().ok()?,
                modified_nanosec: nanosecond.parse().ok()?,
                file_number: file_number.parse().ok()?,
            })
        })(),
        _ => None,
    };
    stamp.ok_or_else(|| ErrorKind::InvalidData.into())
}

/// - Turns the exit code of a script into its error
///
/// # Arguments
/// - `exit_code`: how the script ended, or `None` when it was killed
/// - `action`: the verb of an error message, such as `read`
/// - `path`: the path of an error message
///
/// # Returns
/// - the variant of the code, or `Error::Io` for a code that names no cause
///
/// # Example
/// - Input: `Some(11)`, `search`, and `/srv/app`
/// - Output: `Error::NoPermission`
pub(crate) fn script_error(exit_code: Option<i32>, action: &'static str, path: String) -> Error {
    match exit_code {
        Some(10) => Error::NotFound { path },
        Some(11) => Error::NoPermission { action, path },
        Some(12) => Error::NotAFile { path },
        Some(13) => Error::Changed { path },
        Some(14) => Error::NotAFolder { path },
        Some(15) => Error::AlreadyExists { path },
        _ => Error::from_io(
            action,
            path,
            io::Error::other("the script on the server ended early"),
        ),
    }
}

//////////////////////////////////////////////////////////////////////
// RUN SCRIPT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Finds the cause in what a failed tool printed, without keeping its words
/// - Only the end counts, since the message holds a name before it
///
/// # Arguments
/// - `stderr`: the error text of the script
///
/// # Returns
/// - an error with the kind of the cause
///
/// # Example
/// - Input: `chgrp: changing group of 'a.md': Operation not permitted`
/// - Output: an error of the kind `PermissionDenied`
fn rs_find_cause(stderr: &[u8]) -> io::Error {
    let text = String::from_utf8_lossy(stderr);
    CAUSE_LIST
        .iter()
        .find(|(message, _)| text.trim_end().ends_with(&format!(": {message}")))
        .map_or_else(
            || io::Error::other("the server reported a failure"),
            |&(_, kind)| kind.into(),
        )
}

/// - Runs one script and gives the values it printed
///
/// # Arguments
/// - `connection`: the connection to the server
/// - `script`: one of the scripts of this file
/// - `argument_list`: its values, whatever bytes they hold
/// - `action`: the verb of an error message, such as `read`
/// - `path`: the path of an error message
///
/// # Returns
/// - as many values as the caller expects
///
/// # Errors
/// - `Error::NotFound`, `Error::NoPermission`, `Error::NotAFile`, `Error::NotAFolder`, or
///   `Error::Changed` when the script says so
/// - `Error::ConnectionLost` without a login, and then nobody knows whether the script ran
/// - `Error::ServerRefused` when the server runs no commands or lacks a tool
/// - `Error::Io` for any other failure, and for an answer that is none
///
/// # Example
/// - Input: `OPEN_SCRIPT` with `/tmp/site`, a link to `/srv/site`
/// - Output: the one value `/srv/site`
pub(crate) async fn run_script<const VALUE_COUNT: usize>(
    connection: &SshConnection,
    script: &'static str,
    argument_list: &[&[u8]],
    action: &'static str,
    path: impl Display,
) -> Result<[Vec<u8>; VALUE_COUNT], Error> {
    let command = argument_list
        .iter()
        .fold(ServerCommand::new(script), |command, argument| {
            command.argument(argument)
        });
    let output = connection
        .run_command(&command, MAX_ANSWER_BYTE_COUNT)
        .await
        .map_err(|err| Error::from_connection(COMMAND_REFUSED, err))?;
    let path_text = path.to_string();
    match output.exit_code {
        Some(0) => {
            let mut value_list: Vec<Vec<u8>> = output
                .stdout
                .split(|&byte| byte == 0)
                .map(Vec::from)
                .collect();
            // each value ends with a zero byte, so nothing may follow the last one
            let is_complete = value_list.pop().is_some_and(|rest| rest.is_empty());
            value_list
                .try_into()
                .ok()
                .filter(|_| is_complete)
                .ok_or_else(|| Error::from_io(action, path_text, ErrorKind::InvalidData.into()))
        }
        Some(NO_TOOL_CODE) => Err(Error::ServerRefused {
            host: connection.address().host().to_owned(),
            action: COMMAND_REFUSED,
        }),
        exit_code @ Some(10..=15) => Err(script_error(exit_code, action, path_text)),
        _ => Err(Error::from_io(
            action,
            path_text,
            rs_find_cause(&output.stderr),
        )),
    }
}
