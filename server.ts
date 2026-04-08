#!/usr/bin/env node
import { createInterface } from 'readline';
import { execSync } from 'child_process';
import { existsSync } from 'fs';

interface MCPRequest {
  jsonrpc: string;
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

function send(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function validateDirectory(directory: string): void {
  if (!directory || typeof directory !== 'string') {
    throw new Error('directory must be a non-empty string');
  }
  if (!directory.startsWith('/')) {
    throw new Error('directory must be an absolute path');
  }
  if (/[;`$|&<>]/.test(directory)) {
    throw new Error('directory contains invalid characters');
  }
}

function validateHost(host: string): void {
  if (!/^[a-zA-Z0-9@._-]+$/.test(host)) {
    throw new Error('host contains invalid characters; must match hostname/IP pattern');
  }
}

function buildCmd(
  userMessage: string,
  host: string | undefined,
  directory: string,
  flagStr: string
): string {
  if (host) {
    const b64 = Buffer.from(userMessage).toString('base64');
    return `ssh ${host} "bash -lc 'cd ${directory} && claude -p \\\"\\$(echo ${b64} | base64 -d)\\\" ${flagStr}'"`;
  }
  return `claude -p ${JSON.stringify(userMessage)} ${flagStr}`;
}

function buildFlags(model?: string, effort?: string): string {
  const flags = ['--dangerously-skip-permissions'];
  if (model) flags.push(`--model ${model}`);
  if (effort) flags.push(`--effort ${effort}`);
  return flags.join(' ');
}

function handleRequest(req: MCPRequest): void {
  const { id, method, params } = req;

  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'claude-envoy', version: '0.1.0' },
      },
    });
  }

  if (method === 'notifications/initialized') return;

  if (method === 'tools/list') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'envoy',
            description:
              'Send a Claude Code agent into a target project directory with a prompt. Returns its response. Use multiple envoy calls in parallel for concurrent tasks.',
            inputSchema: {
              type: 'object',
              properties: {
                directory: {
                  type: 'string',
                  description: 'Absolute path to the directory to run Claude in',
                },
                prompt: {
                  type: 'string',
                  description:
                    'The prompt/task to give the spawned Claude instance. Include context/history as part of this prompt.',
                },
                host: {
                  type: 'string',
                  description:
                    'SSH host for remote dispatch (e.g. "user@host"). If omitted, runs locally.',
                },
                model: {
                  type: 'string',
                  description:
                    'Model to use (e.g. "opus", "sonnet", "haiku"). Default: inherited from caller.',
                },
                effort: {
                  type: 'string',
                  enum: ['low', 'medium', 'high'],
                  description: 'Thinking effort level. Default: medium.',
                },
                timeout: {
                  type: 'number',
                  description: 'Timeout in seconds (default: 300)',
                },
              },
              required: ['directory', 'prompt'],
            },
          },
        ],
      },
    });
  }

  if (method === 'tools/call') {
    const { name, arguments: args } = params as {
      name: string;
      arguments: Record<string, unknown>;
    };

    if (name !== 'envoy') {
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `Unknown tool: ${name}` }] },
      });
    }

    const directory = args.directory as string;
    const userMessage = args.prompt as string;
    const host = args.host as string | undefined;
    const model = args.model as string | undefined;
    const effort = args.effort as string | undefined;
    const rawTimeout = args.timeout as number | undefined;
    const timeout = ((rawTimeout ?? 300)) * 1000;
    const flagStr = buildFlags(model, effort);

    try {
      validateDirectory(directory);
      if (!userMessage || typeof userMessage !== 'string') {
        throw new Error('prompt must be a non-empty string');
      }
      if (rawTimeout !== undefined && (typeof rawTimeout !== 'number' || rawTimeout <= 0)) {
        throw new Error('timeout must be a positive number');
      }
      if (host) validateHost(host);
    } catch (validationErr: unknown) {
      const msg = validationErr instanceof Error ? validationErr.message : String(validationErr);
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `Validation error: ${msg}` }] },
      });
    }

    if (!host && !existsSync(directory)) {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Directory does not exist: ${directory}` }],
        },
      });
    }

    try {
      const cmd = buildCmd(userMessage, host, directory, flagStr);
      const output = execSync(cmd, {
        cwd: host ? undefined : directory,
        timeout,
        encoding: 'utf-8',
        maxBuffer: 10 * 1024 * 1024,
      });

      return send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: output.trim() }],
        },
      });
    } catch (err: unknown) {
      const error = err as { stderr?: string; message: string };
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: `Error: ${error.stderr || error.message}`,
            },
          ],
        },
      });
    }
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Method not found' },
  });
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
  try {
    handleRequest(JSON.parse(line));
  } catch (err: unknown) {
    process.stderr.write(`Failed to parse JSON input: ${err instanceof Error ? err.message : String(err)}\n`);
  }
});
