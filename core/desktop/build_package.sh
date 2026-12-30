#!/usr/bin/env bash
# build_package.sh
# - Builds the Folio packages with Tauri, then checks the macOS app inside the new .dmg
# - The check fails when the app is signed under another identifier than local.folio.editor,
#   or when its Info.plist holds no reason for the local network
# - With --check, it runs the check alone on a given .app or .dmg and builds nothing
# - The check needs macOS (codesign, hdiutil, plutil), so on Ubuntu the script only builds
#
# Usage:
#   build_package.sh [--check APP_OR_DMG]
#
# Example:
#   core/desktop/build_package.sh --check /Applications/Folio.app
#   -> error lines that name the wrong identifier and the missing reason, then status 1
set -Eeuo pipefail

######################################################################
# CONSTANTS
######################################################################
# - The script's own name for log lines, and the identifier that macOS keeps the
#   Local Network answer under
# - Read by the functions, and never changed after this block
readonly SCRIPT_NAME="${0##*/}"
readonly EXPECTED_IDENTIFIER="local.folio.editor"

# - The folders of the script, the Tauri program, and the .dmg files it writes
# - Both paths hang from the folder of this script, so the caller may stand anywhere
SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly TAURI_BIN="$SCRIPT_DIR/../../web/node_modules/.bin/tauri"
readonly DMG_DIR="$SCRIPT_DIR/../target/release/bundle/dmg"

# - A private temp folder that holds the mount point of the .dmg, deleted by the EXIT trap
# - The marker file tells the trap that a mount was tried, so it detaches the image
TMP_DIR="$(cd -P "$(mktemp -d)" && pwd)"
readonly TMP_DIR
readonly MOUNT_DIR="$TMP_DIR/mount"
readonly MOUNT_MARKER="$TMP_DIR/mount_tried"

######################################################################
# AUXILIARY FUNCTIONS
######################################################################
# - Writes one log line to stderr: time, level, script name, event, then the key=value pairs
#
# Args:
#   level: info, warning, or error
#   event: short fixed text with no variable in it
#   rest:  key=value pairs that carry the variable data
#
# Example:
#   log info "package checked" "app=/tmp/Folio.app"
#   -> 2026-12-24T02:00:01Z level=info src=build_package.sh event="package checked" app=/tmp/Folio.app
log() {
  local level="$1" event="$2"
  shift 2
  printf '%s level=%s src=%s event="%s"%s\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$level" "$SCRIPT_NAME" "$event" "${*:+ $*}" >&2
}

# - Logs one error line and stops the script with status 1
#
# Args:
#   event: short fixed text
#   rest:  key=value pairs
#
# Example:
#   die "file not found" "path=/no/such/file"
#   -> one error line on stderr, then the script exits with status 1
die() {
  log error "$@"
  exit 1
}

# - Prints the header comment of this file, which is the help text
#
# Example:
#   usage
#   -> the lines from "build_package.sh" down to the example, without the leading "# "
usage() {
  awk 'NR > 2 && /^#/ { sub(/^# ?/, ""); print; next } NR > 2 { exit }' "$0"
}

######################################################################
# BUILD PACKAGE FUNCTIONS
######################################################################
# - Runs the Tauri build from the folder of the program, which builds the pages first
# - A failure stops the script, because this is a plain statement
#
# Example:
#   build_package
#   -> core/target/release/bundle/ holds the new packages
build_package() {
  # - Builds the pages, the program, and the packages, with the lockfile held fixed
  # - Runs in a subshell, so the caller's folder does not change
  [[ -x "$TAURI_BIN" ]] || die "tauri is not installed, run pnpm install in web/" "path=$TAURI_BIN"
  ( cd "$SCRIPT_DIR" && "$TAURI_BIN" build -- --locked )
}

# - Prints the path of the newest .dmg that the build wrote
# - The newest file wins, since an older build may sit beside it
#
# Outputs:
#   the full path of the .dmg, or nothing when there is none
#
# Example:
#   find_dmg
#   -> /repo/core/target/release/bundle/dmg/Folio_0.1.0_aarch64.dmg
find_dmg() {
  local _dmg_path _newest_path=""
  for _dmg_path in "$DMG_DIR"/*.dmg; do
    [[ -e "$_dmg_path" ]] || continue
    if [[ -z "$_newest_path" || "$_dmg_path" -nt "$_newest_path" ]]; then
      _newest_path="$_dmg_path"
    fi
  done
  printf '%s\n' "$_newest_path"
}

######################################################################
# CHECK PACKAGE FUNCTIONS
######################################################################
# - Mounts a .dmg read-only without showing it in Finder
# - Writes the marker first, so the EXIT trap detaches the image even when a later step fails
#
# Args:
#   dmg_path: the .dmg file
#
# Example:
#   _ct_mount_dmg "/tmp/Folio_0.1.0_aarch64.dmg"
#   -> the image is mounted at MOUNT_DIR
_ct_mount_dmg() {
  local dmg_path="$1"

  # - Marks the mount as tried, then mounts the image under the temp folder
  # - The mount point is private, so no other program looks into the image
  touch "$MOUNT_MARKER"
  mkdir "$MOUNT_DIR"
  hdiutil attach -nobrowse -readonly -noverify -quiet -mountpoint "$MOUNT_DIR" "$dmg_path" \
    || die "the .dmg did not mount" "path=$dmg_path"
}

# - Prints the path of the first .app on the mounted image
# - That is the app that people drag to Applications
#
# Outputs:
#   the full path of the .app, or nothing when the image holds none
#
# Example:
#   _ct_find_app
#   -> /private/var/folders/xx/T/tmp.k3J9/mount/Folio.app
_ct_find_app() {
  find "$MOUNT_DIR" -maxdepth 1 -name '*.app' | head -n 1
}

# - Detaches the mounted .dmg, and does nothing when no mount was tried
# - Called by the EXIT trap, so the image never stays mounted after a failure
#
# Example:
#   detach_dmg
#   -> hdiutil detaches the image at MOUNT_DIR
detach_dmg() {
  if [[ -f "$MOUNT_MARKER" ]]; then
    hdiutil detach -quiet "$MOUNT_DIR" 2>/dev/null \
      || hdiutil detach -force -quiet "$MOUNT_DIR" 2>/dev/null \
      || log warning "the .dmg is still mounted" "path=$MOUNT_DIR"
    rm -f -- "$MOUNT_MARKER"
  fi
}

# - Checks one .app: the signing identifier, the signature kind, the bound Info.plist,
#   and the reason text for the local network
# - Logs one error line for each problem, then stops once, so a person sees every problem
#
# Args:
#   app_path: the .app to check
#
# Example:
#   check_package "/Applications/Folio.app"
#   -> error lines such as: identifier is not local.folio.editor, found=folio-e4740150b742a4af
check_package() {
  local app_path="$1"
  local _info _identifier _reason _problem_count=0

  # - Reads the signature of the app, which codesign prints on standard error
  # - An app with no signature at all stops here
  if ! _info="$(codesign -dv "$app_path" 2>&1)"; then
    die "the app has no signature" "app=$app_path"
  fi
  _identifier="$(printf '%s\n' "$_info" | sed -n 's/^Identifier=//p')"

  # - Tests the identifier, which is the name under which macOS keeps the Local Network answer
  # - Another identifier makes macOS treat the app as new, and it refuses local connections
  if [[ "$_identifier" != "$EXPECTED_IDENTIFIER" ]]; then
    log error "signing identifier is not $EXPECTED_IDENTIFIER" "found=$_identifier" "app=$app_path"
    _problem_count=$(( _problem_count + 1 ))
  fi

  # - Tests that the signature is ad hoc and not made by the linker alone
  # - A linker signature does not bind the Info.plist, so Tauri's signing step must have run
  if ! grep -q 'adhoc' <<<"$_info" || grep -q 'linker-signed' <<<"$_info"; then
    log error "signature is not an ad hoc signature of the package" "app=$app_path"
    _problem_count=$(( _problem_count + 1 ))
  fi
  if grep -q '^Info.plist=not bound' <<<"$_info"; then
    log error "Info.plist is not bound to the signature" "app=$app_path"
    _problem_count=$(( _problem_count + 1 ))
  fi

  # - Reads the reason text for the local network from the Info.plist of the app
  # - An empty or missing text means macOS shows no reason, or no question at all
  _reason="$(plutil -extract NSLocalNetworkUsageDescription raw -o - "$app_path/Contents/Info.plist" 2>/dev/null || true)"   # absent key is a finding, not a failure
  if [[ -z "$_reason" ]]; then
    log error "Info.plist has no NSLocalNetworkUsageDescription" "app=$app_path"
    _problem_count=$(( _problem_count + 1 ))
  fi

  # - Stops the script once when any test failed, and reports the good case otherwise
  # - The count line tells how many problems the lines above named
  (( _problem_count == 0 )) || die "the package check failed" "problems=$_problem_count" "app=$app_path"
  log info "package checked" "app=$app_path" "identifier=$_identifier"
}

# - Checks a .dmg or a .app, whichever the path names
# - A .dmg is mounted first, and the app inside it is the one checked
#
# Args:
#   target_path: a .dmg file or a .app folder
#
# Example:
#   check_target "core/target/release/bundle/dmg/Folio_0.1.0_aarch64.dmg"
#   -> the app inside the .dmg is checked, then the image is detached by the EXIT trap
check_target() {
  local target_path="$1"
  local _app_path

  # - Picks the app: the folder itself, or the app on the mounted image
  # - Any other path type stops the script
  case "$target_path" in
    *.dmg)
      [[ -f "$target_path" ]] || die "file not found" "path=$target_path"
      _ct_mount_dmg "$target_path"
      _app_path="$(_ct_find_app)"
      [[ -n "$_app_path" ]] || die "the .dmg holds no .app" "path=$target_path"
      ;;
    *.app)
      [[ -d "$target_path" ]] || die "folder not found" "path=$target_path"
      _app_path="$target_path"
      ;;
    *)
      die "the path is neither a .dmg nor a .app" "path=$target_path"
      ;;
  esac
  check_package "$_app_path"
}

######################################################################
# ENTRYPOINT
######################################################################
# - Reads the command line, then builds the packages and checks the new .dmg
# - With --check, it checks the given path and builds nothing
#
# Args:
#   the command line of the script, passed on as "$@"
#
# Example:
#   main --check core/target/release/bundle/dmg/Folio_0.1.0_aarch64.dmg
#   -> a "package checked" line with the identifier local.folio.editor
main() {
  local _check_path="" _dmg_path _tool

  # - Reads the command line: --check and its path, or nothing
  # - An unknown option or word stops the script here, before any work
  while (( $# > 0 )); do
    case "$1" in
      --check)
        (( $# >= 2 )) || die "option needs a value" "option=$1"
        _check_path="$2"
        shift 2
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        die "unknown argument" "argument=$1"
        ;;
    esac
  done

  # - Checks the macOS tools before any work, since the check needs all of them
  # - Ubuntu has none of them, so a build there skips the check
  if [[ -n "$_check_path" || "$(uname -s)" == "Darwin" ]]; then
    for _tool in codesign hdiutil plutil; do
      command -v "$_tool" >/dev/null 2>&1 || die "required tool not found" "tool=$_tool"
    done
  fi

  # - Runs the check alone, or the build followed by the check of its .dmg
  # - On Ubuntu the build writes no .dmg, so no check follows
  if [[ -n "$_check_path" ]]; then
    check_target "$_check_path"
  else
    build_package
    if [[ "$(uname -s)" == "Darwin" ]]; then
      _dmg_path="$(find_dmg)"
      [[ -n "$_dmg_path" ]] || die "the build wrote no .dmg" "dir=$DMG_DIR"
      check_target "$_dmg_path"
    fi
  fi
}

# - Sets the two traps, then starts the script
# - ERR reports an untested failure, and EXIT detaches the image and deletes the temp folder
trap 'log error "command failed" "status=$?" "line=$LINENO" "command=$BASH_COMMAND"' ERR
trap 'detach_dmg; rm -rf -- "$TMP_DIR"' EXIT
main "$@"
