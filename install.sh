#!/bin/sh
# Installs the standalone Yardmaster binary (no Node or npm needed). Anything after "--" is run with it:
#   curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh -s -- start
#   curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh -s -- start --join 'LINK'
# Options: YARDMASTER_VERSION=v0.9.6 (default: latest), YARDMASTER_INSTALL_DIR=~/bin (default: ~/.local/bin),
#   YARDMASTER_UPDATE=1 (replace an install whose hub or worker is running)
set -eu

repo="g4m35/yardmaster"
script="https://raw.githubusercontent.com/$repo/main/install.sh"
npm_install="npm install -g https://github.com/$repo/releases/latest/download/yardmaster.tgz"
version="${YARDMASTER_VERSION:-latest}"
dir="${YARDMASTER_INSTALL_DIR:-$HOME/.local/bin}"
update="${YARDMASTER_UPDATE:-}"
tmp=""

fail() { echo "$1" >&2; exit 1; }

# Prints the release asset for this computer.
asset() {
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "The Yardmaster binary supports macOS and Linux. Here, install Node 22.16 or later and run: $npm_install && ym start" ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "There is no Yardmaster binary for a $(uname -m) processor. Install Node 22.16 or later and run: $npm_install && ym start" ;;
  esac
  if [ "$os-$arch" = darwin-x64 ]; then
    fail "There is no Yardmaster binary for Intel Macs. Install Node 22.16 or later and run: $npm_install && ym start"
  fi
  echo "yardmaster-$os-$arch"
}

is_yardmaster() { "$1" help 2> /dev/null < /dev/null | grep -q Yardmaster; }
hub_runs() { "$1" hub status 2> /dev/null < /dev/null | grep -q "Hub running"; }
knows() { "$1" help 2> /dev/null < /dev/null | grep -q -- "$2"; }
# On a joined computer. Versions that do not know the question would start a worker instead of answering it.
worker_runs() { knows "$1" "  ym leave " && "$1" worker status 2> /dev/null < /dev/null | grep -Eq "Taking tasks|Not connected"; }
version_of() { "$1" --version 2> /dev/null < /dev/null; }

# Whether version $1 is older than $2.
older() {
  awk -v a="$1" -v b="$2" 'BEGIN { split(a, x, /[.-]/); split(b, y, /[.-]/); for (i = 1; i <= 3; i++) if (x[i] + 0 != y[i] + 0) exit !(x[i] + 0 < y[i] + 0); exit 1 }'
}

# The version this run would install, without downloading it.
wanted_version() {
  if [ "$version" != latest ]; then echo "${version#v}"; return; fi
  latest="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$repo/releases/latest")" || return 1
  echo "${latest##*/v}"
}

# Says why the install at $1 stays, or returns 1 when it should be replaced.
keep_existing() {
  have="$(version_of "$1")" || return 1
  if [ "$1" != "$dir/ym" ]; then
    echo "Yardmaster $have is already installed at $1. To update it, run: $npm_install"
    return 0
  fi
  want="$(wanted_version)" || { echo "Yardmaster $have is already installed. Could not look up the newest version."; return 0; }
  if [ "$have" = "$want" ] || { [ "$version" = latest ] && ! older "$have" "$want"; }; then
    echo "Yardmaster $have is already installed."
    return 0
  fi
  if [ -z "$update" ] && hub_runs "$1"; then
    echo "Yardmaster $have is installed and its hub is running, so it was not replaced with $want."
    echo "Update the hub and its other machines together, when no work is running: curl -fsSL $script | YARDMASTER_UPDATE=1 sh"
    return 0
  fi
  if [ -z "$update" ] && worker_runs "$1"; then
    echo "Yardmaster $have is installed and takes tasks for your hub, so it was not replaced with $want."
    echo "To update it when no work is running: curl -fsSL $script | YARDMASTER_UPDATE=1 sh && $1 worker restart"
    return 0
  fi
  echo "Updating Yardmaster $have to $want."
  return 1
}

install_binary() {
  name="$(asset)"
  if [ "$version" = latest ]; then base="https://github.com/$repo/releases/latest/download"; else base="https://github.com/$repo/releases/download/$version"; fi
  mkdir -p "$dir"
  # Inside the install folder: some systems refuse to run programs from /tmp, and a rename here replaces ym in one step.
  tmp="$(mktemp -d "$dir/.ym-install.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT

  echo "Downloading $name ($version)..."
  curl -fsSL "$base/$name" -o "$tmp/ym"
  curl -fsSL "$base/$name.sha256" -o "$tmp/ym.sha256"
  expected="$(cut -d' ' -f1 "$tmp/ym.sha256")"
  if command -v sha256sum > /dev/null 2>&1; then actual="$(sha256sum "$tmp/ym" | cut -d' ' -f1)"; else actual="$(shasum -a 256 "$tmp/ym" | cut -d' ' -f1)"; fi
  [ "$expected" = "$actual" ] || fail "Checksum mismatch; not installing. Expected $expected, got $actual."

  chmod +x "$tmp/ym"
  installed="$("$tmp/ym" --version < /dev/null)" || fail "The Yardmaster binary cannot run on this computer, so it was not installed. This is usual on Alpine and other Linux systems without glibc. Install Node 22.16 or later and run: $npm_install && ym start"
  mv "$tmp/ym" "$dir/ym"
  ln -sf ym "$dir/yardmaster"
  rm -rf "$tmp"
  echo "Installed Yardmaster $installed in $dir"
  if hub_runs "$dir/ym"; then echo "The running hub still uses the version before. When no work is running, run: $dir/ym hub restart"; fi
  if worker_runs "$dir/ym"; then echo "This computer still takes tasks with the version before. When no work is running, run: $dir/ym worker restart"; fi
}

# In a function, so a download of this script that breaks off runs nothing.
main() {
  ym="$dir/ym"
  if [ ! -x "$ym" ]; then
    found="$(command -v ym || true)"
    if [ -n "$found" ] && is_yardmaster "$found"; then ym="$found"; fi
  fi
  if [ ! -x "$ym" ] || ! keep_existing "$ym"; then install_binary; fi

  if [ $# -gt 0 ]; then
    wanted="  ym start "
    asked="$*"
    # Quoted, because the link holds a character some shells give a meaning.
    for word in "$@"; do if [ "$word" = --join ]; then wanted=" --join "; asked="$(printf "'%s' " "$@")"; fi; done
    if [ "$1" = start ] && ! knows "$ym" "$wanted"; then
      if [ "$ym" = "$dir/ym" ]; then update_command="curl -fsSL $script | YARDMASTER_UPDATE=1 sh -s -- $asked"; else update_command="$npm_install && ym $asked"; fi
      fail "This version cannot do that yet. Update it first: $update_command"
    fi
    # Standard input is this script, so the command must not read it.
    "$ym" "$@" < /dev/null
    exit $?
  fi
  hash -r
  # Another program called ym can come first on the PATH.
  if [ "$ym" = "$dir/ym" ] && [ "$(command -v ym || true)" != "$ym" ]; then
    echo "To type ym in a terminal, add this to your shell profile: export PATH=\"$dir:\$PATH\""
  fi
  echo
  echo "Paste this into your coding agent to finish the setup:"
  echo
  "$ym" prompt < /dev/null 2> /dev/null || echo "Set up Yardmaster in this project with ym setup, then use it for jobs with two or more separate parts."
}

main "$@"
