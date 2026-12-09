// Floo sandbox backend, as an alternative to E2B for the code-interpreter
// template. It mirrors the subset of the `@e2b/code-interpreter` Sandbox
// surface that app/api/sandbox/route.ts uses (create, commands.run,
// files.write, runCode) on top of the Floo sandbox REST API:
//
//   POST /v1/orgs/sandboxes                            create a sandbox
//   PUT  /v1/orgs/sandboxes/{id}/files/content?path=   write a file
//   POST /v1/orgs/sandboxes/{id}/exec                  run a command
//
// Docs: https://getfloo.com/docs/api-reference/sandboxes/create-org-sandbox
//
// Auth is a Floo API key sent as `Authorization: Bearer <key>`, read from the
// FLOO_KEY environment variable (FLOO_API_KEY is accepted as a fallback,
// matching the floo-sandbox Python SDK). The sandbox belongs to an app in
// the key's org, named by FLOO_SANDBOX_APP (default: "fragments"); Floo
// creates the app if the org has none by that name.
//
// Limits, stated plainly: the REST exec endpoint returns stdout, stderr and
// an exit code only, so runCode cannot return E2B's rich Jupyter cell
// results (cellResults is always empty), and Floo sandboxes do not expose
// public ports, so web templates cannot be previewed from a Floo sandbox.
// route.ts keeps web templates on E2B for that reason.

const flooApiBase = 'https://api.getfloo.com/v1'
const defaultWorkdir = '/home/user'

type FlooExecResult = {
  exit_code: number
  stdout: string
  stderr: string
  timed_out: boolean
  truncated: boolean
}

function flooApiKey(): string {
  const apiKey = process.env.FLOO_KEY || process.env.FLOO_API_KEY
  if (!apiKey) {
    throw new Error(
      'SANDBOX_PROVIDER=floo requires FLOO_KEY (a Floo API key) to be set',
    )
  }
  return apiKey
}

async function flooFetch(path: string, init: RequestInit): Promise<any> {
  const res = await fetch(`${flooApiBase}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${flooApiKey()}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  })
  if (!res.ok) {
    throw new Error(`Floo sandbox API ${init.method} ${path} failed: ${res.status} ${await res.text()}`)
  }
  const text = await res.text()
  return text ? JSON.parse(text) : null
}

function toSandboxPath(path: string): string {
  return path.startsWith('/') ? path : `${defaultWorkdir}/${path}`
}

function toLines(output: string): string[] {
  return output ? output.split('\n') : []
}

export class FlooSandbox {
  sandboxId: string

  private constructor(sandboxId: string) {
    this.sandboxId = sandboxId
  }

  static async create(
    template: string,
    opts?: { timeoutMs?: number },
  ): Promise<FlooSandbox> {
    const created = await flooFetch('/orgs/sandboxes', {
      method: 'POST',
      body: JSON.stringify({
        app: process.env.FLOO_SANDBOX_APP || 'fragments',
        // Floo takes the lifetime in seconds (default 600, max 86400);
        // E2B's timeoutMs is converted here.
        timeout: Math.ceil((opts?.timeoutMs ?? 600_000) / 1000),
        tags: { template },
      }),
    })
    return new FlooSandbox(created.id)
  }

  private async exec(command: string[]): Promise<FlooExecResult> {
    return flooFetch(`/orgs/sandboxes/${this.sandboxId}/exec`, {
      method: 'POST',
      body: JSON.stringify({ command, workdir: defaultWorkdir }),
    })
  }

  commands = {
    run: async (cmd: string): Promise<FlooExecResult> => {
      const result = await this.exec(['sh', '-c', cmd])
      if (result.exit_code !== 0) {
        throw new Error(
          `Command failed in Floo sandbox ${this.sandboxId} (exit ${result.exit_code}): ${result.stderr}`,
        )
      }
      return result
    },
  }

  files = {
    write: async (path: string, content: string): Promise<void> => {
      await flooFetch(
        `/orgs/sandboxes/${this.sandboxId}/files/content?path=${encodeURIComponent(toSandboxPath(path))}`,
        {
          method: 'PUT',
          body: JSON.stringify({ content, encoding: 'utf-8' }),
        },
      )
    },
  }

  // Runs Python code like E2B's runCode, mapped onto the exec endpoint.
  // Only the interpreter template reaches this method; see the header note
  // on rich cell results.
  async runCode(code: string) {
    const result = await this.exec(['python3', '-c', code])
    return {
      logs: {
        stdout: toLines(result.stdout),
        stderr: toLines(result.stderr),
      },
      error:
        result.exit_code !== 0
          ? {
              name: 'Error',
              value: result.stderr || `Exited with code ${result.exit_code}`,
              traceback: toLines(result.stderr),
            }
          : undefined,
      results: [],
    }
  }

  getHost(_port: number): string {
    throw new Error(
      'Floo sandboxes do not expose public ports, so web templates cannot be previewed from a Floo sandbox. Use SANDBOX_PROVIDER=e2b for web templates.',
    )
  }
}
