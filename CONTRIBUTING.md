# Contributing

## Server

Requirements: Node 24 and npm. The server runs TypeScript directly with Node's type stripping;
there is no build step.

```sh
npm ci                  # installs dependencies (node-pty builds a native module)
npm run codegen         # regenerates TypeScript and Kotlin types from the schema
npm run codegen:check   # fails if generated files are out of date (CI runs this)
npm run typecheck
npm test                # all server tests
```

Run one test file with `cd server && node --test test/runtime.test.ts`.

Run the server in the foreground with scripted fake agents and no real agent cost:

```sh
CONFIDENCE_TEST_MODE=1 CONFIDENCE_DATA_DIR=/tmp/confidence-dev node server/bin/confidence.js serve
```

The fake agent streams back what you send. A prompt that starts with `script:` followed by a JSON
list of steps controls exactly what it does, for example
`script:[{"text":"Hello","chunks":3},{"approval":"rm -rf build"},{"hang":true}]`. Steps are listed
in `server/src/agents/fake.ts`.

### Tests

- `test/protocol.test.ts`: every example in `schema/examples` decodes and re-encodes unchanged,
  generated files are current, and the code generator fails when a reversible operation has no undo
  operation or a permanent one has no confirmation text.
- `test/contracts.test.ts`: contract tests generated from the operation registry. Every operation
  must have at least one case; each runs over a real WebSocket and checks the output against the
  schema.
- `test/runtime.test.ts`, `test/guardrails.test.ts`, `test/terminal.test.ts`: session behaviour
  with the fake agent, guard rails for agent-run operations, terminals.
- `test/faults.test.ts`: integration tests through the fault-injection proxy
  (`server/src/testing/fault-proxy.ts`), which can drop, delay or duplicate messages and cut
  connections mid-stream. It also runs standalone in front of a real server:
  `node server/src/testing/fault-proxy.ts --listen 7421 --target ws://127.0.0.1:7420/ws --delay 200`.
- `test/auth.test.ts`: Tailscale identity checks, using a fake Tailscale.

## Changing the protocol

1. Edit `schema/confidence.schema.yaml`. New operations need a `kind`, and an `undo` (reversible)
   or `confirm` text (permanent).
2. Add examples for every new type to `schema/examples/*.json`.
3. Run `npm run codegen`, add a handler in `server/src/ops/handlers.ts` (the type checker tells you
   if one is missing) and a contract case in `server/test/contracts.test.ts`.
