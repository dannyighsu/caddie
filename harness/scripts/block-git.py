#!/usr/bin/env python3
"""PreToolUse hook that blocks `git push` in the live caddie checkout.

Wired by harness/.claude/settings.json. Reads the hook payload from stdin (JSON
with `tool_name`, `tool_input.command` and `cwd`) and emits a deny decision when
the push would land in the checkout the harness is running from.

## What it protects, and why that is a repo and not a path

The thing that must not be pushed is the *live install*: the files that govern
this run — `permissions.json`, `SYSTEM.md`, `agent.json`, `config/`, these very
hooks — are read live rather than compiled, so a change to one of them in that
tree is already in force and is not a proposal anybody reviews. A clone is the
opposite: its only route back is a pull request nobody here can merge.

So the question is which *repo* the push would act on, which is what this asks.
It used to ask something cheaper instead — does the command string mention a
path under `mounts/`? — and that was wrong in both directions. It denied a cloud
coding session pushing its own task branch, because `cloud-coding-session` has
it clone the target repo at the *workspace root* (Claude Code discovers
`CLAUDE.md` from the working directory, so a repo one level down means the
project's conventions never load). Every such session then fell through to the
runner's rescue path on every turn, with a runner-authored WIP message. And it
would have allowed pushing anything that merely had `mounts/` in its argv.

## The rule

Deny when, and only when:

1. The repo the push would act on cannot be resolved — git won't run, or the
   directory is not a checkout. Fail closed: the live install is the case that
   matters and guessing is how it gets pushed.
2. That repo is the checkout the harness runs from. `HARNESS_ROOT` lives inside
   it, which is how this is known by path rather than by guess, and the runtime
   sets `HARNESS_ROOT` on every run (runtime/claude-code.ts).
3. `HARNESS_ROOT` is unknown *and* the repo carries caddie's identity — an
   `origin` remote naming the caddie repo, or a `harness/` + `portal/` pair at
   its toplevel. Without `HARNESS_ROOT` there is no way to tell this install's
   live tree from a clone of it, so this errs toward the install.

Everything else is allowed: a repo mounted under `mounts/`, a cloud session's
clone at its workspace root — including a clone of caddie itself, which is how
a session gets a pull request onto this repo — and any unrelated repo.

Never breaks the agent. Malformed input, an unreadable payload or a git that
isn't there exit 0 (allow) for anything that isn't a push; only an unresolvable
*push* denies.
"""

import json
import os
import re
import shlex
import subprocess
import sys

TIMEOUT_S = 5

# Looks-like-a-push, used as the cheap pre-filter and to decide whether a
# command that could not be tokenized should be treated as one. The precise
# answer comes from shlex.
LOOSE_PUSH_RE = re.compile(r"\bgit\b[^;&|]*\bpush\b")

# `git` options that take a separate value, so the subcommand isn't mistaken for
# one of their arguments.
GIT_OPTS_WITH_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"}

# An `origin` naming the caddie repo, in either ssh or https form:
#   git@github.com:dannyighsu/caddie.git   https://github.com/dannyighsu/caddie
CADDIE_REMOTE_RE = re.compile(r"[/:][^/:]+/caddie(?:\.git)?/?$", re.IGNORECASE)

# The hidden-harness marker: this repo's two top-level halves, together.
CADDIE_MARKER_DIRS = ("harness", "portal")


def respond_deny(reason):
    print(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": reason,
                }
            }
        )
    )
    sys.exit(0)


def git_out(args, cwd=None):
    """Stdout of a git command, or None if git failed, is missing or hung."""
    try:
        done = subprocess.run(
            ["git"] + list(args),
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=TIMEOUT_S,
        )
    except Exception:
        return None
    if done.returncode != 0:
        return None
    return done.stdout.strip()


def real(path):
    try:
        return os.path.realpath(path)
    except Exception:
        return path


def contains(parent, child):
    """Is `child` the same path as `parent`, or inside it?"""
    parent, child = real(parent), real(child)
    if parent == child:
        return True
    return child.startswith(parent.rstrip(os.sep) + os.sep)


# --------------------------------------------------------------------------- #
# Reading the command
# --------------------------------------------------------------------------- #


def segments(command):
    """The command split on shell operators, so each piece has one cwd."""
    return re.split(r"\|\||&&|;|\||\n", command)


def tokens(segment):
    """Tokens of one segment, or None if it can't be read as shell words.

    `shlex` is what keeps a *quoted* mention of a push from looking like one:
    `grep -rn "git push" docs/` tokenizes to ['grep', '-rn', 'git push',
    'docs/'], and no token equals `git`. The old regex matched that string and
    denied the grep.
    """
    cleaned = segment.strip().lstrip("(").rstrip(")").strip()
    if not cleaned:
        return []
    try:
        return shlex.split(cleaned, comments=True)
    except ValueError:
        return None


def strip_env_assignments(toks):
    """Drop a leading `FOO=bar` run, and `env`/`command`, to find the real argv0."""
    i = 0
    while i < len(toks):
        tok = toks[i]
        if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tok):
            i += 1
        elif tok in ("env", "command", "nohup", "time", "sudo"):
            i += 1
        else:
            break
    return toks[i:]


def parse_git(toks):
    """`(subcommand, dash_c_path)` if these tokens invoke git, else None."""
    toks = strip_env_assignments(toks)
    if not toks:
        return None
    argv0 = toks[0]
    if argv0 != "git" and not argv0.endswith("/git"):
        return None

    dash_c = None
    i = 1
    while i < len(toks):
        tok = toks[i]
        if tok == "-C" and i + 1 < len(toks):
            dash_c = toks[i + 1]
            i += 2
        elif tok.startswith("--git-dir=") or tok.startswith("--work-tree="):
            dash_c = tok.split("=", 1)[1]
            i += 1
        elif tok in GIT_OPTS_WITH_VALUE:
            i += 2
        elif tok.startswith("-"):
            i += 1
        else:
            return (tok, dash_c)
    return (None, dash_c)


def cd_target(toks):
    """The directory a segment changes to, if it is a `cd`."""
    toks = strip_env_assignments(toks)
    if len(toks) >= 2 and toks[0] == "cd" and not toks[1].startswith("-"):
        return toks[1]
    return None


def push_targets(command, cwd):
    """Directories a push in `command` would act on.

    Returns `None` when the command cannot be tokenized but still looks like a
    push — the caller denies, rather than reading a command it does not
    understand as harmless.
    """
    targets = []
    here = cwd
    unreadable = False

    for segment in segments(command):
        toks = tokens(segment)
        if toks is None:
            unreadable = True
            continue

        dest = cd_target(toks)
        if dest is not None:
            here = dest if os.path.isabs(dest) else os.path.normpath(os.path.join(here, dest))
            continue

        parsed = parse_git(toks)
        if parsed is None:
            continue
        subcommand, dash_c = parsed
        if subcommand != "push":
            continue

        at = here
        if dash_c:
            at = dash_c if os.path.isabs(dash_c) else os.path.normpath(os.path.join(here, dash_c))
        targets.append(at)

    if unreadable and not targets and LOOSE_PUSH_RE.search(command):
        return None
    return targets


# --------------------------------------------------------------------------- #
# Identifying the repo
# --------------------------------------------------------------------------- #


def toplevel(directory):
    """The work tree the push would act on, or None if there isn't one."""
    if not os.path.isdir(directory):
        return None
    return git_out(["rev-parse", "--show-toplevel"], cwd=directory) or None


def live_install_root():
    """The toplevel of the checkout the harness runs from, or None.

    `HARNESS_ROOT` is `<checkout>/harness`, set by the runtime on every run. Its
    git toplevel is asked for rather than assumed, so a harness directory that
    is not where this expects still resolves; the parent is the fallback for a
    checkout git can't read.
    """
    harness_root = os.environ.get("HARNESS_ROOT")
    if not harness_root or not os.path.isdir(harness_root):
        return None
    top = toplevel(harness_root)
    if top:
        return top
    return os.path.dirname(real(harness_root.rstrip(os.sep)))


def looks_like_caddie(top):
    """Does this work tree carry caddie's identity?"""
    url = git_out(["remote", "get-url", "origin"], cwd=top)
    if url and CADDIE_REMOTE_RE.search(url.strip()):
        return True
    return all(os.path.isdir(os.path.join(top, d)) for d in CADDIE_MARKER_DIRS)


UNRESOLVED_MSG = (
    "`git push` is blocked here because this hook could not work out which "
    "repository the push would act on — {where} is not inside a git work tree, "
    "or git could not be run. It denies rather than guess, because the one repo "
    "that must never be pushed is the live caddie checkout this run is governed "
    "by. Run the push from inside the checkout you mean to push, or name it with "
    "`git -C <path> push`."
)

LIVE_MSG = (
    "`git push` is blocked for {top} — that is the live caddie checkout this "
    "run is executing from, and its hooks, permissions and instructions are "
    "read live, so a change there is already in force rather than a proposal "
    "anybody reviews. Work on a clone and open a pull request: mount it with "
    '`python3 "$HARNESS_ROOT/scripts/mount-repo.py" "$HARNESS_ROOT"` and push '
    "from `mounts/<name>`, or, in a cloud coding session, push the clone at "
    "your own workspace root. Pushing any other repository — including a clone "
    "of caddie — is allowed."
)

UNKNOWN_INSTALL_MSG = (
    "`git push` is blocked for {top}: it looks like a caddie checkout, and with "
    "HARNESS_ROOT unset this hook cannot tell a clone of caddie from the live "
    "install a change there would be in force in. It errs toward the install. "
    "Set HARNESS_ROOT, or push from a mounted clone."
)


def decide(command, cwd):
    """The deny reason for this command, or None to allow it."""
    targets = push_targets(command, cwd)
    if targets is None:
        return UNRESOLVED_MSG.format(where="the command")
    for directory in targets:
        top = toplevel(directory)
        if top is None:
            return UNRESOLVED_MSG.format(where=directory)
        live = live_install_root()
        if live is not None:
            if contains(live, top):
                return LIVE_MSG.format(top=top)
        elif looks_like_caddie(top):
            return UNKNOWN_INSTALL_MSG.format(top=top)
    return None


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        sys.exit(0)

    if not isinstance(data, dict) or data.get("tool_name") != "Bash":
        sys.exit(0)

    tool_input = data.get("tool_input")
    command = tool_input.get("command", "") if isinstance(tool_input, dict) else ""
    if not isinstance(command, str) or not command:
        sys.exit(0)

    # Cheap reject first: most commands are not pushes and should cost nothing.
    if not LOOSE_PUSH_RE.search(command):
        sys.exit(0)

    cwd = data.get("cwd")
    if not isinstance(cwd, str) or not cwd:
        cwd = os.environ.get("CADDIE_WORKSPACE") or os.getcwd()

    try:
        reason = decide(command, cwd)
    except Exception:
        # A push this hook crashed on is still a push it cannot vouch for.
        reason = UNRESOLVED_MSG.format(where="the command")

    if reason:
        respond_deny(reason)
    sys.exit(0)


if __name__ == "__main__":
    main()
