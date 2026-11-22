const { execFile } = require('node:child_process');

const RESTRICTED_TOOLS = [
  '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'apps',
  '--disable', 'browser_use', '--disable', 'hooks', '--disable', 'plugins', '--disable', 'view_image',
  '--disable', 'image_generation', '-c', 'web_search="disabled"'
];

function codexEnvironment() {
  // Keep the CLI's normal authentication location without forwarding the host's other credentials.
  const keys = /^(?:PATH|HOME|USERPROFILE|CODEX_HOME|LANG|LC_ALL|LC_CTYPE|SYSTEMROOT|WINDIR|PATHEXT|APPDATA|LOCALAPPDATA|XDG_RUNTIME_DIR)$/i;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.test(key))), RUST_LOG: 'off' };
}

function claudeEnvironment() {
  // Claude Code reads its sign-in from the macOS keychain, which needs the login user name.
  const keys = /^(?:USER|LOGNAME|TMPDIR|CLAUDE_CONFIG_DIR)$/i;
  const { RUST_LOG, ...base } = codexEnvironment();
  return { ...base, ...Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.test(key))) };
}

function runPrompt(executable, args, prompt, { cwd, signal, timeoutMs, maxBuffer, env = codexEnvironment() }) {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, {
      cwd, env, signal, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer, windowsHide: true
    }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

module.exports = { RESTRICTED_TOOLS, codexEnvironment, claudeEnvironment, runPrompt };
