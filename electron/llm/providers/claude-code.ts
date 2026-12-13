import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ContentBlock, Message } from '../prompt';
import { ProviderHttpError, type ProviderClient, type ProviderRoundResult } from './types';

// Claude Code (subscription) provider.
//
// Instead of calling the HTTP API with a key, this runs the locally
// installed, already logged-in `claude` CLI in headless print mode, so
// requests count against the user's Claude subscription. The "API key"
// field in settings holds the path to the `claude` binary instead
// ("claude" = look it up on PATH and in the usual install locations).
//
// The CLI is locked down to a plain vision chat: no built-in tools, no MCP
// servers, no settings / hooks / CLAUDE.md, no slash commands, no session
// files. The image goes in as a base64 content block on stdin
// (--input-format stream-json), so nothing is written to disk.

const MODELS = {
  fast: 'haiku',
  capable: 'sonnet',
} as const;

type CliBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

function isExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Apps started from the desktop often get a minimal PATH that lacks
// ~/.local/bin, so look in the usual install locations as well.
export function resolveClaudeBinary(setting: string): string | null {
  const value = setting.trim() || 'claude';
  if (value.includes('/')) return isExecutable(value) ? value : null;
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter),
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.claude', 'local'),
    '/usr/local/bin',
    '/usr/bin',
  ].filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, value);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export type ClaudeAuthStatus = {
  loggedIn?: boolean;
  authMethod?: string;
  configDirectory?: string;
};

function authStatus(bin: string, env: NodeJS.ProcessEnv): Promise<{ status: ClaudeAuthStatus; err: Error | null }> {
  return new Promise((resolve) => {
    execFile(bin, ['auth', 'status'], { timeout: 15_000, env }, (err, stdout) => {
      let status: ClaudeAuthStatus = {};
      try {
        status = JSON.parse(stdout);
      } catch {
        /* leave empty */
      }
      resolve({ status, err });
    });
  });
}

// A terminal may set CLAUDE_CONFIG_DIR (e.g. ~/.claude-home) while an app
// launched from the desktop does not, so the CLI would read ~/.claude and
// report "not logged in". When the variable is unset, try ~/.claude first,
// then any other ~/.claude* directory that holds credentials, and keep the
// first one that is logged in.
let cachedEnv: { bin: string; env: NodeJS.ProcessEnv } | null = null;

export async function resolveClaudeEnv(
  bin: string,
): Promise<{ env: NodeJS.ProcessEnv; status: ClaudeAuthStatus; err: Error | null }> {
  if (cachedEnv && cachedEnv.bin === bin) {
    const r = await authStatus(bin, cachedEnv.env);
    if (r.status.loggedIn) return { env: cachedEnv.env, ...r };
    cachedEnv = null;
  }
  const first = await authStatus(bin, process.env);
  if (first.status.loggedIn || process.env.CLAUDE_CONFIG_DIR) {
    if (first.status.loggedIn) cachedEnv = { bin, env: process.env };
    return { env: process.env, ...first };
  }
  const home = homedir();
  let dirs: string[] = [];
  try {
    dirs = readdirSync(home)
      .filter((n) => n.startsWith('.claude') && n !== '.claude' && n !== '.claude.json')
      .map((n) => join(home, n))
      .filter((d) => existsSync(join(d, '.credentials.json')));
  } catch {
    /* no candidates */
  }
  for (const dir of dirs) {
    const env = { ...process.env, CLAUDE_CONFIG_DIR: dir };
    const r = await authStatus(bin, env);
    if (r.status.loggedIn) {
      cachedEnv = { bin, env };
      return { env, ...r };
    }
  }
  return { env: process.env, ...first };
}

function textOf(content: Message['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as ContentBlock[])
    .filter((p): p is Extract<ContentBlock, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

// The CLI takes one user turn on stdin, so flatten the conversation: system
// messages become --system-prompt, images are attached up front, and earlier
// turns are replayed as a labelled transcript before the latest request.
function flatten(messages: Message[]): { system: string; content: CliBlock[] } {
  let system = '';
  const images: CliBlock[] = [];
  const turns: Array<{ role: 'user' | 'assistant'; text: string }> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      system += textOf(msg.content) + '\n';
      continue;
    }
    if (msg.role === 'user') {
      if (Array.isArray(msg.content)) {
        for (const part of msg.content as ContentBlock[]) {
          if (part.type !== 'image_url') continue;
          const m = part.image_url.url.match(/^data:(image\/[\w+.-]+);base64,(.*)$/);
          if (m) images.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
        }
      }
      turns.push({ role: 'user', text: textOf(msg.content) });
      continue;
    }
    if (msg.role === 'assistant') {
      const t = textOf(msg.content);
      if (t) turns.push({ role: 'assistant', text: t });
    }
    // Tool messages cannot occur: this provider advertises no tools.
  }

  let text: string;
  if (turns.length <= 1) {
    text = turns[0]?.text ?? '';
  } else {
    const history = turns
      .slice(0, -1)
      .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.text}`)
      .join('\n\n');
    text = `Earlier in this conversation:\n\n${history}\n\nCurrent request:\n${turns[turns.length - 1].text}`;
  }

  return { system: system.trim(), content: [...images, { type: 'text', text }] };
}

export const claudeCodeProvider: ProviderClient = {
  id: 'claudecode',
  displayName: 'Claude Code (subscription)',

  pickModel(req) {
    return req.tier === 'capable' ? MODELS.capable : MODELS.fast;
  },

  supports(cap) {
    return cap === 'vision';
  },

  async runRound(model, messages, binarySetting, _tools, signal, onChunk) {
    const bin = resolveClaudeBinary(binarySetting);
    if (!bin) {
      throw new Error(
        `Claude Code CLI not found ("${binarySetting}"). Put the full path to "claude" in /settings.`,
      );
    }
    const { env } = await resolveClaudeEnv(bin);
    return new Promise<ProviderRoundResult>((resolve, reject) => {

      const { system, content } = flatten(messages);
      const args = [
        '-p',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--model', model,
        '--tools', '',
        '--setting-sources', '',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--system-prompt', system || 'You are a concise, helpful assistant.',
      ];

      const child = spawn(bin, args, { cwd: tmpdir(), env, stdio: ['pipe', 'pipe', 'pipe'] });
      let contentText = '';
      let stderr = '';
      let buffer = '';
      let resultError: string | null = null;
      let settled = false;

      const finish = (err: Error | null) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve({ contentText, toolCalls: [], finishReason: 'end_turn' });
      };
      const onAbort = () => {
        child.kill('SIGTERM');
        finish(new Error('Canceled'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      const handleLine = (line: string) => {
        if (!line.trim()) return;
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev.type === 'stream_event') {
          const d = ev.event?.type === 'content_block_delta' ? ev.event.delta : null;
          if (d?.type === 'text_delta' && typeof d.text === 'string' && d.text.length > 0) {
            contentText += d.text;
            onChunk(d.text);
          }
        } else if (ev.type === 'result' && ev.is_error) {
          resultError = typeof ev.result === 'string' ? ev.result : ev.subtype ?? 'unknown error';
        }
      };

      child.stdout.setEncoding('utf-8');
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        lines.forEach(handleLine);
      });
      child.stderr.setEncoding('utf-8');
      child.stderr.on('data', (chunk: string) => {
        if (stderr.length < 4000) stderr += chunk;
      });
      child.on('error', (err) => finish(new Error(`Could not start Claude Code: ${err.message}`)));
      child.on('close', (code) => {
        handleLine(buffer);
        if (resultError) {
          // Login problems should stop the provider chain like a bad key.
          const auth = /log ?in|auth|credential|unauthori[sz]ed/i.test(resultError);
          finish(
            auth
              ? new ProviderHttpError(`Claude Code: ${resultError}`, 401, 'claudecode')
              : new Error(`Claude Code: ${resultError}`),
          );
        } else if (code !== 0 && !contentText) {
          finish(new Error(`Claude Code exited with code ${code}: ${stderr.trim().slice(0, 240)}`));
        } else {
          finish(null);
        }
      });

      child.stdin.on('error', () => {
        /* reported through 'close' */
      });
      child.stdin.end(
        JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n',
      );
    });
  },
};
