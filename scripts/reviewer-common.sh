#!/usr/bin/env bash

is_codex_sandbox() {
  [[ -n "${CODEX_SANDBOX:-}" ]]
}

claude_needs_host_execution() {
  is_codex_sandbox && has_claude_local_state
}

trim() {
  printf '%s' "$1" | awk '{$1=$1; print}'
}

claude_config_path() {
  printf '%s/.claude.json' "${HOME}"
}

claude_settings_dir() {
  printf '%s/.claude' "${HOME}"
}

has_claude_local_state() {
  [[ -f "$(claude_config_path)" && -d "$(claude_settings_dir)" ]]
}

strip_ansi() {
  perl -pe 's/\e\[[0-9;?]*[ -\/]*[@-~]//g; s/\e\].*?\a//g; s/\r//g;'
}

status_codex() {
  if ! command -v codex >/dev/null 2>&1; then
    echo "missing|Codex CLI not installed"
    return
  fi

  local output
  output="$(codex login status 2>&1 || true)"
  output="$(printf '%s\n' "$output" | rg -v '^WARNING: proceeding, even though we could not update PATH:' || true)"
  if printf '%s' "$output" | rg -q "Logged in"; then
    echo "ready|$(trim "$output")"
    return
  fi
  echo "auth|$(trim "$output")"
}

status_claude() {
  if ! command -v claude >/dev/null 2>&1; then
    echo "missing|Claude CLI not installed"
    return
  fi

  local output
  output="$(claude auth status 2>&1 || true)"
  if printf '%s' "$output" | rg -q '"loggedIn"[[:space:]]*:[[:space:]]*true'; then
    echo "ready|$(trim "$output")"
    return
  fi
  if claude_needs_host_execution; then
    echo "unknown|Claude local state exists, but Codex sandbox cannot verify or use Claude auth directly; run outside sandbox or via escalated execution"
    return
  fi
  if printf '%s' "$output" | rg -q '"loggedIn"[[:space:]]*:[[:space:]]*false'; then
    echo "auth|$(trim "$output")"
    return
  fi
  echo "unknown|$(trim "$output")"
}

# "gemini" names the reviewer; the transport is the Antigravity CLI (agy).
status_gemini() {
  if ! command -v agy >/dev/null 2>&1; then
    echo "missing|Antigravity CLI (agy) not installed"
    return
  fi

  local output
  if output="$(agy models </dev/null 2>&1)"; then
    echo "ready|agy can list models"
    return
  fi
  echo "auth|agy cannot list models: $(trim "$(printf '%s' "$output" | tail -n 1)")"
}

get_status() {
  case "$1" in
    codex) status_codex ;;
    claude) status_claude ;;
    gemini) status_gemini ;;
    *)
      echo "unknown|Unsupported reviewer: $1"
      ;;
  esac
}

run_gemini_headless() {
  local prompt="$1"
  local args=(--mode plan --sandbox --print-timeout "${GEMINI_HEADLESS_TIMEOUT:-300s}")
  if [[ -n "${GEMINI_HEADLESS_MODEL:-}" ]]; then
    args+=(--model "$GEMINI_HEADLESS_MODEL")
  fi
  agy "${args[@]}" --print "$prompt" </dev/null
}

run_claude_headless() {
  local prompt="$1"
  if claude_needs_host_execution; then
    echo "Claude headless execution is unavailable inside Codex sandbox; rerun outside sandbox or with escalated execution." >&2
    return 1
  fi
  if command -v script >/dev/null 2>&1; then
    script -q /dev/null claude -p "$prompt" --tools "" --no-session-persistence | strip_ansi
    return
  fi
  printf '%s' "$prompt" | claude -p --tools "" --no-session-persistence | strip_ansi
}
