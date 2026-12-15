// Test-harness plugin for the compat run and the offline replay; never packed.
//
// DSH 0.3.0's web server admits a route only through a `webserver/authorize`
// listener, and the headless profile mounts none, so the plugin's panel routes
// answer 503 there. The harnesses drive those routes over loopback, so this
// admits the plugin's own path prefix and nothing else. A real Web or Desktop
// profile keeps its own Connection authentication.
const PREFIX = '/dsh-opencode-free/'

export const name = 'harness-route-auth'

export function apply(ctx) {
  const peer = { id: 'harness', signal: new AbortController().signal }
  ctx.on('webserver/authorize', (request, policy) => {
    if (!request.url.pathname.startsWith(PREFIX)) return undefined
    return { kind: 'allow', peer: policy === 'required' ? peer : undefined }
  })
}

/** Overlay rows that insert this plugin into a `--patch` file. */
export function routeAuthOverlay() {
  return [
    '- insert:',
    '    - id: harness-route-auth',
    `      name: ${JSON.stringify(import.meta.url)}`,
  ]
}
